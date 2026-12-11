import { join } from 'node:path';
import { ClaimStore, ClaimStoreError } from '../claiming/store.js';
import {
  ackIdFor,
  assertWindowFits,
  claimIdFor,
  ClaimError,
  decodeCursor,
  encodeCursor,
  rawChunkSize,
  type AckReceipt,
  type AckRequest,
  type ClaimItem,
  type ClaimRecord,
  type ClaimRequestItem,
  type Cursor,
  type IneligibleReason,
  type IneligibleWindowPart,
  type TapeWindowPart,
  type WindowResponse,
} from '../claiming/protocol.js';
import {
  DepotError,
  MAX_DEPOT_BYTES,
  MAX_RECEIPTS,
  MAX_UPLOAD_BYTES,
  ReceiptDepot,
  receiptId,
  type StoredReceipt,
} from '../depot/receipts.js';
import { Lots, type IntakeDecision, type LotView, type SlotView } from '../grading/lots.js';
import { TapeDecoder, type FrameOutcome, type Span } from '../wire/framing.js';
import { assertIdentity, isDigest, isRepresentable, lotKey, type LotIdentity, type Version } from '../wire/record.js';
import { buildExport, type VerifiedExport } from './outbound.js';

export const MAX_OUTCOMES = 4096;
export const MAX_EVIDENCE_SPAN = 4096;
const PARSE_CHUNK = 8192;

export class IntakeError extends Error {
  constructor(readonly code: string, readonly status: number, readonly details?: unknown) {
    super(code);
  }
}

export type FrameReceipt = Span & (
  | { status: 'invalid'; code: string }
  | { status: IntakeDecision; version: Version; station: string; lot: string; seq: number }
);

export type Receipt = {
  id: string;
  ordinal: number;
  bytes: number;
  counts: Record<FrameReceipt['status'], number>;
  frames: FrameReceipt[];
  lots: string[];
};

export type UploadResult = { receipt: Receipt; replay: boolean };
export type LotPage = { items: LotView[]; next: string | null };

function decode(tape: Buffer): FrameOutcome[] {
  const scanner = new TapeDecoder();
  const outcomes: FrameOutcome[] = [];
  function add(outcome: FrameOutcome): void {
    if (outcomes.length === MAX_OUTCOMES) {
      throw new IntakeError('frame-budget', 413, { maximum: MAX_OUTCOMES });
    }
    outcomes.push(outcome);
  }
  for (let offset = 0; offset < tape.length; offset += PARSE_CHUNK) {
    for (const frame of scanner.write(tape.subarray(offset, offset + PARSE_CHUNK))) {
      add(frame);
    }
  }
  const final = scanner.finish();
  if (final) {
    add(final);
  }
  return outcomes;
}

function uploadLength(tape: Buffer): void {
  if (tape.length === 0) {
    throw new IntakeError('empty-upload', 400);
  }
  if (tape.length > MAX_UPLOAD_BYTES) {
    throw new IntakeError('byte-budget', 413, { maximum: MAX_UPLOAD_BYTES });
  }
}

function duplicateResult(receipt: Receipt): UploadResult {
  return { replay: true, receipt: structuredClone(receipt) };
}

export class Intake {
  readonly #lots = new Lots();
  readonly #receipts = new Map<string, Receipt>();
  #ordinal = 0;
  #storedBytes = 0;
  #queue: Promise<unknown> = Promise.resolve();
  #claims: ClaimStore | null = null;

  private constructor(readonly depot: ReceiptDepot) {}

  static async open(directory: string): Promise<Intake> {
    const intake = new Intake(await ReceiptDepot.open(directory));
    await intake.#refresh();
    return intake;
  }

  async #claimsStore(): Promise<ClaimStore> {
    if (!this.#claims) {
      this.#claims = await ClaimStore.open(join(this.depot.directory, 'claims'));
    }
    return this.#claims;
  }

  #serial<T>(operation: () => Promise<T> | T): Promise<T> {
    const work = this.#queue.then(operation);
    this.#queue = work.catch(() => undefined);
    return work;
  }

  async #refresh(): Promise<void> {
    const count = await this.depot.count();
    if (count < this.#ordinal) {
      throw new DepotError('corrupt-depot', '已确认的收件从仓中消失');
    }
    if (count === this.#ordinal) {
      return;
    }
    await this.depot.confirmVisible();
    for (let ordinal = this.#ordinal + 1; ordinal <= count; ordinal++) {
      const stored = await this.depot.read(ordinal);
      if (this.#receipts.has(stored.id) || this.#storedBytes + stored.tape.length > MAX_DEPOT_BYTES) {
        throw new DepotError('corrupt-depot', '收件重复或超出仓容量');
      }
      let outcomes: FrameOutcome[];
      try {
        outcomes = decode(stored.tape);
      } catch (error) {
        if (error instanceof IntakeError) {
          throw new DepotError('corrupt-depot', '仓中收件超出帧数预算');
        }
        throw error;
      }
      this.#apply(stored, outcomes);
    }
  }

  #apply(stored: StoredReceipt, outcomes: FrameOutcome[]): Receipt {
    const counts = { recorded: 0, duplicate: 0, conflict: 0, invalid: 0 };
    const affected = new Set<string>();
    const frames = outcomes.map((frame): FrameReceipt => {
      const { start, end } = frame;
      if (frame.status === 'invalid') {
        counts.invalid++;
        return { status: 'invalid', code: frame.code, start, end };
      }
      const { station, lot, seq } = frame.record;
      const status = this.#lots.add(frame.record, { start, end, receipt: stored.id, version: frame.version });
      affected.add(lotKey(frame.record));
      counts[status]++;
      return { status, start, end, version: frame.version, station, lot, seq };
    });
    const receipt = { id: stored.id, ordinal: stored.ordinal, bytes: stored.tape.length,
      counts, frames, lots: [...affected].sort() };
    this.#receipts.set(receipt.id, receipt);
    this.#storedBytes += receipt.bytes;
    this.#ordinal = receipt.ordinal;
    return receipt;
  }

  async submit(bytes: Buffer): Promise<UploadResult> {
    uploadLength(bytes);
    const tape = Buffer.from(bytes);
    const id = receiptId(tape);
    return this.#serial(async () => {
      await this.#refresh();
      const prior = this.#receipts.get(id);
      if (prior) {
        return duplicateResult(prior);
      }
      const outcomes = decode(tape);
      for (let attempt = 0; attempt <= MAX_RECEIPTS; attempt++) {
        if (this.#ordinal >= MAX_RECEIPTS || this.#storedBytes + tape.length > MAX_DEPOT_BYTES) {
          throw new IntakeError('depot-capacity', 507);
        }
        const stored = await this.depot.append(this.#ordinal + 1, tape);
        if (stored) {
          const receipt = this.#apply(stored, outcomes);
          return { replay: false, receipt: structuredClone(receipt) };
        }
        await this.#refresh();
        const competing = this.#receipts.get(id);
        if (competing) {
          return duplicateResult(competing);
        }
      }
      throw new IntakeError('depot-busy', 503);
    });
  }

  async #withCurrent<T>(operation: () => Promise<T> | T): Promise<T> {
    return this.#serial(async () => {
      await this.#refresh();
      return operation();
    });
  }

  #lookupReceipt(id: string): Receipt {
    const receipt = isDigest(id) ? this.#receipts.get(id) : undefined;
    if (!receipt) {
      throw new IntakeError('receipt-not-found', 404);
    }
    return receipt;
  }

  async receipt(id: string): Promise<Receipt> {
    return this.#withCurrent(() => structuredClone(this.#lookupReceipt(id)));
  }

  async evidence(id: string, start: number, end: number): Promise<Buffer> {
    return this.#withCurrent(async () => {
      const receipt = this.#lookupReceipt(id);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
          end <= start || end > receipt.bytes || end - start > MAX_EVIDENCE_SPAN) {
        throw new IntakeError('evidence-range', 416, { bytes: receipt.bytes, maximum: MAX_EVIDENCE_SPAN });
      }
      const stored = await this.depot.read(receipt.ordinal);
      if (stored.id !== receipt.id) {
        throw new DepotError('corrupt-depot', '原始收件与已登记摘要不一致');
      }
      return stored.tape.subarray(start, end);
    });
  }

  async lot(identity: LotIdentity): Promise<LotView> {
    assertIdentity(identity);
    return this.#withCurrent(() => {
      const review = this.#lots.review(identity);
      if (!review) {
        throw new IntakeError('lot-not-found', 404);
      }
      return review.view;
    });
  }

  async slot(identity: LotIdentity, seq: number, offset = 0, limit = 20): Promise<SlotView> {
    assertIdentity(identity);
    return this.#withCurrent(() => {
      const slot = this.#lots.slot(identity, seq, offset, limit);
      if (!slot) {
        throw new IntakeError('slot-not-found', 404);
      }
      return slot;
    });
  }

  async list(station: string | undefined, after: string | undefined, limit: number): Promise<LotPage> {
    return this.#withCurrent(() => {
      const keys = this.#lots.keys(station, after, limit + 1);
      const items = keys.slice(0, limit).map(identity => this.#lots.review(identity)!.view);
      const tail = items.at(-1);
      return { items, next: keys.length > limit && tail ? lotKey(tail) : null };
    });
  }

  async outbound(identity: LotIdentity, version: Version): Promise<VerifiedExport> {
    assertIdentity(identity);
    return this.#withCurrent(() => {
      const review = this.#lots.review(identity);
      if (!review) {
        throw new IntakeError('lot-not-found', 404);
      }
      if (!review.verified) {
        throw new IntakeError('lot-not-verified', 409, review.view);
      }
      const result = buildExport(review.verified, version);
      if (!result.ok) {
        throw new IntakeError('precision-loss', 422, { sequences: result.sequences });
      }
      return result.export;
    });
  }

  /**
   * 按一次领取办理整组出带。同一份规范化清单重发只会取回原领取，不重复占用名额。
   * 办结（确认）的批冻结当时的出带字节与封签；未确认的批在领取建立时只做一次快照。
   */
  async createClaim(request: readonly ClaimRequestItem[]): Promise<ClaimRecord> {
    return this.#withCurrent(async () => {
      const id = claimIdFor(request);
      const store = await this.#claimsStore();
      const existing = store.get(id);
      if (existing) {
        return existing;
      }
      const items: ClaimItem[] = [];
      const blobs = new Map<string, Buffer>();
      for (const [index, entry] of request.entries()) {
        const review = this.#lots.review(entry);
        if (!review) {
          items.push(this.#ineligibleItem(index, entry, 'lot-not-found'));
          continue;
        }
        if (!review.verified) {
          items.push(this.#ineligibleItem(index, entry, 'lot-not-verified'));
          continue;
        }
        const result = buildExport(review.verified, entry.version);
        if (!result.ok) {
          items.push(this.#ineligibleItem(index, entry, 'precision-loss'));
          continue;
        }
        const { export: built } = result;
        blobs.set(built.tapeDigest, built.tape);
        items.push({
          seq: index,
          station: entry.station,
          lot: entry.lot,
          version: entry.version,
          status: 'ready',
          reason: null,
          sealDigest: built.sealDigest,
          tapeDigest: built.tapeDigest,
          bytes: built.tape.length,
          deliveredBytes: 0,
          voidedRange: null,
          ackId: null,
          acknowledgedAt: null,
        });
      }
      const record: ClaimRecord = { id, createdAt: new Date().toISOString(), items };
      await store.save(record, blobs);
      return store.get(id)!;
    });
  }

  async claim(id: string): Promise<ClaimRecord> {
    return this.#withCurrent(async () => {
      if (!isDigest(id)) {
        throw new ClaimError('claim-not-found', 404);
      }
      const record = (await this.#claimsStore()).get(id);
      if (!record) {
        throw new ClaimError('claim-not-found', 404);
      }
      return record;
    });
  }

  /**
   * 按窗口下载领取内容。每次响应整包不超过 32 KiB，游标可向旧位置重放，
   * 便于接收端复工或对损坏/缺失范围重新取得。未确认批的出带资格每次重核：
   * 一旦同槽矛盾等使资格失效，返回作废范围，其他独立批继续办理。
   */
  async claimWindow(id: string, cursorValue: string | null): Promise<WindowResponse> {
    return this.#withCurrent(async () => {
      const store = await this.#claimsStore();
      const record = store.get(id);
      if (!record) {
        throw new ClaimError('claim-not-found', 404);
      }
      const start: Cursor = cursorValue === null
        ? { item: 0, offset: 0 }
        : decodeCursor(cursorValue);
      if (start.item >= record.items.length) {
        throw new ClaimError('invalid-cursor', 400, { cursor: cursorValue });
      }
      const item = record.items[start.item]!;
      if (item.status === 'ineligible') {
        const part: IneligibleWindowPart = {
          kind: 'ineligible',
          seq: item.seq,
          station: item.station,
          lot: item.lot,
          reason: item.reason ?? 'lot-not-verified',
          voidedRange: item.voidedRange,
        };
        const next: Cursor = { item: start.item + 1, offset: 0 };
        const done = next.item === record.items.length;
        const response: WindowResponse = {
          claim: id,
          cursor: start,
          nextCursor: done ? null : encodeCursor(next),
          done,
          parts: [part],
        };
        assertWindowFits(JSON.stringify(response));
        return response;
      }
      if (item.status !== 'ready' && item.status !== 'confirmed') {
        throw new ClaimError('claim-item-state', 500);
      }
      const tapeDigest = item.tapeDigest;
      if (!tapeDigest || item.sealDigest === null || item.bytes === null) {
        throw new ClaimStoreError('corrupt-claims', '领取项缺少出带封档信息');
      }
      let active = item;
      if (item.status === 'ready') {
        const review = this.#recheck(item);
        if (review) {
          active = review.item;
          record.items[start.item] = review.item;
          await store.save(record, new Map());
          const next: Cursor = { item: start.item + 1, offset: 0 };
          const done = next.item === record.items.length;
          const part: IneligibleWindowPart = {
            kind: 'ineligible',
            seq: review.item.seq,
            station: review.item.station,
            lot: review.item.lot,
            reason: review.item.reason ?? 'lot-not-verified',
            voidedRange: review.item.voidedRange,
          };
          const response: WindowResponse = {
            claim: id,
            cursor: start,
            nextCursor: done ? null : encodeCursor(next),
            done,
            parts: [part],
          };
          assertWindowFits(JSON.stringify(response));
          return response;
        }
      }
      const blob = await store.readBlob(tapeDigest);
      if (blob.length !== item.bytes || start.offset > blob.length) {
        throw new ClaimError('invalid-cursor', 400, { cursor: cursorValue });
      }
      const length = rawChunkSize(blob.length, start.offset);
      const end = start.offset + length;
      const part: TapeWindowPart = {
        kind: 'tape',
        seq: active.seq,
        station: active.station,
        lot: active.lot,
        version: active.version,
        sealDigest: item.sealDigest,
        tapeDigest,
        offset: start.offset,
        final: end === blob.length,
        data: blob.subarray(start.offset, end).toString('base64'),
      };
      // 记录该批已经实际交付到的最远字节，复工冲突时只作废这一段。
      if (item.status === 'ready' && end > item.deliveredBytes) {
        const progressed: ClaimItem = { ...item, deliveredBytes: end };
        record.items[start.item] = progressed;
        await store.save(record, new Map());
      }
      const finalPart = part.final;
      const next: Cursor = finalPart
        ? { item: start.item + 1, offset: 0 }
        : { item: start.item, offset: end };
      const done = finalPart && next.item === record.items.length;
      const response: WindowResponse = {
        claim: id,
        cursor: start,
        nextCursor: done ? null : encodeCursor(next),
        done,
        parts: [part],
      };
      assertWindowFits(JSON.stringify(response));
      return response;
    });
  }

  /**
   * 收货侧确认一批出带。确认只对当前快照生效一次：同摘要重试取回原回执，
   * 不重复占用领取名额；拿别的字节或已经失效的快照确认一律拒绝。
   */
  async acknowledge(claimId: string, request: AckRequest): Promise<AckReceipt> {
    return this.#withCurrent(async () => {
      const store = await this.#claimsStore();
      const record = store.get(claimId);
      if (!record) {
        throw new ClaimError('claim-not-found', 404);
      }
      const index = record.items.findIndex(item =>
        item.station === request.station && item.lot === request.lot);
      if (index < 0) {
        throw new ClaimError('claim-item-not-found', 404, { lot: lotKey(request) });
      }
      const item = record.items[index]!;
      if (item.status === 'confirmed') {
        if (item.tapeDigest !== request.tapeDigest || !item.ackId || !item.acknowledgedAt) {
          throw new ClaimError('ack-digest-mismatch', 409, {
            expected: item.tapeDigest,
            received: request.tapeDigest,
          });
        }
        return this.#ackReceipt(claimId, item, item.ackId, item.acknowledgedAt);
      }
      if (item.status === 'ineligible') {
        throw new ClaimError('claim-item-ineligible', 409, {
          lot: lotKey(request),
          reason: item.reason,
          voidedRange: item.voidedRange,
        });
      }
      if (item.tapeDigest !== request.tapeDigest) {
        throw new ClaimError('ack-digest-mismatch', 409, {
          expected: item.tapeDigest,
          received: request.tapeDigest,
        });
      }
      const review = this.#recheck(item);
      if (review) {
        record.items[index] = review.item;
        await store.save(record, new Map());
        throw new ClaimError('claim-item-ineligible', 409, {
          lot: lotKey(request),
          reason: review.item.reason,
          voidedRange: review.item.voidedRange,
        });
      }
      const now = new Date().toISOString();
      const ackId = ackIdFor(claimId, request, request.tapeDigest);
      const confirmed: ClaimItem = {
        ...item,
        status: 'confirmed',
        ackId,
        acknowledgedAt: now,
      };
      record.items[index] = confirmed;
      await store.save(record, new Map());
      return this.#ackReceipt(claimId, confirmed, ackId, now);
    });
  }

  #ackReceipt(claimId: string, item: ClaimItem, ackId: string, acknowledgedAt: string): AckReceipt {
    if (!item.sealDigest || !item.tapeDigest) {
      throw new ClaimStoreError('corrupt-claims', '确认项缺少封签或出带摘要');
    }
    return {
      claim: claimId,
      station: item.station,
      lot: item.lot,
      version: item.version,
      sealDigest: item.sealDigest,
      tapeDigest: item.tapeDigest,
      ackId,
      acknowledgedAt,
    };
  }

  /** 重核一个尚未确认的领取项；返回 null 表示仍具备出带资格。 */
  #recheck(item: ClaimItem): { item: ClaimItem } | null {
    const review = this.#lots.review(item);
    if (!review) {
      return { item: this.#invalidate(item, 'lot-not-found') };
    }
    if (!review.verified) {
      return { item: this.#invalidate(item, 'lot-not-verified') };
    }
    if (item.sealDigest !== review.verified.seal.digest) {
      return { item: this.#invalidate(item, 'seal-changed') };
    }
    if (review.verified.samples.some(sample => !isRepresentable(sample, item.version))) {
      return { item: this.#invalidate(item, 'precision-loss') };
    }
    return null;
  }

  #invalidate(item: ClaimItem, reason: IneligibleReason): ClaimItem {
    // 只作废接收端实际拿到过的字节；尚未投递的部分本就不能作为确认依据。
    const voidedRange = item.deliveredBytes > 0
      ? { first: 0, last: item.deliveredBytes - 1 }
      : null;
    return {
      ...item,
      status: 'ineligible',
      reason,
      voidedRange,
      ackId: null,
      acknowledgedAt: null,
    };
  }

  #ineligibleItem(seq: number, entry: ClaimRequestItem, reason: IneligibleReason): ClaimItem {
    return {
      seq,
      station: entry.station,
      lot: entry.lot,
      version: entry.version,
      status: 'ineligible',
      reason,
      sealDigest: null,
      tapeDigest: null,
      bytes: null,
      deliveredBytes: 0,
      voidedRange: null,
      ackId: null,
      acknowledgedAt: null,
    };
  }
}
