import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { MAX_RECEIPTS, ReceiptDepot, receiptId } from '../depot/receipts.js';
import { Intake, MAX_OUTCOMES } from '../receiving/intake.js';
import { makeLot, tape } from './fixtures.js';

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'orchard-depot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('收件重放保存次序、重复凭证、损坏范围与批次判断', async t => {
  const dir = await directory(t);
  const intake = await Intake.open(dir);
  const { open, samples, seal } = makeLot();
  const bad = Buffer.from([255, 7, 0]);
  const prior = tape([open, samples[0], seal], 1);
  const a = await intake.submit(Buffer.concat([prior, bad]));
  const b = await intake.submit(tape([samples[0], samples[1], samples[2]], 2));
  assert.equal(a.replay, false);
  assert.equal(a.receipt.ordinal, 1);
  assert.deepEqual(a.receipt.counts, { recorded: 3, duplicate: 0, conflict: 0, invalid: 1 });
  assert.equal(b.receipt.ordinal, 2);
  assert.deepEqual(b.receipt.counts, { recorded: 2, duplicate: 1, conflict: 0, invalid: 0 });
  assert.deepEqual(await intake.evidence(a.receipt.id, prior.length, prior.length + bad.length), bad);
  const ready = await intake.lot(open);
  const exportBefore = await intake.outbound(open, 1);
  assert.equal(ready.status, 'verified');
  await writeFile(join(dir, '.pending-fixture'), '未提交临时写入');
  const restored = await Intake.open(dir);
  assert.deepEqual(await restored.lot(open), ready);
  assert.deepEqual(await restored.receipt(a.receipt.id), a.receipt);
  assert.deepEqual(await restored.receipt(b.receipt.id), b.receipt);
  assert.deepEqual(await restored.outbound(open, 1), exportBefore);
  const replay = await restored.submit(Buffer.concat([prior, bad]));
  assert.deepEqual(replay, { replay: true, receipt: a.receipt });
  assert.deepEqual((await restored.slot(open, 1)).observations.map(obs => obs.evidence.version), [1, 2]);
  assert.equal((await readdir(dir)).filter(name => name.endsWith('.tape')).length, 2);
});

test('两个收件实例竞争同一持久化编号时可恢复到唯一有序结果', async t => {
  const dir = await directory(t);
  const left = await Intake.open(dir);
  const right = await Intake.open(dir);
  const { open, samples, seal } = makeLot();
  const first = tape([open, samples[0]], 2);
  const rest = tape([samples[1], samples[2], seal], 2);
  const results = await Promise.all([left.submit(first), right.submit(first), right.submit(rest)]);
  assert.equal(results.filter(result => !result.replay).length, 2);
  assert.equal(results[0]?.receipt.id, receiptId(first));
  assert.equal(results[1]?.receipt.id, receiptId(first));
  assert.deepEqual(results.map(result => result.receipt.ordinal), [1, 1, 2]);
  assert.equal((await left.lot(open)).status, 'verified');
  assert.equal((await right.lot(open)).status, 'verified');
  const depot = await ReceiptDepot.open(dir);
  assert.equal(await depot.count(), 2);
  assert.deepEqual((await depot.read(2)).tape, rest);
});

test('已登记文件无法通过摘要时拒绝恢复与取证', async t => {
  const dir = await directory(t);
  const intake = await Intake.open(dir);
  const result = await intake.submit(tape(makeLot().records));
  const filename = join(dir, '000001.tape');
  const bytes = await readFile(filename);
  bytes[bytes.length - 2] = 7;
  await writeFile(filename, bytes);
  await assert.rejects(Intake.open(dir), { code: 'corrupt-depot' });
  await assert.rejects(intake.evidence(result.receipt.id, 0, 1), { code: 'corrupt-depot' });
});

test('持久库编号缺口独立于未提交的临时文件，必须报错', async t => {
  const dir = await directory(t);
  const intake = await Intake.open(dir);
  await intake.submit(tape(makeLot().records));
  await rename(join(dir, '000001.tape'), join(dir, '000002.tape'));
  await assert.rejects(Intake.open(dir), { code: 'corrupt-depot' });
  await assert.rejects(intake.list(undefined, undefined, 10), { code: 'corrupt-depot' });
});

test('超过帧预算整笔拒收，合法的坏帧收件仍可查证', async t => {
  const dir = await directory(t);
  const intake = await Intake.open(dir);
  const large = Buffer.alloc((MAX_OUTCOMES + 1) * 2);
  for (let i = 0; i < large.length; i += 2) {
    large[i] = 9;
  }
  await assert.rejects(intake.submit(large), { code: 'frame-budget' });
  await assert.rejects(intake.submit(Buffer.alloc(0)), { code: 'empty-upload' });
  assert.equal((await readdir(dir)).length, 0);
  const justFits = large.subarray(0, -2);
  const result = await intake.submit(justFits);
  assert.equal(result.receipt.ordinal, 1);
  assert.equal(result.receipt.counts.invalid, MAX_OUTCOMES);
  assert.deepEqual(result.receipt.frames.at(-1), {
    start: justFits.length - 2, end: justFits.length, status: 'invalid', code: 'short-frame',
  });
  assert.deepEqual(await intake.list(undefined, undefined, 10), { items: [], next: null });
  await assert.rejects(intake.evidence(result.receipt.id, 1, 1), { code: 'evidence-range' });
  await assert.rejects(intake.evidence(result.receipt.id, 0, 4097), { code: 'evidence-range' });
});

test('达到收件容量后仍允许确认原先已持久化的完全相同字节', async t => {
  const dir = await directory(t);
  const intake = await Intake.open(dir);
  for (let current = 1; current <= MAX_RECEIPTS; current++) {
    const res = await intake.submit(Buffer.from([current, 0]));
    assert.equal(res.receipt.ordinal, current);
    assert.equal(res.replay, false);
  }
  await assert.rejects(intake.submit(Buffer.from([128, 0])), { code: 'depot-capacity' });
  const replay = await intake.submit(Buffer.from([1, 0]));
  assert.equal(replay.replay, true);
  assert.equal(replay.receipt.ordinal, 1);
  assert.equal((await readdir(dir)).length, MAX_RECEIPTS);
});
