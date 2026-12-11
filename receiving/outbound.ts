import { createHash } from 'node:crypto';
import { encodeFrame } from '../wire/framing.js';
import {
  isRepresentable,
  isVersion,
  RecordError,
  type OpenRecord,
  type SampleRecord,
  type SealRecord,
  type TapeRecord,
  type Version,
} from '../wire/record.js';

type VerifiedLot = { open: OpenRecord; samples: readonly SampleRecord[]; seal: SealRecord };

export type VerifiedExport = {
  tape: Buffer;
  version: Version;
  sealDigest: string;
  tapeDigest: string;
};

type ExportResult =
  | { ok: true; export: VerifiedExport }
  | { ok: false; sequences: number[] };

export function buildExport(lot: VerifiedLot, version: Version): ExportResult {
  if (!isVersion(version)) {
    throw new RecordError('version');
  }
  const incompatible = lot.samples.filter(sample => !isRepresentable(sample, version));
  if (incompatible.length > 0) {
    return { ok: false, sequences: incompatible.map(sample => sample.seq) };
  }
  const records: TapeRecord[] = [lot.open, ...lot.samples, lot.seal];
  const tape = Buffer.concat(records.map(record => encodeFrame(record, version)));
  return {
    ok: true,
    export: {
      version,
      sealDigest: lot.seal.digest,
      tapeDigest: createHash('sha256').update(tape).digest('hex'),
      tape,
    },
  };
}
