import { MAX_UPLOAD_BYTES } from '../depot/receipts.js';
import { isVersion } from '../wire/record.js';
import { packManifest, readManifest, MAX_MANIFEST_BYTES } from './manifest.js';
import { readBounded, writeNew } from './files.js';
import { verifyTape } from './verify.js';

async function main(args: string[]): Promise<void> {
  const [command, input, output, rawVersion] = args;
  if (command === 'pack' && input && output && rawVersion && args.length === 4) {
    const version = Number(rawVersion);
    if (!isVersion(version) || rawVersion !== String(version)) {
      throw new Error('协议版本应为 1 或 2');
    }
    const manifest = readManifest(await readBounded(input, MAX_MANIFEST_BYTES));
    const result = packManifest(manifest, version);
    await writeNew(output, result.tape);
    console.log(JSON.stringify({
      bytes: result.tape.length,
      count: result.seal.count,
      sealDigest: result.seal.digest,
      version,
    }));
    return;
  }
  if (command === 'verify' && input && args.length === 2) {
    console.log(JSON.stringify(verifyTape(await readBounded(input, MAX_UPLOAD_BYTES))));
    return;
  }
  throw new Error('用法：station pack 清单.json 输出文件.tape 1|2，或 station verify 已封签文件.tape');
}

main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
