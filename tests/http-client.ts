import { once } from 'node:events';
import { request, type OutgoingHttpHeaders, type Server } from 'node:http';

export async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('没有回环地址');
  }
  return address.port;
}

export async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}

export function call(port: number, path: string, options: {
  method?: string;
  chunks?: Buffer[];
  headers?: OutgoingHttpHeaders;
} = {}) {
  const { method = 'GET', chunks = [], headers = {} } = options;
  return new Promise<{
    status: number;
    headers: import('node:http').IncomingHttpHeaders;
    body: Buffer;
    json: <T>() => T;
  }>((resolve, reject) => {
    const pending = request({ hostname: '127.0.0.1', port, path, method, headers,
      agent: false, timeout: 5000 }, response => {
      const data: Buffer[] = [];
      response.on('data', (chunk: Buffer) => data.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const body = Buffer.concat(data);
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body,
          json: <T>() => JSON.parse(body.toString('utf8')) as T,
        });
      });
    });
    pending.on('timeout', () => pending.destroy(new Error('回环请求超时')));
    pending.on('error', reject);
    for (const chunk of chunks) {
      pending.write(chunk);
    }
    pending.end();
  });
}

export function upload(port: number, ...chunks: Buffer[]) {
  return call(port, '/receipts', {
    method: 'POST',
    chunks,
    headers: { 'content-type': 'application/octet-stream' },
  });
}
