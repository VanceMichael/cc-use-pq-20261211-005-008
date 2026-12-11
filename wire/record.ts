export const MAX_SAMPLES = 2048;
export const MAX_ID_BYTES = 24;
export const MAX_MASS = 2_000_000;
export const MAX_SUGAR = 40_000;
export const MAX_COLOR = 4;

export type Version = 1 | 2;
export type LotIdentity = { station: string; lot: string };
export type Plan = 'fresh' | 'processing';

export type OpenRecord = LotIdentity & {
  kind: 'open';
  seq: 0;
  plan: Plan;
  expected: number;
};

export type SampleRecord = LotIdentity & {
  kind: 'sample';
  seq: number;
  massMg: number;
  sugarMilli: number;
  color: number;
};

export type SealRecord = LotIdentity & {
  kind: 'seal';
  seq: number;
  count: number;
  digest: string;
};

export type TapeRecord = OpenRecord | SampleRecord | SealRecord;

export class RecordError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function isIdentifier(value: string): boolean {
  return value.length > 0 && value.length <= MAX_ID_BYTES &&
    /^[A-Z0-9]/.test(value) && !/[^A-Z0-9_-]/.test(value);
}

export function isVersion(value: number): value is Version {
  return value === 1 || value === 2;
}

export function isUInt(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

export function isDigest(value: string): boolean {
  return value.length === 64 && !/[^a-f0-9]/.test(value);
}

export function assertIdentity(identity: LotIdentity): void {
  if (!isIdentifier(identity.station) || !isIdentifier(identity.lot)) {
    throw new RecordError('identifier');
  }
}

export function assertRecord(record: TapeRecord): void {
  assertIdentity(record);
  switch (record.kind) {
    case 'open':
      if (record.seq !== 0 || !isUInt(record.expected, 1, MAX_SAMPLES)) {
        throw new RecordError('open-count');
      }
      if (record.plan !== 'fresh' && record.plan !== 'processing') {
        throw new RecordError('plan');
      }
      break;
    case 'sample':
      if (!isUInt(record.seq, 1, MAX_SAMPLES)) {
        throw new RecordError('sample-sequence');
      }
      if (!isUInt(record.massMg, 1, MAX_MASS) ||
          !isUInt(record.sugarMilli, 0, MAX_SUGAR) ||
          !isUInt(record.color, 0, MAX_COLOR)) {
        throw new RecordError('sample-range');
      }
      break;
    case 'seal':
      if (!isUInt(record.count, 1, MAX_SAMPLES) || record.seq !== record.count + 1) {
        throw new RecordError('seal-count');
      }
      if (!isDigest(record.digest)) {
        throw new RecordError('seal-digest');
      }
      break;
    default:
      throw new RecordError('record-kind');
  }
}

export function isRepresentable(record: TapeRecord, version: Version): boolean {
  if (version === 2 || record.kind !== 'sample') {
    return true;
  }
  return record.massMg % 1000 === 0 && record.sugarMilli % 100 === 0;
}

export function lotKey(identity: LotIdentity): string {
  return `${identity.station}/${identity.lot}`;
}

export function recordKey(record: TapeRecord): string {
  switch (record.kind) {
    case 'open':
      return `open:${record.plan}:${record.expected}`;
    case 'sample':
      return `sample:${record.massMg}:${record.sugarMilli}:${record.color}`;
    case 'seal':
      return `seal:${record.count}:${record.digest}`;
  }
}
