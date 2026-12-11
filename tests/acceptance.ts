import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { ClaimRecord, WindowResponse } from '../claiming/protocol.js';
import { WINDOW_LIMIT_BYTES } from '../claiming/protocol.js';
import type { LotView } from '../grading/lots.js';
import type { UploadResult } from '../receiving/intake.js';
import { call, upload } from './http-client.js';
import { makeBigLot, makeLot, tape } from './fixtures.js';

const run = promisify(execFile);

async function start(directory: string) {
  const child = spawn(process.execPath, ['dist/service/main.js'], {
    env: { ...process.env, PORT: '0', ORCHARD_DATA_DIR: directory },
  });
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill('SIGKILL'), 6000);
  child.stderr.pipe(process.stderr);
  try {
    const result = await lines[Symbol.asyncIterator]().next();
    const match = result.done ? null : /127\.0\.0\.1:([0-9]+)$/.exec(result.value);
    if (!match) {
      throw new Error('分选带服务未能监听');
    }
    return { child, port: Number(match[1]) };
  } catch (error) {
    await stop(child);
    throw error;
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

async function stop(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = once(child, 'exit');
  const timer = setTimeout(() => child.kill('SIGKILL'), 6000);
  child.kill('SIGTERM');
  try {
    const [code, signal] = await exited;
    assert.equal(code, 0, `服务退出信号 ${signal ?? '无'}`);
  } finally {
    clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'orchard-demo-'));
  let child: ChildProcessWithoutNullStreams | undefined;
  try {
    const depot = join(directory, 'receipts');
    const first = await start(depot);
    child = first.child;
    const lot = makeLot();
    const base = '/lots/LINE-02/CITRUS-06';
    const manifest = join(directory, 'manifest.json');
    const exportPath = join(directory, 'packed.tape');
    const downloaded = join(directory, 'downloaded.tape');
    await writeFile(manifest, JSON.stringify({ station: lot.open.station, lot: lot.open.lot,
      plan: lot.open.plan, samples: lot.samples.map(({ massMg, sugarMilli, color }) => ({ massMg, sugarMilli, color })) }));
    await run(process.execPath, ['dist/station/main.js', 'pack', manifest, exportPath, '1'], { timeout: 5000 });
    const complete = await readFile(exportPath);
    const incomplete = Buffer.concat([tape([lot.open, lot.samples[0], lot.seal], 1), Buffer.from([5, 0])]);
    const received = await upload(first.port, incomplete);
    assert.equal(received.status, 201);
    const receipt = received.json<UploadResult>().receipt;
    assert.equal(receipt.counts.invalid, 1);
    const before = (await call(first.port, base)).json<LotView>();
    assert.equal(before.status, 'incomplete');
    assert.deepEqual(before.missing, [{ first: 2, last: 3 }]);
    assert.equal((await call(first.port, `${base}/tape?version=1`)).status, 409);
    console.log(JSON.stringify({ 阶段: '隔离坏帧及等待补传', receipt: receipt.id, counts: receipt.counts,
      status: before.status, missing: before.missing }));

    const supplement = await upload(first.port, tape([lot.samples[2], lot.samples[1]], 2));
    assert.equal(supplement.status, 201);
    const shipped = await call(first.port, `${base}/tape?version=1`);
    assert.equal(shipped.status, 200);
    assert.deepEqual(shipped.body, complete);
    await writeFile(downloaded, shipped.body);
    const verified = await run(process.execPath, ['dist/station/main.js', 'verify', downloaded], { timeout: 5000 });
    const result = JSON.parse(verified.stdout) as { lot: LotView };
    assert.equal(result.lot.digest, lot.seal.digest);
    assert.deepEqual(result.lot.grades, { 'fresh-premium': 1, 'fresh-standard': 1, processing: 0, reject: 1 });
    console.log(JSON.stringify({ 阶段: '补传后按旧版放行', verified: result.lot }));

    await stop(first.child);
    child = undefined;
    const reopened = await start(depot);
    child = reopened.child;
    const retry = await upload(reopened.port, incomplete);
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.json<UploadResult>(), { replay: true, receipt });
    const raw = await call(reopened.port,
      `/receipts/${receipt.id}/evidence?start=${incomplete.length - 2}&end=${incomplete.length}`);
    assert.deepEqual(raw.body, Buffer.from([5, 0]));
    const after = await call(reopened.port, `${base}/tape?version=1`);
    assert.deepEqual(after.body, complete);
    const precise = makeLot('PRECISION', lot.open.station, true);
    assert.equal((await upload(reopened.port, tape(precise.records))).status, 201);
    const incompatible = await call(reopened.port, '/lots/LINE-02/PRECISION/tape?version=1');
    const compatible = await call(reopened.port, '/lots/LINE-02/PRECISION/tape?version=2');
    assert.equal(incompatible.status, 422);
    assert.equal(compatible.status, 200);
    console.log(JSON.stringify({ 阶段: '重启后补传幂等和旧版精度保护', retry: retry.status,
      legacy: incompatible.status, current: compatible.status, evidence: raw.body.toString('hex') }));

    // 一轮多个满批的领取会话：含一次半截读取，且下一批在停机期间出现同槽冲突。
    const firstBig = makeBigLot('CLAIM-A', 'LINE-02', 1800);
    const secondBig = makeBigLot('CLAIM-B', 'LINE-02', 1800);
    for (const item of [firstBig, secondBig]) {
      assert.equal((await upload(reopened.port, tape(item.records, 2))).status, 201);
    }
    const claimResponse = await call(reopened.port, '/claims', {
      method: 'POST',
      chunks: [Buffer.from(JSON.stringify({ lots: [
        { station: 'LINE-02', lot: 'CLAIM-A', version: 2 },
        { station: 'LINE-02', lot: 'CLAIM-B', version: 2 },
      ] }), 'utf8')],
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(claimResponse.status, 201);
    const claim = claimResponse.json<ClaimRecord>();
    assert.deepEqual(claim.items.map(item => item.status), ['ready', 'ready']);
    // 同样的清单换次序重发，必须复用同一领取，不产生第二份名额。
    const claimAgain = await call(reopened.port, '/claims', {
      method: 'POST',
      chunks: [Buffer.from(JSON.stringify({ lots: [
        { station: 'LINE-02', lot: 'CLAIM-B', version: 2 },
        { station: 'LINE-02', lot: 'CLAIM-A', version: 2 },
      ] }), 'utf8')],
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(claimAgain.json<ClaimRecord>().id, claim.id);

    // 第一段只读到一半就停机：复工时凭保存的游标原样重取，逐字节一致。
    const opening = (await call(reopened.port, `/claims/${claim.id}/window`)).json<WindowResponse>();
    assert.ok(Buffer.byteLength(JSON.stringify(opening), 'utf8') <= WINDOW_LIMIT_BYTES);
    assert.equal(opening.done, false);
    const replayWindow = (await call(reopened.port,
      `/claims/${claim.id}/window?cursor=${encodeURIComponent(opening.nextCursor!)}`)).json<WindowResponse>();
    const resumedWindow = (await call(reopened.port,
      `/claims/${claim.id}/window?cursor=${encodeURIComponent(opening.nextCursor!)}`)).json<WindowResponse>();
    assert.deepEqual(resumedWindow, replayWindow);

    // 停机期间 CLAIM-B 同槽收到矛盾证据，失去出带资格。
    const conflict = await upload(reopened.port,
      tape([{ ...secondBig.samples[0]!, massMg: 91_000 }], 2));
    assert.equal(conflict.json<UploadResult>().receipt.counts.conflict, 1);

    // 从头按窗口拉取：CLAIM-A 完整可拼，CLAIM-B 返回作废范围且不要求重传 CLAIM-A。
    const chunks: Buffer[] = [];
    let cursor: string | null = null;
    let windowCount = 0;
    let sawVoid = false;
    for (;;) {
      const target = cursor === null
        ? `/claims/${claim.id}/window`
        : `/claims/${claim.id}/window?cursor=${encodeURIComponent(cursor)}`;
      const response = await call(reopened.port, target);
      assert.ok(response.body.length <= WINDOW_LIMIT_BYTES, '每个领取响应都不得超过 32 KiB 窗口');
      const window = response.json<WindowResponse>();
      windowCount++;
      for (const part of window.parts) {
        if (part.kind === 'tape') {
          assert.equal(part.lot, 'CLAIM-A');
          chunks.push(Buffer.from(part.data, 'base64'));
        } else {
          assert.equal(part.lot, 'CLAIM-B');
          assert.equal(part.reason, 'lot-not-verified');
          assert.equal(part.voidedRange, null);
          sawVoid = true;
        }
      }
      if (window.done) {
        break;
      }
      cursor = window.nextCursor;
    }
    assert.ok(windowCount > 2, '满批必须跨多个窗口');
    assert.equal(sawVoid, true);
    assert.deepEqual(Buffer.concat(chunks), tape(firstBig.records, 2));

    // CLAIM-A 按当时封签确认，重试确认拿到同一回执，不重复占名额。
    const ack = await call(reopened.port, `/claims/${claim.id}/acknowledgements`, {
      method: 'POST',
      chunks: [Buffer.from(JSON.stringify({
        station: 'LINE-02', lot: 'CLAIM-A', tapeDigest: claim.items[0]!.tapeDigest,
      }), 'utf8')],
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(ack.status, 201);
    const ackRetry = await call(reopened.port, `/claims/${claim.id}/acknowledgements`, {
      method: 'POST',
      chunks: [Buffer.from(JSON.stringify({
        station: 'LINE-02', lot: 'CLAIM-A', tapeDigest: claim.items[0]!.tapeDigest,
      }), 'utf8')],
      headers: { 'content-type': 'application/json' },
    });
    assert.deepEqual(ackRetry.body, ack.body);
    // 失效批的确认被拒绝。
    const denied = await call(reopened.port, `/claims/${claim.id}/acknowledgements`, {
      method: 'POST',
      chunks: [Buffer.from(JSON.stringify({
        station: 'LINE-02', lot: 'CLAIM-B', tapeDigest: claim.items[1]!.tapeDigest,
      }), 'utf8')],
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(denied.status, 409);
    assert.equal(denied.json<{ error: string }>().error, 'claim-item-ineligible');

    // 再次重启：已办结回执、窗口与作废结论仍然成立。
    await stop(reopened.child);
    child = undefined;
    const third = await start(depot);
    child = third.child;
    const persisted = (await call(third.port, `/claims/${claim.id}`)).json<ClaimRecord>();
    assert.equal(persisted.items[0]!.status, 'confirmed');
    assert.equal(persisted.items[1]!.status, 'ineligible');
    const persistedAck = await call(third.port, `/claims/${claim.id}/acknowledgements`, {
      method: 'POST',
      chunks: [Buffer.from(JSON.stringify({
        station: 'LINE-02', lot: 'CLAIM-A', tapeDigest: claim.items[0]!.tapeDigest,
      }), 'utf8')],
      headers: { 'content-type': 'application/json' },
    });
    assert.deepEqual(persistedAck.body, ack.body);
    console.log(JSON.stringify({
      阶段: '整组领取窗口、半截复工、冲突作废与确认幂等',
      窗口数: windowCount,
      窗口上限: WINDOW_LIMIT_BYTES,
      作废: { lot: 'CLAIM-B', voidedRange: null },
      确认: persisted.items[0]!.ackId,
    }));
  } finally {
    try {
      if (child) {
        await stop(child);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

await main();
