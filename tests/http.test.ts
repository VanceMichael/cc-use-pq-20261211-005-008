import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { LotView, SlotView } from '../grading/lots.js';
import { MAX_UPLOAD_BYTES } from '../depot/receipts.js';
import { Intake, type LotPage, type Receipt, type UploadResult } from '../receiving/intake.js';
import { createTapeServer } from '../service/http.js';
import { makeLot, scan, tape } from './fixtures.js';
import { call, close, listen, upload } from './http-client.js';

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'orchard-http-'));
  const server = createTapeServer(await Intake.open(dir), error => t.diagnostic(String(error)));
  const port = await listen(server);
  t.after(async () => {
    await close(server);
    await rm(dir, { recursive: true, force: true });
  });
  return port;
}

test('同一上传中损坏帧不跨批传播，补收放行后仍能查原始字节', async t => {
  const port = await setup(t);
  const { open, samples, seal } = makeLot();
  const other = makeLot('OTHER');
  const base = `/lots/${open.station}/${open.lot}`;
  const damaged = Buffer.from([255, 33, 0]);
  const head = tape([seal, open, samples[1]], 1);
  const tail = tape(other.records, 2);
  const a = await upload(port, head, damaged.subarray(0, 1), damaged.subarray(1), tail);
  assert.equal(a.status, 201);
  const result = a.json<UploadResult>();
  assert.equal(result.replay, false);
  assert.equal(a.headers.location, `/receipts/${result.receipt.id}`);
  assert.equal(result.receipt.bytes, head.length + damaged.length + tail.length);
  assert.deepEqual(result.receipt.counts, { recorded: 8, duplicate: 0, conflict: 0, invalid: 1 });
  const frame = result.receipt.frames[3];
  assert.deepEqual(frame, { start: head.length, end: head.length + damaged.length, status: 'invalid', code: 'escape' });
  const raw = await call(port, `${a.headers.location}/evidence?start=${head.length}&end=${head.length + damaged.length}`);
  assert.equal(raw.status, 200);
  assert.deepEqual(raw.body, damaged);
  const incomplete = await call(port, base);
  assert.equal(incomplete.json<LotView>().status, 'incomplete');
  assert.equal((await call(port, `${base}/tape?version=1`)).status, 409);
  const unrelated = await call(port, `/lots/${other.open.station}/OTHER`);
  assert.equal(unrelated.json<LotView>().status, 'verified');

  const b = await upload(port, tape([samples[0], samples[1], samples[2]], 2));
  assert.equal(b.status, 201);
  assert.equal(b.json<UploadResult>().receipt.counts.duplicate, 1);
  const exportA = await call(port, `${base}/tape?version=1`);
  assert.equal(exportA.status, 200);
  assert.equal(exportA.headers['x-tape-version'], '1');
  assert.equal(exportA.headers['x-seal-digest'], seal.digest);
  assert.equal(exportA.headers.etag, `"${createHash('sha256').update(exportA.body).digest('hex')}"`);
  assert.deepEqual(exportA.body, tape([open, ...samples, seal], 1));
  assert.equal(scan(exportA.body).length, 5);

  const slotFirst = (await call(port, `${base}/slots/2?limit=1`)).json<SlotView>();
  const slotSecond = (await call(port, `${base}/slots/2?offset=1`)).json<SlotView>();
  assert.equal(slotFirst.variantCount, 1);
  assert.equal(slotFirst.nextOffset, 1);
  assert.equal(slotSecond.nextOffset, null);
  assert.equal(slotSecond.observations[0]?.evidence.receipt, b.json<UploadResult>().receipt.id);
  const replay = await upload(port, Buffer.concat([head, damaged, tail]));
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.json<UploadResult>(), { replay: true, receipt: result.receipt });
  assert.deepEqual((await call(port, a.headers.location ?? '')).json<Receipt>(), result.receipt);
});

test('精确批次只能转新版，新增证据冲突即时阻断两个版本的出带', async t => {
  const port = await setup(t);
  const { open, samples, records } = makeLot('PRECISE', 'LINE-09', true);
  const base = '/lots/LINE-09/PRECISE';
  assert.equal((await upload(port, tape(records))).status, 201);
  const tooPrecise = await call(port, `${base}/tape?version=1`);
  assert.equal(tooPrecise.status, 422);
  assert.deepEqual(tooPrecise.json(), { error: 'precision-loss', details: { sequences: [1] } });
  const exact = await call(port, `${base}/tape?version=2`);
  assert.equal(exact.status, 200);
  assert.deepEqual(exact.body, tape(records));
  const changed = await upload(port, tape([{ ...samples[0], massMg: 90_000 }], 1));
  assert.equal(changed.json<UploadResult>().receipt.counts.conflict, 1);
  const lot = (await call(port, base)).json<LotView>();
  assert.equal(lot.status, 'conflict');
  assert.equal(lot.digest, null);
  assert.deepEqual(lot.conflicts, [1]);
  assert.equal((await call(port, `${base}/tape?version=1`)).status, 409);
  assert.equal((await call(port, `${base}/tape?version=2`)).status, 409);
  assert.deepEqual((await call(port, `/lots/${open.station}/PRECISE/slots/1`))
    .json<SlotView>().observations.map(obs => obs.evidence.version), [2, 1]);
});

test('按站点及稳定字典顺序分页，参数或介质错误不产生收件', async t => {
  const port = await setup(t);
  const sameName = ['LINE-02', 'LINE-01', 'LINE-03'].map(station => makeLot('SAME', station));
  const more = makeLot('APRICOT', 'LINE-02');
  for (const lot of [...sameName, more]) {
    await upload(port, tape(lot.records));
  }
  const p1 = (await call(port, '/lots?station=LINE-02&limit=1')).json<LotPage>();
  assert.equal(p1.items[0]?.lot, 'APRICOT');
  assert.equal(p1.next, 'LINE-02/APRICOT');
  const p2 = (await call(port, `/lots?station=LINE-02&after=${encodeURIComponent(p1.next ?? '')}`)).json<LotPage>();
  assert.equal(p2.items[0]?.lot, 'SAME');
  assert.equal(p2.next, null);
  const all = (await call(port, '/lots')).json<LotPage>();
  assert.deepEqual(all.items.map(item => [item.station, item.lot]), [
    ['LINE-01', 'SAME'], ['LINE-02', 'APRICOT'], ['LINE-02', 'SAME'], ['LINE-03', 'SAME'],
  ]);
  for (const path of [
    '/lots?limit=0', '/lots?limit=02', '/lots?limit=2&limit=3', '/lots?debug=1',
    '/lots?station=LINE-02&after=LINE-01%2FSAME', '/lots/line-01/SAME', '/lots/LINE-01/SAME/tape',
  ]) {
    assert.equal((await call(port, path)).status, 400, path);
  }
  assert.equal((await call(port, '/lots/LINE-02/UNKNOWN')).status, 404);
  const method = await call(port, '/receipts');
  assert.equal(method.status, 405);
  assert.equal(method.headers.allow, 'POST');
  assert.equal((await call(port, '/receipts', { method: 'POST' })).status, 415);
  assert.equal((await upload(port, Buffer.alloc(MAX_UPLOAD_BYTES + 1))).status, 413);
  const final = await upload(port, tape(makeLot('FINAL').records));
  assert.equal(final.json<UploadResult>().receipt.ordinal, 5);
});
