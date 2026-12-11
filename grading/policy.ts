import { createHash } from 'node:crypto';
import {
  lotKey,
  type OpenRecord,
  type Plan,
  type SampleRecord,
} from '../wire/record.js';

export type Grade = 'fresh-premium' | 'fresh-standard' | 'processing' | 'reject';
export type GradeCounts = Record<Grade, number>;

export function gradeSample(plan: Plan, sample: SampleRecord): Grade {
  if (sample.color === 0 || sample.massMg < 45_000 || sample.sugarMilli < 8_000) {
    return 'reject';
  }
  if (plan === 'processing') {
    return 'processing';
  }
  if (sample.massMg >= 90_000 && sample.sugarMilli >= 12_000 && sample.color >= 3) {
    return 'fresh-premium';
  }
  if (sample.massMg >= 65_000 && sample.sugarMilli >= 10_000 && sample.color >= 2) {
    return 'fresh-standard';
  }
  return 'processing';
}

export function gradeCounts(plan: Plan, samples: readonly SampleRecord[]): GradeCounts {
  const counts: GradeCounts = {
    'fresh-premium': 0,
    'fresh-standard': 0,
    processing: 0,
    reject: 0,
  };
  for (const sample of samples) {
    counts[gradeSample(plan, sample)]++;
  }
  return counts;
}

export function sealDigest(open: OpenRecord, ordered: readonly SampleRecord[]): string {
  const hash = createHash('sha256');
  hash.update(`orchard-tape/1\n${lotKey(open)}\n${open.plan}:${open.expected}\n`, 'ascii');
  for (const sample of ordered) {
    hash.update(`${sample.seq}:${sample.massMg}:${sample.sugarMilli}:${sample.color}\n`, 'ascii');
  }
  return hash.digest('hex');
}

export type MissingRange = { first: number; last: number };

export function missingRanges(missing: readonly number[]): MissingRange[] {
  const ranges: MissingRange[] = [];
  for (const seq of missing) {
    const last = ranges.at(-1);
    if (last && last.last + 1 === seq) {
      last.last = seq;
    } else {
      ranges.push({ first: seq, last: seq });
    }
  }
  return ranges;
}
