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
import { assertIdentity, isDigest, lotKey, type LotIdentity, type Version } from '../wire/record.js';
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

  private constructor(readonly depot: ReceiptDepot) {}

  static async open(directory: string): Promise<Intake> {
    const intake = new Intake(await ReceiptDepot.open(directory));
    await intake.#refresh();
    return intake;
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
}
