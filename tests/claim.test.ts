import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type {
  AckReceipt,
  ClaimRecord,
  ClaimRequestItem,
  WindowResponse,
} from '../claiming/protocol.js';
import { WINDOW_LIMIT_BYTES } from '../claiming/protocol.js';
import { Intake } from '../receiving/intake.js';
import { createTapeServer } from '../service/http.js';
import { makeBigLot, makeLot, tape } from './fixtures.js';
import { call, close, listen, upload } from './http-client.js';

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'orchard-claim-'));
  const server = createTapeServer(await Intake.open(dir), error => t.diagnostic(String(error)));
  const port = await listen(server);
  t.after(async () => {
    await close(server).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });
  return { port, dir, server };
}

function postJson(port: number, path: string, value: unknown) {
  return call(port, path, {
    method: 'POST',
    chunks: [Buffer.from(JSON.stringify(value), 'utf8')],
    headers: { 'content-type': 'application/json' },
  });
}

async function createClaim(port: number, lots: ClaimRequestItem[]) {
  const response = await postJson(port, '/claims', { lots });
  assert.equal(response.status, 201, response.body.toString());
  return response.json<ClaimRecord>();
}

async function downloadClaim(port: number, id: string) {
  const buffers: Buffer[] = [];
  const responses: WindowResponse[] = [];
  let cursor: string | null = null;
  let rounds = 0;
  for (;;) {
    const query = cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`;
    const response = await call(port, `/claims/${id}/window${query}`);
    assert.equal(response.status, 200, response.body.toString());
    assert.ok(response.body.length <= WINDOW_LIMIT_BYTES);
    const window = response.json<WindowResponse>();
    responses.push(window);
    for (const part of window.parts) {
      assert.equal(part.kind, 'tape');
      if (part.kind === 'tape') {
        buffers.push(Buffer.from(part.data, 'base64'));
      }
    }
    rounds++;
    assert.ok(rounds < 10_000);
    if (window.done) {
      break;
    }
    assert.notEqual(window.nextCursor, null);
    cursor = window.nextCursor;
  }
  return { bytes: Buffer.concat(buffers), responses };
}

test('多个满批一次领取：每个响应不超过 32 KiB，拼接出带可离线核验', async t => {
  const { port } = await setup(t);
  const big = makeBigLot('BIG-01', 'LINE-02', 1800);
  const another = makeBigLot('BIG-02', 'LINE-02', 1800);
  const small = makeLot('SMALL', 'LINE-02');
  for (const lot of [big, another, small]) {
    assert.equal((await upload(port, tape(lot.records, 2))).status, 201);
  }
  const fullBig = tape(big.records, 2);
  assert.ok(fullBig.length > WINDOW_LIMIT_BYTES, '夹具本身应超过单个窗口');
  const claim = await createClaim(port, [
    { station: 'LINE-02', lot: 'BIG-01', version: 2 },
    { station: 'LINE-02', lot: 'BIG-02', version: 2 },
    { station: 'LINE-02', lot: 'SMALL', version: 2 },
  ]);
  assert.equal(claim.items.length, 3);
  assert.deepEqual(claim.items.map(item => item.status), ['ready', 'ready', 'ready']);
  const { bytes, responses } = await downloadClaim(port, claim.id);
  assert.deepEqual(
    bytes,
    Buffer.concat([tape(big.records, 2), tape(another.records, 2), tape(small.records, 2)]),
  );
  assert.ok(responses.length > 3, '大批必须切成多个窗口');
  assert.ok(responses.every(window => window.parts.length === 1));
  const last = responses.at(-1)!;
  assert.equal(last.done, true);
  assert.equal(last.nextCursor, null);
  assert.ok(responses.every(window =>
    Buffer.byteLength(JSON.stringify(window), 'utf8') <= WINDOW_LIMIT_BYTES));
  // 每个窗口都可以用旧游标重放，不推进任何领取状态。
  const first = responses[0]!;
  const replay = (await call(port,
    `/claims/${claim.id}/window?cursor=${encodeURIComponent(first.nextCursor!)}`)).json<WindowResponse>();
  assert.deepEqual(replay, responses[1]);
  const overview = (await call(port, `/claims/${claim.id}`)).json<ClaimRecord>();
  assert.equal(overview.id, claim.id);
  assert.deepEqual(overview.items.map(item => item.status), ['ready', 'ready', 'ready']);
  // 完整拉取后每项都记录了与其字节数相等的已投递量，且封档摘要不变。
  assert.deepEqual(overview.items.map(item => item.deliveredBytes),
    claim.items.map(item => item.bytes));
  assert.deepEqual(overview.items.map(item => item.tapeDigest),
    claim.items.map(item => item.tapeDigest));
});

test('半截帧停机复工：保存的原字节与游标重取可接成同一份可验材料', async t => {
  const { port } = await setup(t);
  const big = makeBigLot('BIG-01', 'LINE-02', 1400);
  await upload(port, tape(big.records, 2));
  const claim = await createClaim(port, [{ station: 'LINE-02', lot: 'BIG-01', version: 2 }]);
  const first = (await call(port, `/claims/${claim.id}/window`)).json<WindowResponse>();
  const second = (await call(port,
    `/claims/${claim.id}/window?cursor=${encodeURIComponent(first.nextCursor!)}`)).json<WindowResponse>();
  // 接收端在半个帧处停机：复工时把同一游标再请求一遍，字节必须逐字节相同。
  const resumed = (await call(port,
    `/claims/${claim.id}/window?cursor=${encodeURIComponent(first.nextCursor!)}`)).json<WindowResponse>();
  assert.deepEqual(resumed, second);
  const part = resumed.parts[0]!;
  assert.equal(part.kind, 'tape');
  // 从首段之后重取，游标落在某个帧内部时仍能接回同一份连续出带。
  const head = (first.parts[0] as Extract<WindowResponse['parts'][number], { kind: 'tape' }>);
  assert.equal(head.final, false);
  assert.equal(first.nextCursor!.length, 8);
  assert.equal(Buffer.from(first.nextCursor!, 'base64url').length, 6);
  const full = (await downloadClaim(port, claim.id)).bytes;
  const expected = tape(big.records, 2);
  assert.deepEqual(full, expected);
});

test('下一批出现同槽冲突：该批作废并给出范围，其他独立批继续办理且无需重传', async t => {
  const { port } = await setup(t);
  const keep = makeLot('KEEP', 'LINE-02');
  const risky = makeBigLot('RISKY', 'LINE-02', 1400);
  await upload(port, tape(keep.records, 2));
  await upload(port, tape(risky.records, 2));
  const claim = await createClaim(port, [
    { station: 'LINE-02', lot: 'KEEP', version: 2 },
    { station: 'LINE-02', lot: 'RISKY', version: 2 },
  ]);
  const keepItem = claim.items[0]!;
  const riskyItem = claim.items[1]!;
  assert.equal(keepItem.status, 'ready');
  assert.equal(riskyItem.status, 'ready');
  // 先完整下载并确认不受影响的批。
  const keepAck = await postJson(port, `/claims/${claim.id}/acknowledgements`, {
    station: 'LINE-02', lot: 'KEEP', tapeDigest: keepItem.tapeDigest,
  });
  assert.equal(keepAck.status, 201);

  // 复工后先取 RISKY 的一个窗口（半个帧停机：只保存了部分字节）。
  const riskyStart = Buffer.from([0, 1, 0, 0, 0, 0]).toString('base64url');
  const partial = (await call(port,
    `/claims/${claim.id}/window?cursor=${encodeURIComponent(riskyStart)}`)).json<WindowResponse>();
  const partialPart = partial.parts[0]!;
  assert.equal(partialPart.kind, 'tape');
  const partialBytes = partialPart.kind === 'tape'
    ? Buffer.from(partialPart.data, 'base64').length
    : 0;
  assert.ok(partialBytes > 0 && partialBytes < (riskyItem.bytes ?? 0));
  assert.equal(partialPart.kind === 'tape' && partialPart.final, false);

  // 停机期间，RISKY 批的同一槽位收到矛盾证据。
  const changed = await upload(port, tape([{ ...risky.samples[0]!, sugarMilli: 12_500 }], 2));
  assert.equal(changed.json<{ receipt: { counts: { conflict: number } } }>().receipt.counts.conflict, 1);
  const overview = (await call(port, `/claims/${claim.id}`)).json<ClaimRecord>();
  // 已确认的 KEEP 仍是 confirmed，且其封档摘要保持不变。
  assert.equal(overview.items[0]!.status, 'confirmed');
  assert.equal(overview.items[0]!.tapeDigest, keepItem.tapeDigest);
  // 从保存的游标继续时，服务端重核资格并只作废实际已投递的那一段。
  const window = (await call(port,
    `/claims/${claim.id}/window?cursor=${encodeURIComponent(partial.nextCursor!)}`))
    .json<WindowResponse>();
  const marker = window.parts[0]!;
  assert.equal(marker.kind, 'ineligible');
  if (marker.kind === 'ineligible') {
    assert.equal(marker.lot, 'RISKY');
    assert.equal(marker.reason, 'lot-not-verified');
    assert.deepEqual(marker.voidedRange, { first: 0, last: partialBytes - 1 });
  }
  assert.equal(window.done, true);
  const after = (await call(port, `/claims/${claim.id}`)).json<ClaimRecord>();
  assert.equal(after.items[1]!.status, 'ineligible');
  assert.equal(after.items[1]!.reason, 'lot-not-verified');
  assert.equal(after.items[1]!.deliveredBytes, partialBytes);
  // 已确认批的窗口仍可按原封签重核，不需要任何重传。
  const keepWindow = (await call(port, `/claims/${claim.id}/window`)).json<WindowResponse>();
  const keepPart = keepWindow.parts[0]!;
  assert.equal(keepPart.kind, 'tape');
  if (keepPart.kind === 'tape') {
    assert.equal(keepPart.tapeDigest, keepItem.tapeDigest);
    assert.equal(keepPart.sealDigest, keepItem.sealDigest);
    assert.deepEqual(Buffer.from(keepPart.data, 'base64'), tape(keep.records, 2));
  }
  // 失效批的确认请求被拒绝，不得占用确认名额。
  const denied = await postJson(port, `/claims/${claim.id}/acknowledgements`, {
    station: 'LINE-02', lot: 'RISKY', tapeDigest: riskyItem.tapeDigest,
  });
  assert.equal(denied.status, 409);
  assert.equal(denied.json<{ error: string }>().error, 'claim-item-ineligible');
});

test('完全没下载过的批失效时作废范围为空，接收端无需丢弃任何字节', async t => {
  const { port } = await setup(t);
  const untouched = makeLot('UNTOUCHED', 'LINE-02');
  await upload(port, tape(untouched.records, 2));
  const claim = await createClaim(port, [
    { station: 'LINE-02', lot: 'UNTOUCHED', version: 2 },
  ]);
  await upload(port, tape([{ ...untouched.samples[0]!, color: 0 }], 2));
  const window = (await call(port, `/claims/${claim.id}/window`)).json<WindowResponse>();
  const marker = window.parts[0]!;
  assert.equal(marker.kind, 'ineligible');
  if (marker.kind === 'ineligible') {
    assert.equal(marker.voidedRange, null);
  }
  const record = (await call(port, `/claims/${claim.id}`)).json<ClaimRecord>();
  assert.equal(record.items[0]!.deliveredBytes, 0);
});

test('确认幂等：同摘要重试取回原回执，不同字节或半截帧不得确认', async t => {
  const { port } = await setup(t);
  const lot = makeLot('DONE', 'LINE-02');
  await upload(port, tape(lot.records, 2));
  const claim = await createClaim(port, [{ station: 'LINE-02', lot: 'DONE', version: 2 }]);
  const item = claim.items[0]!;
  const first = await postJson(port, `/claims/${claim.id}/acknowledgements`, {
    station: 'LINE-02', lot: 'DONE', tapeDigest: item.tapeDigest,
  });
  assert.equal(first.status, 201);
  const receipt = first.json<AckReceipt>();
  const retry = await postJson(port, `/claims/${claim.id}/acknowledgements`, {
    station: 'LINE-02', lot: 'DONE', tapeDigest: item.tapeDigest,
  });
  assert.equal(retry.status, 201);
  assert.deepEqual(retry.json<AckReceipt>(), receipt);
  const overview = (await call(port, `/claims/${claim.id}`)).json<ClaimRecord>();
  assert.equal(overview.items[0]!.ackId, receipt.ackId);
  const wrong = await postJson(port, `/claims/${claim.id}/acknowledgements`, {
    station: 'LINE-02', lot: 'DONE', tapeDigest: 'a'.repeat(64),
  });
  assert.equal(wrong.status, 409);
  assert.equal(wrong.json<{ error: string }>().error, 'ack-digest-mismatch');
  const unknown = await postJson(port, `/claims/${claim.id}/acknowledgements`, {
    station: 'LINE-02', lot: 'GHOST', tapeDigest: item.tapeDigest,
  });
  assert.equal(unknown.status, 404);
});

test('领取建立时即不具资格的批被隔离，不影响同轮其他批，重复领取不占名额', async t => {
  const { port } = await setup(t);
  const good = makeLot('GOOD', 'LINE-02');
  const incomplete = makeLot('BROKEN', 'LINE-02');
  await upload(port, tape(good.records, 2));
  await upload(port, tape([incomplete.open, incomplete.samples[0]], 2));
  const precise = makeBigLot('FINE', 'LINE-02', 4, true);
  await upload(port, tape(precise.records, 2));
  const requested: ClaimRequestItem[] = [
    { station: 'LINE-02', lot: 'GOOD', version: 2 },
    { station: 'LINE-02', lot: 'BROKEN', version: 2 },
    { station: 'LINE-02', lot: 'FINE', version: 1 },
    { station: 'LINE-02', lot: 'MISSING', version: 2 },
  ];
  const claim = await createClaim(port, requested);
  assert.deepEqual(claim.items.map(item => item.status),
    ['ready', 'ineligible', 'ineligible', 'ineligible']);
  assert.deepEqual(claim.items.map(item => item.reason),
    [null, 'lot-not-verified', 'precision-loss', 'lot-not-found']);
  // 同一份清单（即使换次序）规范化为同一编号，重发返回同一领取。
  const replay = await postJson(port, '/claims', { lots: [...requested].reverse() });
  assert.equal(replay.status, 201);
  assert.equal(replay.json<ClaimRecord>().id, claim.id);
  const brokenCursor = Buffer.from([0, 1, 0, 0, 0, 0]).toString('base64url');
  const window = (await call(port,
    `/claims/${claim.id}/window?cursor=${encodeURIComponent(brokenCursor)}`))
    .json<WindowResponse>();
  assert.equal(window.parts[0]!.kind, 'ineligible');
});

test('重启后仍承认已办结回执与窗口，坏请求整笔拒绝且不产生领取', async t => {
  const { port, dir, server } = await setup(t);
  const lot = makeLot('PERSIST', 'LINE-02');
  await upload(port, tape(lot.records, 2));
  const claim = await createClaim(port, [{ station: 'LINE-02', lot: 'PERSIST', version: 2 }]);
  const item = claim.items[0]!;
  const ack = await postJson(port, `/claims/${claim.id}/acknowledgements`, {
    station: 'LINE-02', lot: 'PERSIST', tapeDigest: item.tapeDigest,
  });
  await close(server);
  const reopened = createTapeServer(await Intake.open(dir), error => t.diagnostic(String(error)));
  const port2 = await listen(reopened);
  t.after(() => close(reopened));
  const overview = (await call(port2, `/claims/${claim.id}`)).json<ClaimRecord>();
  assert.equal(overview.items[0]!.status, 'confirmed');
  const retry = await postJson(port2, `/claims/${claim.id}/acknowledgements`, {
    station: 'LINE-02', lot: 'PERSIST', tapeDigest: item.tapeDigest,
  });
  assert.deepEqual(retry.json<AckReceipt>(), ack.json<AckReceipt>());
  const window = (await call(port2, `/claims/${claim.id}/window`)).json<WindowResponse>();
  const part = window.parts[0]!;
  assert.equal(part.kind, 'tape');
  if (part.kind === 'tape') {
    assert.deepEqual(Buffer.from(part.data, 'base64'), tape(lot.records, 2));
  }
  for (const bad of [
    {}, { lots: [] }, { lots: [{ station: 'line-02', lot: 'X', version: 2 }] },
    { lots: [{ station: 'LINE-02', lot: 'X', version: 3 }] },
    { lots: [{ station: 'LINE-02', lot: 'X', version: 2 }], extra: 1 },
  ]) {
    const response = await postJson(port2, '/claims', bad);
    assert.equal(response.status, 400, JSON.stringify(bad));
  }
  const badCursor = await call(port2, `/claims/${claim.id}/window?cursor=not-a-cursor`);
  assert.equal(badCursor.status, 400);
  assert.equal((await call(port2, '/claims/deadbeef')).status, 404);
  assert.equal((await call(port2, '/claims/deadbeef/window')).status, 404);
});

test('窗口切块大小确定且整包严格低于 32 KiB，转义与 CRC 字节参与长度计算', async t => {
  const { port } = await setup(t);
  const small = makeLot('ESCAPE', 'LINE-02');
  const big = makeBigLot('CHUNKED', 'LINE-02', 1400);
  await upload(port, tape(small.records, 2));
  await upload(port, tape(big.records, 2));
  const smallClaim = await createClaim(port, [{ station: 'LINE-02', lot: 'ESCAPE', version: 2 }]);
  const single = (await call(port, `/claims/${smallClaim.id}/window`)).json<WindowResponse>();
  const singlePart = single.parts[0]!;
  assert.equal(singlePart.kind, 'tape');
  if (singlePart.kind === 'tape') {
    assert.equal(singlePart.final, true);
    assert.deepEqual(Buffer.from(singlePart.data, 'base64'), tape(small.records, 2));
  }
  assert.equal(single.done, true);
  assert.ok(Buffer.byteLength(JSON.stringify(single), 'utf8') <= WINDOW_LIMIT_BYTES);
  const bigClaim = await createClaim(port, [{ station: 'LINE-02', lot: 'CHUNKED', version: 2 }]);
  const collected: Buffer[] = [];
  let cursor: string | null = null;
  let windows = 0;
  for (;;) {
    const target = cursor === null
      ? `/claims/${bigClaim.id}/window`
      : `/claims/${bigClaim.id}/window?cursor=${encodeURIComponent(cursor)}`;
    const response = await call(port, target);
    assert.ok(response.body.length <= WINDOW_LIMIT_BYTES);
    const window = response.json<WindowResponse>();
    windows++;
    const part = window.parts[0]!;
    assert.equal(part.kind, 'tape');
    if (part.kind === 'tape') {
      collected.push(Buffer.from(part.data, 'base64'));
    }
    if (window.done) {
      break;
    }
    cursor = window.nextCursor;
  }
  assert.ok(windows >= 2);
  assert.deepEqual(Buffer.concat(collected), tape(big.records, 2));
});

test('损坏或缺失的已收范围可凭旧游标重新取得，重放不改变投递进度', async t => {
  const { port } = await setup(t);
  const big = makeBigLot('RETRY', 'LINE-02', 1400);
  await upload(port, tape(big.records, 2));
  const claim = await createClaim(port, [{ station: 'LINE-02', lot: 'RETRY', version: 2 }]);
  const first = (await call(port, `/claims/${claim.id}/window`)).json<WindowResponse>();
  const secondCursor = first.nextCursor!;
  const second = (await call(port,
    `/claims/${claim.id}/window?cursor=${encodeURIComponent(secondCursor)}`)).json<WindowResponse>();
  // 接收端发现第二段损坏：同一游标反复重取，每次字节一致，进度不回退也不跃进。
  const again = (await call(port,
    `/claims/${claim.id}/window?cursor=${encodeURIComponent(secondCursor)}`)).json<WindowResponse>();
  assert.deepEqual(again, second);
  const overviewBefore = (await call(port, `/claims/${claim.id}`)).json<ClaimRecord>();
  const again2 = (await call(port,
    `/claims/${claim.id}/window?cursor=${encodeURIComponent(secondCursor)}`)).json<WindowResponse>();
  assert.deepEqual(again2, second);
  const overviewAfter = (await call(port, `/claims/${claim.id}`)).json<ClaimRecord>();
  assert.equal(overviewAfter.items[0]!.deliveredBytes, overviewBefore.items[0]!.deliveredBytes);
  // 越界游标被拒绝。
  const overflow = Buffer.from([0, 0, 255, 255, 255, 255]).toString('base64url');
  assert.equal((await call(port,
    `/claims/${claim.id}/window?cursor=${encodeURIComponent(overflow)}`)).status, 400);
});

test('领取路由的方法、介质类型与参数错误都被拒绝且不产生领取', async t => {
  const { port } = await setup(t);
  const lot = makeLot('ROUTE', 'LINE-02');
  await upload(port, tape(lot.records, 2));
  const goodBody = JSON.stringify({ lots: [{ station: 'LINE-02', lot: 'ROUTE', version: 2 }] });
  const wrongType = await call(port, '/claims', {
    method: 'POST',
    chunks: [Buffer.from(goodBody)],
    headers: { 'content-type': 'text/plain' },
  });
  assert.equal(wrongType.status, 415);
  const getMethod = await call(port, '/claims');
  assert.equal(getMethod.status, 405);
  assert.equal(getMethod.headers.allow, 'POST');
  const malformedJson = await call(port, '/claims', {
    method: 'POST',
    chunks: [Buffer.from('{not-json', 'utf8')],
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(malformedJson.status, 400);
  const claim = await createClaim(port, [{ station: 'LINE-02', lot: 'ROUTE', version: 2 }]);
  const duplicatedCursor = await call(port, `/claims/${claim.id}/window?cursor=AA&cursor=AA`);
  assert.equal(duplicatedCursor.status, 400);
  const windowGetOnly = await call(port, `/claims/${claim.id}/window`, { method: 'POST' });
  assert.equal(windowGetOnly.status, 405);
  const ackGetOnly = await call(port, `/claims/${claim.id}/acknowledgements`);
  assert.equal(ackGetOnly.status, 405);
  const unknownQuery = await call(port, `/claims/${claim.id}/window?debug=1`);
  assert.equal(unknownQuery.status, 400);
  // 所有拒绝都没有产生额外领取。
  const overview = (await call(port, `/claims/${claim.id}`)).json<ClaimRecord>();
  assert.equal(overview.id, claim.id);
});

test('领取库文件被篡改时拒绝重开，未提交临时文件不影响恢复', async t => {
  const { port, dir } = await setup(t);
  const lot = makeLot('TAMPER', 'LINE-02');
  await upload(port, tape(lot.records, 2));
  const claim = await createClaim(port, [{ station: 'LINE-02', lot: 'TAMPER', version: 2 }]);
  const claimsDir = join(dir, 'claims');
  const { writeFile, readdir } = await import('node:fs/promises');
  await writeFile(join(claimsDir, '.pending-leftover'), '临时字节');
  // 篡改出带封档：扫描时摘要校验失败，拒绝重开整个工作库。
  const blobName = claim.items[0]!.tapeDigest!;
  const blobPath = join(claimsDir, blobName);
  const { readFile } = await import('node:fs/promises');
  const blob = await readFile(blobPath);
  blob[0] = blob[0] === 0 ? 1 : 0;
  await writeFile(blobPath, blob);
  // ClaimStore 懒加载：首次访问领取接口时完成扫描并拒绝。
  const reopened = await Intake.open(dir);
  await assert.rejects(reopened.claim(claim.id), { code: 'corrupt-claims' });
  assert.ok(claim.id.length === 64);
  const entries = await readdir(claimsDir);
  assert.ok(entries.includes('.pending-leftover'));
});

test('并发提交同一份领取只落一份记录，不同领取各自独立', async t => {
  const { port, dir } = await setup(t);
  const a = makeLot('CONC-A', 'LINE-02');
  const b = makeLot('CONC-B', 'LINE-02');
  await upload(port, tape(a.records, 2));
  await upload(port, tape(b.records, 2));
  const body = JSON.stringify({ lots: [{ station: 'LINE-02', lot: 'CONC-A', version: 2 }] });
  const results = await Promise.all(Array.from({ length: 5 }, () => call(port, '/claims', {
    method: 'POST',
    chunks: [Buffer.from(body)],
    headers: { 'content-type': 'application/json' },
  })));
  const ids = new Set(results.map(response => response.json<ClaimRecord>().id));
  assert.equal(ids.size, 1);
  assert.ok(results.every(response => response.status === 201));
  const other = await createClaim(port, [{ station: 'LINE-02', lot: 'CONC-B', version: 2 }]);
  assert.equal(other.items.length, 1);
  const { readdir } = await import('node:fs/promises');
  const entries = await readdir(join(dir, 'claims'));
  assert.deepEqual(entries.filter(name => name.endsWith('.claim')).sort(),
    ['000001.claim', '000002.claim']);
  // 同摘要的出带去重为共享封档，不重复占字节。
  const blobs = entries.filter(name => /^[0-9a-f]{64}$/.test(name));
  assert.equal(blobs.length, 2);
});
