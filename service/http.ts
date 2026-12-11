import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { ClaimStoreError } from '../claiming/store.js';
import {
  MAX_CLAIM_REQUEST_BYTES,
  parseAckRequest,
  parseClaimRequest,
} from '../claiming/protocol.js';
import { DepotError, MAX_RECEIPTS, MAX_UPLOAD_BYTES } from '../depot/receipts.js';
import { Intake, IntakeError, MAX_OUTCOMES } from '../receiving/intake.js';
import {
  isIdentifier,
  isVersion,
  MAX_SAMPLES,
  RecordError,
  type LotIdentity,
} from '../wire/record.js';

const MAX_REQUESTS = 8;
const MAX_TARGET_BYTES = 512;
const DEFAULT_PAGE = 20;
const MAX_PAGE = 50;
const BINARY = 'application/octet-stream';

function integer(value: string | null, name: string, min: number, max: number): number {
  if (value === null || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new IntakeError('invalid-parameter', 400, { name });
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new IntakeError('invalid-parameter', 400, { name });
  }
  return parsed;
}

function queries(url: URL, names: readonly string[]): URLSearchParams {
  const lookup = url.searchParams;
  for (const [name] of lookup) {
    if (!names.includes(name) || lookup.getAll(name).length > 1) {
      throw new IntakeError('invalid-parameter', 400, { name });
    }
  }
  return lookup;
}

function identity(station: string | undefined, lot: string | undefined): LotIdentity {
  if (!station || !lot || !isIdentifier(station) || !isIdentifier(lot)) {
    throw new IntakeError('invalid-identity', 400);
  }
  return { station, lot };
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  response.end(body);
}

function binary(response: ServerResponse, bytes: Buffer, headers: Record<string, string> = {}): void {
  response.writeHead(200, {
    'content-type': BINARY,
    'content-length': bytes.length,
    'cache-control': 'no-store',
    ...headers,
  });
  response.end(bytes);
}

function allowed(request: IncomingMessage, response: ServerResponse, method: 'GET' | 'POST'): void {
  if (request.method !== method) {
    response.setHeader('allow', method);
    throw new IntakeError('method-not-allowed', 405);
  }
}

async function readTape(request: IncomingMessage): Promise<Buffer> {
  if (request.headers['content-type']?.trim().toLowerCase() !== BINARY ||
      request.headers['content-encoding'] !== undefined) {
    throw new IntakeError('unsupported-media-type', 415);
  }
  const length = request.headers['content-length'];
  if (length !== undefined && Number(length) > MAX_UPLOAD_BYTES) {
    throw new IntakeError('byte-budget', 413, { maximum: MAX_UPLOAD_BYTES });
  }
  const declared = length === undefined ? undefined : Number(length);
  // 限制保留的字节和分块对象数量，不依赖发送者的切块方式。
  let body = Buffer.alloc(Math.min(declared ?? 8 * 1024, MAX_UPLOAD_BYTES));
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    const end = size + chunk.length;
    if (end > MAX_UPLOAD_BYTES) {
      throw new IntakeError('byte-budget', 413, { maximum: MAX_UPLOAD_BYTES });
    }
    if (end > body.length) {
      const expanded = Buffer.alloc(Math.min(MAX_UPLOAD_BYTES, Math.max(end, body.length * 2)));
      body.copy(expanded, 0, 0, size);
      body = expanded;
    }
    chunk.copy(body, size);
    size = end;
  }
  if (!request.complete || (declared !== undefined && size !== declared)) {
    throw new IntakeError('incomplete-request', 400);
  }
  return body.subarray(0, size);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const type = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (type !== 'application/json' || request.headers['content-encoding'] !== undefined) {
    throw new IntakeError('unsupported-media-type', 415);
  }
  const length = request.headers['content-length'];
  if (length !== undefined && Number(length) > MAX_CLAIM_REQUEST_BYTES) {
    throw new IntakeError('byte-budget', 413, { maximum: MAX_CLAIM_REQUEST_BYTES });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_CLAIM_REQUEST_BYTES) {
      throw new IntakeError('byte-budget', 413, { maximum: MAX_CLAIM_REQUEST_BYTES });
    }
    chunks.push(chunk);
  }
  if (!request.complete) {
    throw new IntakeError('incomplete-request', 400);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new IntakeError('invalid-json', 400);
  }
}

async function route(intake: Intake, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const target = request.url ?? '';
  if (!target.startsWith('/') || target.startsWith('//') || target.includes('#') ||
      target.includes('\\') || Buffer.byteLength(target) > MAX_TARGET_BYTES) {
    throw new IntakeError('invalid-target', 400);
  }
  const url = new URL(target, 'http://localhost');
  const parts = url.pathname.slice(1).split('/');
  const [resource, first, second, action, last] = parts;
  if (resource === 'receipts' && parts.length === 1) {
    allowed(request, response, 'POST');
    queries(url, []);
    const result = await intake.submit(await readTape(request));
    response.setHeader('location', `/receipts/${result.receipt.id}`);
    json(response, result.replay ? 200 : 201, result);
    return;
  }
  if (resource === 'receipts' && first && parts.length === 2) {
    allowed(request, response, 'GET');
    queries(url, []);
    json(response, 200, await intake.receipt(first));
    return;
  }
  if (resource === 'receipts' && first && second === 'evidence' && parts.length === 3) {
    allowed(request, response, 'GET');
    const query = queries(url, ['start', 'end']);
    const start = integer(query.get('start'), 'start', 0, MAX_UPLOAD_BYTES);
    const end = integer(query.get('end'), 'end', 0, MAX_UPLOAD_BYTES);
    binary(response, await intake.evidence(first, start, end));
    return;
  }
  if (resource === 'lots' && parts.length === 1) {
    allowed(request, response, 'GET');
    const query = queries(url, ['station', 'after', 'limit']);
    const station = query.get('station') ?? undefined;
    if (station !== undefined && !isIdentifier(station)) {
      throw new IntakeError('invalid-parameter', 400, { name: 'station' });
    }
    const after = query.get('after') ?? undefined;
    if (after !== undefined) {
      const cursor = after.split('/');
      if (cursor.length !== 2 || !cursor.every(isIdentifier) || (station && cursor[0] !== station)) {
        throw new IntakeError('invalid-parameter', 400, { name: 'after' });
      }
    }
    const limit = query.has('limit') ? integer(query.get('limit'), 'limit', 1, MAX_PAGE) : DEFAULT_PAGE;
    json(response, 200, await intake.list(station, after, limit));
    return;
  }
  if (resource === 'lots' && parts.length === 3) {
    allowed(request, response, 'GET');
    queries(url, []);
    json(response, 200, await intake.lot(identity(first, second)));
    return;
  }
  if (resource === 'lots' && action === 'slots' && last && parts.length === 5) {
    allowed(request, response, 'GET');
    const query = queries(url, ['offset', 'limit']);
    const seq = integer(last, 'seq', 0, MAX_SAMPLES + 1);
    const offset = query.has('offset') ? integer(query.get('offset'), 'offset', 0, MAX_OUTCOMES * MAX_RECEIPTS) : 0;
    const limit = query.has('limit') ? integer(query.get('limit'), 'limit', 1, MAX_PAGE) : DEFAULT_PAGE;
    json(response, 200, await intake.slot(identity(first, second), seq, offset, limit));
    return;
  }
  if (resource === 'lots' && action === 'tape' && parts.length === 4) {
    allowed(request, response, 'GET');
    const query = queries(url, ['version']);
    const version = integer(query.get('version'), 'version', 1, 2);
    if (!isVersion(version)) {
      throw new IntakeError('version', 400);
    }
    const result = await intake.outbound(identity(first, second), version);
    binary(response, result.tape, {
      etag: `"${result.tapeDigest}"`,
      'x-seal-digest': result.sealDigest,
      'x-tape-version': String(result.version),
    });
    return;
  }
  if (resource === 'claims' && parts.length === 1) {
    allowed(request, response, 'POST');
    queries(url, []);
    const record = await intake.createClaim(parseClaimRequest(await readJson(request)));
    json(response, 201, record);
    return;
  }
  if (resource === 'claims' && first && parts.length === 2) {
    allowed(request, response, 'GET');
    queries(url, []);
    json(response, 200, await intake.claim(first));
    return;
  }
  if (resource === 'claims' && first && second === 'window' && parts.length === 3) {
    allowed(request, response, 'GET');
    const query = queries(url, ['cursor']);
    const cursorValues = query.getAll('cursor');
    if (cursorValues.length > 1) {
      throw new IntakeError('invalid-parameter', 400, { name: 'cursor' });
    }
    json(response, 200, await intake.claimWindow(first, cursorValues[0] ?? null));
    return;
  }
  if (resource === 'claims' && first && second === 'acknowledgements' && parts.length === 3) {
    allowed(request, response, 'POST');
    queries(url, []);
    const body = parseAckRequest(await readJson(request));
    json(response, 201, await intake.acknowledge(first, body));
    return;
  }
  throw new IntakeError('route-not-found', 404);
}

type ReportError = (error: unknown) => void;

function fail(request: IncomingMessage, response: ServerResponse, error: unknown, report: ReportError): void {
  if (response.destroyed || response.writableEnded) {
    return;
  }
  if (response.headersSent) {
    response.destroy();
    return;
  }
  if (!request.complete || request.method === 'POST') {
    response.setHeader('connection', 'close');
  }
  if (error instanceof IntakeError) {
    json(response, error.status, { error: error.code, details: error.details });
    return;
  }
  if (error && typeof error === 'object' && 'status' in error &&
      typeof (error as { status?: unknown }).status === 'number') {
    const claimError = error as { status: number; code: string; details?: unknown };
    json(response, claimError.status, { error: claimError.code, details: claimError.details });
    return;
  }
  if (error instanceof RecordError) {
    json(response, 400, { error: error.code });
    return;
  }
  report(error);
  const code = error instanceof DepotError || error instanceof ClaimStoreError
    ? error.code
    : 'storage-failure';
  json(response, code === 'capacity' ? 507 : 503, { error: code });
}

export function createTapeServer(intake: Intake, report: ReportError = console.error): Server {
  let active = 0;
  const server = createServer({
    requestTimeout: 30_000,
    connectionsCheckingInterval: 1_000,
    keepAliveTimeout: 5_000,
    maxHeaderSize: 8 * 1024,
  }, (request, response) => {
    if (active >= MAX_REQUESTS) {
      fail(request, response, new IntakeError('request-budget', 503), report);
      return;
    }
    active++;
    let routeDone = false;
    let responseDone = false;
    const releaseResponse = () => {
      if (!responseDone) {
        responseDone = true;
        if (routeDone) {
          active--;
        }
      }
    };
    response.once('finish', releaseResponse);
    response.once('close', releaseResponse);
    void route(intake, request, response)
      .catch(error => fail(request, response, error, report))
      .finally(() => {
        routeDone = true;
        if (responseDone) {
          active--;
        }
      });
  });
  server.headersTimeout = 10_000;
  server.maxConnections = 64;
  server.maxRequestsPerSocket = 64;
  return server;
}
