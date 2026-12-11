import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { LotView } from '../grading/lots.js';
import type { UploadResult } from '../receiving/intake.js';
import { call, upload } from './http-client.js';
import { makeLot, tape } from './fixtures.js';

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
