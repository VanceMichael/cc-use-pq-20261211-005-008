import { createHash } from 'node:crypto';
import { isDigest, isIdentifier, isVersion, lotKey, type LotIdentity, type Version } from '../wire/record.js';

/** 装箱终端单次出带响应的硬窗口：整份响应（含 JSON 信封）不得超过 32 KiB。 */
export const WINDOW_LIMIT_BYTES = 32 * 1024;
/** 一轮领取最多包含的批数。 */
export const MAX_CLAIM_ITEMS = 64;
/** 领取请求与确认请求的 JSON 体上限。 */
export const MAX_CLAIM_REQUEST_BYTES = WINDOW_LIMIT_BYTES;
const ENVELOPE_RESERVE_BYTES = 1024;
/** 单个窗口内可装入的原始出带字节上限，保证 base64 后连同信封仍在窗口内。 */
export const MAX_RAW_CHUNK = Math.floor((WINDOW_LIMIT_BYTES - ENVELOPE_RESERVE_BYTES) / 4) * 3;
const CURSOR_BYTES = 6;

export class ClaimError extends Error {
  constructor(readonly code: string, readonly status: number, readonly details?: unknown) {
    super(code);
  }
}

export type ClaimRequestItem = LotIdentity & { version: Version };
export type IneligibleReason = 'lot-not-found' | 'lot-not-verified' | 'seal-changed' | 'precision-loss';
export type ItemStatus = 'ready' | 'confirmed' | 'ineligible';
export type VoidedRange = { first: number; last: number } | null;

export type ClaimItem = {
  seq: number;
  station: string;
  lot: string;
  version: Version;
  status: ItemStatus;
  reason: IneligibleReason | null;
  sealDigest: string | null;
  tapeDigest: string | null;
  bytes: number | null;
  /** 窗口已实际投递给接收端的字节数，用于精确计算需要重新取得的作废范围。 */
  deliveredBytes: number;
  voidedRange: VoidedRange;
  ackId: string | null;
  acknowledgedAt: string | null;
};

export type ClaimRecord = {
  id: string;
  createdAt: string;
  items: ClaimItem[];
};

export type Cursor = { item: number; offset: number };

export type TapeWindowPart = {
  kind: 'tape';
  seq: number;
  station: string;
  lot: string;
  version: Version;
  sealDigest: string;
  tapeDigest: string;
  offset: number;
  final: boolean;
  data: string;
};

export type IneligibleWindowPart = {
  kind: 'ineligible';
  seq: number;
  station: string;
  lot: string;
  reason: IneligibleReason;
  voidedRange: VoidedRange;
};

export type WindowPart = TapeWindowPart | IneligibleWindowPart;

export type WindowResponse = {
  claim: string;
  cursor: Cursor;
  nextCursor: string | null;
  done: boolean;
  parts: WindowPart[];
};

export type AckRequest = LotIdentity & { tapeDigest: string };

export type AckReceipt = {
  claim: string;
  station: string;
  lot: string;
  version: Version;
  sealDigest: string;
  tapeDigest: string;
  ackId: string;
  acknowledgedAt: string;
};

function objectOnly(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ClaimError('invalid-claim-request', 400, { field: 'body' });
  }
  const data = value as Record<string, unknown>;
  const unexpected = Object.keys(data).find(key => !fields.includes(key));
  if (unexpected !== undefined) {
    throw new ClaimError('invalid-claim-request', 400, { field: unexpected });
  }
  return data;
}

/** 解析一轮领取请求：整笔结构错误整笔拒收，不产生任何领取记录。 */
export function parseClaimRequest(value: unknown): ClaimRequestItem[] {
  const data = objectOnly(value, ['lots']);
  if (!Array.isArray(data.lots) || data.lots.length === 0 || data.lots.length > MAX_CLAIM_ITEMS) {
    throw new ClaimError('invalid-claim-request', 400, { field: 'lots' });
  }
  const items: ClaimRequestItem[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of data.lots.entries()) {
    const field = `lots[${index}]`;
    const item = objectOnly(entry, ['station', 'lot', 'version']);
    if (typeof item.station !== 'string' || !isIdentifier(item.station) ||
        typeof item.lot !== 'string' || !isIdentifier(item.lot)) {
      throw new ClaimError('invalid-claim-request', 400, { field });
    }
    if (typeof item.version !== 'number' || !isVersion(item.version)) {
      throw new ClaimError('invalid-claim-request', 400, { field: `${field}.version` });
    }
    const key = lotKey({ station: item.station, lot: item.lot });
    if (seen.has(key)) {
      throw new ClaimError('duplicate-claim-item', 400, { lot: key });
    }
    seen.add(key);
    items.push({ station: item.station, lot: item.lot, version: item.version });
  }
  return items;
}

export function parseAckRequest(value: unknown): AckRequest {
  const data = objectOnly(value, ['station', 'lot', 'tapeDigest']);
  if (typeof data.station !== 'string' || !isIdentifier(data.station) ||
      typeof data.lot !== 'string' || !isIdentifier(data.lot)) {
    throw new ClaimError('invalid-ack-request', 400, { field: 'station' });
  }
  if (typeof data.tapeDigest !== 'string' || !isDigest(data.tapeDigest)) {
    throw new ClaimError('invalid-ack-request', 400, { field: 'tapeDigest' });
  }
  return { station: data.station, lot: data.lot, tapeDigest: data.tapeDigest };
}

/** 规范化请求文本：同一轮清单与版本产生同一个领取编号，重发领取不会重复占用名额。 */
export function canonicalClaimRequest(items: readonly ClaimRequestItem[]): string {
  const lines = items
    .map(item => ({ key: lotKey(item), version: item.version }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.version - b.version));
  return `orchard-claim/1\n${lines.map(line => `${line.key}:${line.version}`).join('\n')}\n`;
}

export function claimIdFor(items: readonly ClaimRequestItem[]): string {
  return createHash('sha256').update(canonicalClaimRequest(items), 'ascii').digest('hex');
}

export function ackIdFor(claimId: string, identity: LotIdentity, tapeDigest: string): string {
  return createHash('sha256')
    .update(claimId, 'ascii').update('\n', 'ascii')
    .update(lotKey(identity), 'ascii').update('\n', 'ascii')
    .update(tapeDigest, 'ascii')
    .digest('hex');
}

export function encodeCursor(cursor: Cursor): string {
  const bytes = Buffer.alloc(CURSOR_BYTES);
  bytes.writeUInt16BE(cursor.item, 0);
  bytes.writeUInt32BE(cursor.offset, 2);
  return bytes.toString('base64url');
}

export function decodeCursor(value: string): Cursor {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(value, 'base64url');
  } catch {
    throw new ClaimError('invalid-cursor', 400, { cursor: value });
  }
  if (bytes.length !== CURSOR_BYTES) {
    throw new ClaimError('invalid-cursor', 400, { cursor: value });
  }
  const cursor = { item: bytes.readUInt16BE(0), offset: bytes.readUInt32BE(2) };
  if (encodeCursor(cursor) !== value) {
    throw new ClaimError('invalid-cursor', 400, { cursor: value });
  }
  return cursor;
}

export function rawChunkSize(total: number, offset: number): number {
  return Math.min(MAX_RAW_CHUNK, total - offset);
}

export function assertWindowFits(body: string): void {
  if (Buffer.byteLength(body, 'utf8') > WINDOW_LIMIT_BYTES) {
    throw new ClaimError('window-budget', 500, { maximum: WINDOW_LIMIT_BYTES });
  }
}
