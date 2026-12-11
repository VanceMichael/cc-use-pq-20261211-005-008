import { sealDigest } from '../grading/policy.js';
import { encodeFrame, TapeDecoder, type FrameOutcome } from '../wire/framing.js';
import type { OpenRecord, SampleRecord, SealRecord, TapeRecord, Version } from '../wire/record.js';

export function makeLot(lot = 'CITRUS-06', station = 'LINE-02', precise = false) {
  const open: OpenRecord = { station, lot, kind: 'open', seq: 0, plan: 'fresh', expected: 3 };
  const sample = (seq: number, massMg: number, sugarMilli: number, color: number): SampleRecord => (
    { station, lot, kind: 'sample', seq, massMg, sugarMilli, color }
  );
  const samples = [
    sample(1, precise ? 90_007 : 90_000, 12_000, 3),
    sample(2, 65_000, 10_000, 2),
    sample(3, 44_000, 8_000, 3),
  ] as const;
  const seal: SealRecord = { station, lot, kind: 'seal', seq: 4, count: 3, digest: sealDigest(open, samples) };
  const records = [open, ...samples, seal];
  return { open, samples, seal, records };
}

export function tape(records: readonly TapeRecord[], version: Version = 2): Buffer {
  return Buffer.concat(records.map(record => encodeFrame(record, version)));
}

export function scan(tape: Buffer, chunk = tape.length || 1): FrameOutcome[] {
  const scanner = new TapeDecoder();
  const events = [];
  for (let start = 0; start < tape.length; start += chunk) {
    events.push(...scanner.write(tape.subarray(start, start + chunk)));
  }
  const tail = scanner.finish();
  if (tail) {
    events.push(tail);
  }
  return events;
}

export function makeBigLot(lot: string, station: string, count: number, precise = false) {
  const open: OpenRecord = { station, lot, kind: 'open', seq: 0, plan: 'fresh', expected: count };
  const samples: SampleRecord[] = Array.from({ length: count }, (_unused, index) => ({
    station,
    lot,
    kind: 'sample',
    seq: index + 1,
    massMg: precise && index % 3 === 0 ? 90_000 + (index % 7) : 90_000,
    sugarMilli: 12_000,
    color: 3,
  }));
  const seal: SealRecord = {
    station,
    lot,
    kind: 'seal',
    seq: count + 1,
    count,
    digest: sealDigest(open, samples),
  };
  return { open, samples, seal, records: [open, ...samples, seal] };
}
