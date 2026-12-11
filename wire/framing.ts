import { crc32 } from 'node:zlib';
import {
  assertRecord,
  isIdentifier,
  isRepresentable,
  isVersion,
  MAX_ID_BYTES,
  RecordError,
  type TapeRecord,
  type Version,
} from './record.js';

const MARKER = 0xc7;
const ESCAPE = 0xff;
const HEADER_BYTES = 7;
const CRC_BYTES = 4;
const MAX_BODY = 34;
const MAX_PACKED = HEADER_BYTES + 2 * MAX_ID_BYTES + MAX_BODY + CRC_BYTES;
export const MAX_SEGMENT = 2 * MAX_PACKED;

const OPEN = 1;
const SAMPLE = 2;
const SEAL = 3;

export type DecodedRecord = { record: TapeRecord; version: Version };
export type Span = { start: number; end: number };
export type FrameOutcome =
  | (Span & { status: 'valid'; version: Version; record: TapeRecord })
  | (Span & { status: 'invalid'; code: string });

function bodyOf(record: TapeRecord, version: Version): { kind: number; bytes: Buffer } {
  switch (record.kind) {
    case 'open': {
      const bytes = Buffer.alloc(3);
      bytes[0] = record.plan === 'fresh' ? 1 : 2;
      bytes.writeUInt16BE(record.expected, 1);
      return { kind: OPEN, bytes };
    }
    case 'sample': {
      if (version === 1) {
        const bytes = Buffer.alloc(5);
        bytes.writeUInt16BE(record.massMg / 1000, 0);
        bytes.writeUInt16BE(record.sugarMilli / 100, 2);
        bytes[4] = record.color;
        return { kind: SAMPLE, bytes };
      }
      const bytes = Buffer.alloc(7);
      bytes.writeUInt32BE(record.massMg, 0);
      bytes.writeUInt16BE(record.sugarMilli, 4);
      bytes[6] = record.color;
      return { kind: SAMPLE, bytes };
    }
    case 'seal': {
      const bytes = Buffer.alloc(MAX_BODY);
      bytes.writeUInt16BE(record.count, 0);
      Buffer.from(record.digest, 'hex').copy(bytes, 2);
      return { kind: SEAL, bytes };
    }
  }
}

export function encodeFrame(record: TapeRecord, version: Version): Buffer {
  assertRecord(record);
  if (!isVersion(version)) {
    throw new RecordError('version');
  }
  if (!isRepresentable(record, version)) {
    throw new RecordError('precision-loss');
  }
  const { kind, bytes } = bodyOf(record, version);
  const station = Buffer.from(record.station, 'ascii');
  const lot = Buffer.from(record.lot, 'ascii');
  const header = Buffer.alloc(HEADER_BYTES);
  header[0] = MARKER;
  header[1] = version;
  header[2] = kind;
  header.writeUInt16BE(record.seq, 3);
  header[5] = station.length;
  header[6] = lot.length;
  const content = Buffer.concat([header, station, lot, bytes]);
  const check = Buffer.alloc(CRC_BYTES);
  check.writeUInt32BE(crc32(content));
  const frame = Buffer.alloc((content.length + check.length) * 2 + 1);
  let end = 0;
  for (const byte of Buffer.concat([content, check])) {
    if (byte === 0 || byte === ESCAPE) {
      frame[end++] = ESCAPE;
      frame[end++] = byte === 0 ? 1 : 2;
    } else {
      frame[end++] = byte;
    }
  }
  frame[end++] = 0;
  return frame.subarray(0, end);
}

function unpack(segment: Buffer): Buffer {
  const packed = Buffer.alloc(Math.min(segment.length, MAX_PACKED));
  let write = 0;
  for (let i = 0; i < segment.length; i++) {
    let byte = segment.readUInt8(i);
    if (byte === 0) {
      throw new RecordError('delimiter');
    }
    if (byte === ESCAPE) {
      const escaped = segment[i + 1];
      if (escaped !== 1 && escaped !== 2) {
        throw new RecordError('escape');
      }
      byte = escaped === 1 ? 0 : ESCAPE;
      i++;
    }
    if (write === packed.length) {
      throw new RecordError('oversized');
    }
    packed[write++] = byte;
  }
  return packed.subarray(0, write);
}

function identifierAt(packed: Buffer, start: number, end: number): string {
  const value = packed.toString('latin1', start, end);
  if (!isIdentifier(value)) {
    throw new RecordError('identifier');
  }
  return value;
}

function readRecord(content: Buffer, version: Version): TapeRecord {
  const kind = content.readUInt8(2);
  const seq = content.readUInt16BE(3);
  const stationLength = content.readUInt8(5);
  const lotLength = content.readUInt8(6);
  const lotStart = HEADER_BYTES + stationLength;
  const dataStart = lotStart + lotLength;
  if (dataStart > content.length || stationLength > MAX_ID_BYTES || lotLength > MAX_ID_BYTES) {
    throw new RecordError('identifier-length');
  }
  const station = identifierAt(content, HEADER_BYTES, lotStart);
  const lot = identifierAt(content, lotStart, dataStart);
  const body = content.subarray(dataStart);
  if (kind === OPEN && body.length === 3) {
    const plan = body.readUInt8(0);
    if (plan !== 1 && plan !== 2) {
      throw new RecordError('plan');
    }
    if (seq !== 0) {
      throw new RecordError('open-count');
    }
    return { station, lot, kind: 'open', seq, plan: plan === 1 ? 'fresh' : 'processing',
      expected: body.readUInt16BE(1) };
  }
  if (kind === SAMPLE) {
    if (version === 1 && body.length === 5) {
      return { station, lot, kind: 'sample', seq,
        massMg: body.readUInt16BE(0) * 1000, sugarMilli: body.readUInt16BE(2) * 100,
        color: body.readUInt8(4) };
    }
    if (version === 2 && body.length === 7) {
      return { station, lot, kind: 'sample', seq,
        massMg: body.readUInt32BE(0), sugarMilli: body.readUInt16BE(4), color: body.readUInt8(6) };
    }
  }
  if (kind === SEAL && body.length === MAX_BODY) {
    return { station, lot, kind: 'seal', seq,
      count: body.readUInt16BE(0), digest: body.toString('hex', 2) };
  }
  throw new RecordError(kind === OPEN || kind === SAMPLE || kind === SEAL ? 'body-length' : 'record-kind');
}

export function decodeSegment(segment: Buffer): DecodedRecord {
  if (segment.length > MAX_SEGMENT) {
    throw new RecordError('oversized');
  }
  const packed = unpack(segment);
  if (packed.length < HEADER_BYTES + CRC_BYTES) {
    throw new RecordError('short-frame');
  }
  const content = packed.subarray(0, -CRC_BYTES);
  if (packed.readUInt32BE(content.length) !== crc32(content)) {
    throw new RecordError('checksum');
  }
  if (content.readUInt8(0) !== MARKER) {
    throw new RecordError('marker');
  }
  const version = content.readUInt8(1);
  if (!isVersion(version)) {
    throw new RecordError('version');
  }
  const record = readRecord(content, version);
  assertRecord(record);
  return { record, version };
}

export class TapeDecoder {
  readonly #segment = Buffer.alloc(MAX_SEGMENT);
  #length = 0;
  #oversized = false;
  #position = 0;
  #start = 0;
  #closed = false;

  *write(chunk: Buffer): Generator<FrameOutcome> {
    if (this.#closed) {
      throw new Error('字节流已结束');
    }
    for (const byte of chunk) {
      this.#position++;
      if (byte === 0) {
        const frame = this.#closeSegment();
        if (frame) {
          yield frame;
        }
      } else if (this.#length < MAX_SEGMENT) {
        this.#segment[this.#length++] = byte;
      } else {
        this.#oversized = true;
      }
    }
  }

  finish(): FrameOutcome | undefined {
    if (this.#closed) {
      throw new Error('字节流已结束');
    }
    this.#closed = true;
    if (this.#position === this.#start) {
      return undefined;
    }
    return { start: this.#start, end: this.#position, status: 'invalid',
      code: this.#oversized ? 'oversized' : 'unterminated' };
  }

  #closeSegment(): FrameOutcome | undefined {
    const span = { start: this.#start, end: this.#position };
    const length = this.#length;
    const oversized = this.#oversized;
    this.#start = this.#position;
    this.#length = 0;
    this.#oversized = false;
    if (length === 0) {
      return undefined;
    }
    if (oversized) {
      return { ...span, status: 'invalid', code: 'oversized' };
    }
    try {
      const decoded = decodeSegment(this.#segment.subarray(0, length));
      return { ...span, status: 'valid', ...decoded };
    } catch (error) {
      if (!(error instanceof RecordError)) {
        throw error;
      }
      return { ...span, status: 'invalid', code: error.code };
    }
  }
}
