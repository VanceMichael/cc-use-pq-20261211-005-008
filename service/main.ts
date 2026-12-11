import { once } from 'node:events';
import { resolve } from 'node:path';
import { Intake } from '../receiving/intake.js';
import { createTapeServer } from './http.js';

function portFrom(value: string | undefined): number {
  const input = value ?? '8080';
  if (!/^(0|[1-9][0-9]{0,4})$/.test(input) || Number(input) > 65535) {
    throw new Error('PORT 必须为 0 到 65535 之间的整数');
  }
  return Number(input);
}

async function main(): Promise<void> {
  const directory = resolve(process.env.ORCHARD_DATA_DIR ?? 'orchard-data');
  const port = portFrom(process.env.PORT);
  const intake = await Intake.open(directory);
  const server = createTapeServer(intake);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('无法读取监听端口');
  }
  process.stdout.write(`分选带核验服务 http://127.0.0.1:${address.port}\n`);
  function close(): void {
    server.close(error => {
      if (error) {
        console.error(error.message);
        process.exitCode = 1;
      }
    });
  }
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
