import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { Lots, type Evidence } from '../grading/lots.js';
import { gradeSample, missingRanges, sealDigest } from '../grading/policy.js';
import type { TapeRecord } from '../wire/record.js';
import { makeLot } from './fixtures.js';

const evidence: Evidence = { receipt: 'a'.repeat(64), start: 10, end: 20, version: 2 };

test('有序与乱序来件可核验相同封签，对缺失槽位给出连续范围', () => {
  const lots = new Lots();
  const { open, samples, seal, records } = makeLot();
  assert.equal(lots.review(open), undefined);
  assert.equal(lots.add(seal, evidence), 'recorded');
  assert.equal(lots.add(samples[1], evidence), 'recorded');
  assert.equal(lots.review(open)?.view.status, 'awaiting-open');
  lots.add(open, evidence);
  assert.deepEqual(lots.review(open)?.view, {
    station: open.station,
    lot: open.lot,
    status: 'incomplete',
    expected: 3,
    observedSamples: 1,
    missing: [{ first: 1, last: 1 }, { first: 3, last: 3 }],
    conflicts: [],
    unexpected: [],
    reason: 'missing-records',
    digest: null,
    grades: null,
  });
  lots.add(samples[2], evidence);
  lots.add(samples[0], evidence);
  const review = lots.review(open);
  assert.equal(review?.view.status, 'verified');
  assert.equal(review?.view.digest, seal.digest);
  assert.deepEqual(review?.view.grades, {
    'fresh-premium': 1, 'fresh-standard': 1, processing: 0, reject: 1,
  });
  assert.deepEqual(review?.verified?.samples, samples);
  const sorted = new Lots();
  for (const record of records) {
    sorted.add(record, evidence);
  }
  assert.deepEqual(sorted.review(open), review);
});

test('同测量不同版本是重复，有不同值的槽位阻断批次并分页保留证据', () => {
  const lots = new Lots();
  const { open, samples, records } = makeLot();
  for (const record of records) {
    lots.add(record, evidence);
  }
  const second = { ...evidence, receipt: 'b'.repeat(64), version: 1 as const, start: 40, end: 60 };
  assert.equal(lots.add(samples[1], second), 'duplicate');
  assert.equal(lots.review(open)?.view.status, 'verified');
  const conflicting = { ...samples[1], sugarMilli: 10_500 };
  assert.equal(lots.add(conflicting, second), 'conflict');
  assert.equal(lots.add(conflicting, evidence), 'duplicate');
  assert.deepEqual(lots.review(open)?.view.conflicts, [2]);
  assert.equal(lots.review(open)?.view.observedSamples, 3);
  assert.equal(lots.review(open)?.view.grades, null);
  assert.equal(lots.review(open)?.verified, null);
  const first = lots.slot(open, 2, 0, 2);
  const later = lots.slot(open, 2, 2, 2);
  assert.equal(first?.variantCount, 2);
  assert.equal(first?.totalEvidence, 4);
  assert.equal(first?.nextOffset, 2);
  assert.deepEqual(first?.observations.map(item => item.decision), ['recorded', 'duplicate']);
  assert.deepEqual(later?.observations.map(item => item.decision), ['conflict', 'duplicate']);
  assert.deepEqual(later?.observations[0]?.evidence, second);
  assert.equal(later?.nextOffset, null);
  assert.equal(lots.slot(open, 100, 0, 20), undefined);
});

test('封签摘要不符、样本挤进封签槽与开批越界分别可诊断', () => {
  const { open, samples, seal } = makeLot();
  const apply = (items: TapeRecord[]) => {
    const lots = new Lots();
    for (const record of items) {
      lots.add(record, evidence);
    }
    return lots.review(open)?.view;
  };
  const wrong = apply([open, ...samples, { ...seal, digest: 'f'.repeat(64) }]);
  assert.equal(wrong?.status, 'inconsistent');
  assert.equal(wrong?.reason, 'seal-check');
  assert.deepEqual(wrong?.missing, []);
  const wrongKind = apply([open, ...samples, { ...samples[0], seq: 4 }]);
  assert.deepEqual(wrongKind?.unexpected, [4]);
  assert.equal(wrongKind?.reason, 'unexpected-slots');
  const beyond = apply([open, ...samples, seal, { ...samples[0], seq: 6 }]);
  assert.deepEqual(beyond?.unexpected, [6]);
  assert.equal(beyond?.grades, null);
  const clash = apply([open, { ...open, plan: 'processing' }, ...samples, seal]);
  assert.equal(clash?.reason, 'slot-conflict');
  assert.equal(clash?.expected, null);
  assert.deepEqual(clash?.conflicts, [0]);
});

test('鲜果和加工档口独立执行重量糖度色级边界', () => {
  const sample = makeLot().samples[0];
  assert.equal(gradeSample('fresh', sample), 'fresh-premium');
  assert.equal(gradeSample('fresh', { ...sample, massMg: 89_999 }), 'fresh-standard');
  assert.equal(gradeSample('fresh', { ...sample, sugarMilli: 11_999 }), 'fresh-standard');
  assert.equal(gradeSample('fresh', { ...sample, color: 2 }), 'fresh-standard');
  assert.equal(gradeSample('fresh', { ...sample, massMg: 65_000, sugarMilli: 10_000, color: 2 }), 'fresh-standard');
  assert.equal(gradeSample('fresh', { ...sample, massMg: 64_999 }), 'processing');
  assert.equal(gradeSample('fresh', { ...sample, color: 1 }), 'processing');
  assert.equal(gradeSample('fresh', { ...sample, massMg: 45_000, sugarMilli: 8_000 }), 'processing');
  assert.equal(gradeSample('processing', sample), 'processing');
  assert.equal(gradeSample('processing', { ...sample, massMg: 44_999 }), 'reject');
  assert.equal(gradeSample('processing', { ...sample, sugarMilli: 7_999 }), 'reject');
  assert.equal(gradeSample('processing', { ...sample, color: 0 }), 'reject');
  assert.deepEqual(missingRanges([1, 2, 3, 6, 9, 10]), [
    { first: 1, last: 3 }, { first: 6, last: 6 }, { first: 9, last: 10 },
  ]);
});

test('封签绑定分选计划、批次、站点与槽位顺序', () => {
  const { open, samples } = makeLot();
  const bytes = [
    'orchard-tape/1',
    'LINE-02/CITRUS-06',
    'fresh:3',
    '1:90000:12000:3',
    '2:65000:10000:2',
    '3:44000:8000:3',
    '',
  ].join('\n');
  const canonical = createHash('sha256').update(bytes, 'ascii').digest('hex');
  assert.equal(sealDigest(open, samples), canonical);
  assert.notEqual(sealDigest({ ...open, plan: 'processing' }, samples), canonical);
  assert.notEqual(sealDigest({ ...open, station: 'LINE-03' }, samples), canonical);
  assert.notEqual(sealDigest(open, [...samples].reverse()), canonical);
});
