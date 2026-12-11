import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClaimRecord } from './protocol.js';

const MAGIC = Buffer.from('OCW1', 'ascii');
const DIGEST_BYTES = 32;
const LENGTH_OFFSET = MAGIC.length + DIGEST_BYTES;
const HEADER_BYTES = LENGTH_OFFSET + 4;
const CLAIM_MATCH = /^([0-9]{6})\.claim$/;
const BLOB_MATCH = /^[0-9a-f]{64}$/;
const STAGED_PREFIX = '.pending-';
export const MAX_CLAIMS = 64;
export const MAX_CLAIM_STORE_BYTES = 8 * 1024 * 1024;

export class ClaimStoreError extends Error {
  constructor(readonly code: 'corrupt-claims' | 'capacity' | 'storage-failure', message: string) {
    super(message);
  }
}

function entryName(ordinal: number): string {
  return `${String(ordinal).padStart(6, '0')}.claim`;
}

function pack(record: ClaimRecord): Buffer {
  const payload = Buffer.from(JSON.stringify(record), 'utf8');
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header);
  Buffer.from(record.id, 'hex').copy(header, MAGIC.length);
  header.writeUInt32BE(payload.length, LENGTH_OFFSET);
  const digest = createHash('sha256').update(payload).digest();
  return Buffer.concat([header, payload, digest]);
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

type StoredClaim = { ordinal: number; fileBytes: number; record: ClaimRecord };

export class ClaimStore {
  readonly #claims = new Map<string, StoredClaim>();
  #blobBytes = new Map<string, number>();
  #totalBytes = 0;

  private constructor(readonly directory: string) {}

  static async open(directory: string): Promise<ClaimStore> {
    await mkdir(directory, { mode: 0o700, recursive: true });
    const store = new ClaimStore(directory);
    await store.#scan();
    return store;
  }

  async #scan(): Promise<void> {
    const ordinals: number[] = [];
    const entries = await readdir(this.directory, { withFileTypes: true });
    for (const entry of entries) {
      const claimMatch = CLAIM_MATCH.exec(entry.name);
      if (claimMatch) {
        if (!entry.isFile()) {
          throw new ClaimStoreError('corrupt-claims', '领取文件必须对应普通文件');
        }
        ordinals.push(Number(claimMatch[1]));
        continue;
      }
      if (BLOB_MATCH.test(entry.name)) {
        if (!entry.isFile()) {
          throw new ClaimStoreError('corrupt-claims', '出带封档必须对应普通文件');
        }
        continue;
      }
      if (entry.name.startsWith(STAGED_PREFIX) || entry.name.endsWith('.claim')) {
        if (entry.name.endsWith('.claim')) {
          throw new ClaimStoreError('corrupt-claims', '领取文件名不符合约定');
        }
        continue;
      }
      throw new ClaimStoreError('corrupt-claims', `未知的领取库文件：${entry.name}`);
    }
    ordinals.sort((a, b) => a - b);
    if (ordinals.length > MAX_CLAIMS || ordinals.some((ordinal, index) => ordinal !== index + 1)) {
      throw new ClaimStoreError('corrupt-claims', '领取顺序不连续或超出容量');
    }
    for (const ordinal of ordinals) {
      const stored = await this.#readClaim(ordinal);
      if (this.#claims.has(stored.record.id)) {
        throw new ClaimStoreError('corrupt-claims', '领取编号重复');
      }
      this.#claims.set(stored.record.id, stored);
      this.#totalBytes += stored.fileBytes;
    }
    for (const entry of entries) {
      if (!BLOB_MATCH.test(entry.name)) {
        continue;
      }
      const blob = await this.#readBlob(entry.name);
      this.#blobBytes.set(entry.name, blob.length);
      this.#totalBytes += blob.length;
    }
    for (const stored of this.#claims.values()) {
      for (const item of stored.record.items) {
        if (item.tapeDigest !== null && !this.#blobBytes.has(item.tapeDigest)) {
          throw new ClaimStoreError('corrupt-claims', '领取引用的出带封档缺失');
        }
      }
    }
    if (this.#totalBytes > MAX_CLAIM_STORE_BYTES) {
      throw new ClaimStoreError('corrupt-claims', '领取库超出容量');
    }
  }

  async #readClaim(ordinal: number): Promise<StoredClaim> {
    const path = join(this.directory, entryName(ordinal));
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const { size } = await handle.stat();
      if (size <= HEADER_BYTES + DIGEST_BYTES) {
        throw new ClaimStoreError('corrupt-claims', `领取 ${ordinal} 文件大小无效`);
      }
      const bytes = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
        if (bytesRead === 0) {
          break;
        }
        offset += bytesRead;
      }
      if (offset !== size || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) {
        throw new ClaimStoreError('corrupt-claims', `领取 ${ordinal} 格式无效`);
      }
      const id = bytes.toString('hex', MAGIC.length, LENGTH_OFFSET);
      const length = bytes.readUInt32BE(LENGTH_OFFSET);
      if (HEADER_BYTES + length + DIGEST_BYTES !== size) {
        throw new ClaimStoreError('corrupt-claims', `领取 ${ordinal} 长度无效`);
      }
      const payload = bytes.subarray(HEADER_BYTES, HEADER_BYTES + length);
      const storedDigest = bytes.subarray(HEADER_BYTES + length);
      if (createHash('sha256').update(payload).digest().equals(storedDigest) === false) {
        throw new ClaimStoreError('corrupt-claims', `领取 ${ordinal} 摘要不一致`);
      }
      let record: ClaimRecord;
      try {
        record = JSON.parse(payload.toString('utf8')) as ClaimRecord;
      } catch {
        throw new ClaimStoreError('corrupt-claims', `领取 ${ordinal} 不是有效 JSON`);
      }
      if (record.id !== id || !Array.isArray(record.items) ||
          record.items.some(item => typeof item.seq !== 'number')) {
        throw new ClaimStoreError('corrupt-claims', `领取 ${ordinal} 内容无效`);
      }
      return { ordinal, fileBytes: size, record: structuredClone(record) };
    } finally {
      await handle.close();
    }
  }

  async #readBlob(tapeDigest: string): Promise<Buffer> {
    const handle = await open(join(this.directory, tapeDigest), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const { size } = await handle.stat();
      const bytes = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
        if (bytesRead === 0) {
          break;
        }
        offset += bytesRead;
      }
      if (offset !== size || createHash('sha256').update(bytes).digest('hex') !== tapeDigest) {
        throw new ClaimStoreError('corrupt-claims', '出带封档摘要不一致');
      }
      return bytes;
    } finally {
      await handle.close();
    }
  }

  async #stage(bytes: Buffer, finalName: string, replace: boolean): Promise<void> {
    const staged = join(this.directory, `${STAGED_PREFIX}${randomUUID()}`);
    const finalPath = join(this.directory, finalName);
    const handle = await open(staged, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (replace) {
        await rename(staged, finalPath);
      } else {
        try {
          await link(staged, finalPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            await unlink(staged);
            return;
          }
          throw error;
        }
      }
      await syncDirectory(this.directory);
    } finally {
      await unlink(staged).catch(() => undefined);
    }
  }

  get(id: string): ClaimRecord | undefined {
    const stored = this.#claims.get(id);
    return stored ? structuredClone(stored.record) : undefined;
  }

  async readBlob(tapeDigest: string): Promise<Buffer> {
    if (!this.#blobBytes.has(tapeDigest)) {
      throw new ClaimStoreError('corrupt-claims', '出带封档不存在');
    }
    return this.#readBlob(tapeDigest);
  }

  async save(record: ClaimRecord, blobs: ReadonlyMap<string, Buffer>): Promise<void> {
    const existing = this.#claims.get(record.id);
    let ordinal: number;
    let replacedBytes = 0;
    if (existing) {
      ordinal = existing.ordinal;
      replacedBytes = existing.fileBytes;
    } else {
      ordinal = this.#claims.size + 1;
      if (ordinal > MAX_CLAIMS) {
        throw new ClaimStoreError('capacity', '领取数超出库容量');
      }
    }
    const container = pack(record);
    let addedBlobBytes = 0;
    for (const [digest, blob] of blobs) {
      if (!this.#blobBytes.has(digest)) {
        if (createHash('sha256').update(blob).digest('hex') !== digest) {
          throw new ClaimStoreError('storage-failure', '出带封档与摘要不符');
        }
        addedBlobBytes += blob.length;
      }
    }
    const projected = this.#totalBytes - replacedBytes + container.length + addedBlobBytes;
    if (projected > MAX_CLAIM_STORE_BYTES) {
      throw new ClaimStoreError('capacity', '领取库超出字节容量');
    }
    for (const [digest, blob] of blobs) {
      if (!this.#blobBytes.has(digest)) {
        await this.#stage(blob, digest, false);
        this.#blobBytes.set(digest, blob.length);
        this.#totalBytes += blob.length;
      }
    }
    await this.#stage(container, entryName(ordinal), existing !== undefined);
    const stored = { ordinal, fileBytes: container.length, record: structuredClone(record) };
    this.#claims.set(record.id, stored);
    this.#totalBytes += container.length - replacedBytes;
  }
}
