import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const MAGIC = Buffer.from('OTR1', 'ascii');
const DIGEST_BYTES = 32;
const LENGTH_OFFSET = MAGIC.length + DIGEST_BYTES;
const HEADER_BYTES = LENGTH_OFFSET + 4;
const ENTRY_MATCH = /^([0-9]{6})\.tape$/;
export const MAX_RECEIPTS = 64;
export const MAX_UPLOAD_BYTES = 512 * 1024;
export const MAX_DEPOT_BYTES = 8 * 1024 * 1024;

export class DepotError extends Error {
  constructor(readonly code: 'corrupt-depot' | 'capacity' | 'storage-failure', message: string) {
    super(message);
  }
}

export type StoredReceipt = { ordinal: number; id: string; tape: Buffer };

export function receiptId(tape: Buffer): string {
  return createHash('sha256').update(tape).digest('hex');
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    return String(error.code);
  }
  return undefined;
}

function entryName(ordinal: number): string {
  return `${String(ordinal).padStart(6, '0')}.tape`;
}

function pack(tape: Buffer, id: string): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header);
  Buffer.from(id, 'hex').copy(header, MAGIC.length);
  header.writeUInt32BE(tape.length, LENGTH_OFFSET);
  return Buffer.concat([header, tape]);
}

export class ReceiptDepot {
  private constructor(readonly directory: string) {}

  static async open(directory: string): Promise<ReceiptDepot> {
    await mkdir(directory, { mode: 0o700, recursive: true });
    return new ReceiptDepot(directory);
  }

  async #syncDirectory(): Promise<void> {
    const handle = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async count(): Promise<number> {
    const ordinals = [];
    for (const entry of await readdir(this.directory, { withFileTypes: true })) {
      const match = ENTRY_MATCH.exec(entry.name);
      if (match) {
        if (!entry.isFile()) {
          throw new DepotError('corrupt-depot', '收件路径必须对应普通文件');
        }
        ordinals.push(Number(match[1]));
      } else if (entry.name.endsWith('.tape')) {
        throw new DepotError('corrupt-depot', '收件文件名不符合约定');
      }
    }
    ordinals.sort((a, b) => a - b);
    if (ordinals.length > MAX_RECEIPTS || ordinals.some((ordinal, index) => ordinal !== index + 1)) {
      throw new DepotError('corrupt-depot', '收件顺序不连续或超出仓容量');
    }
    return ordinals.length;
  }

  async read(ordinal: number): Promise<StoredReceipt> {
    const handle = await open(join(this.directory, entryName(ordinal)),
      constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const { size } = await handle.stat();
      if (size < HEADER_BYTES + 1 || size > HEADER_BYTES + MAX_UPLOAD_BYTES) {
        throw new DepotError('corrupt-depot', `收件 ${ordinal} 文件大小无效`);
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
      if (offset !== size || !bytes.subarray(0, MAGIC.length).equals(MAGIC) ||
          bytes.readUInt32BE(LENGTH_OFFSET) !== size - HEADER_BYTES) {
        throw new DepotError('corrupt-depot', `收件 ${ordinal} 格式无效`);
      }
      const tape = bytes.subarray(HEADER_BYTES);
      const id = bytes.toString('hex', MAGIC.length, LENGTH_OFFSET);
      if (receiptId(tape) !== id) {
        throw new DepotError('corrupt-depot', `收件 ${ordinal} 摘要不一致`);
      }
      return { ordinal, id, tape };
    } finally {
      await handle.close();
    }
  }

  async confirmVisible(): Promise<void> {
    await this.#syncDirectory();
  }

  async append(ordinal: number, tape: Buffer): Promise<StoredReceipt | null> {
    if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > MAX_RECEIPTS ||
        tape.length === 0 || tape.length > MAX_UPLOAD_BYTES) {
      throw new DepotError('capacity', '收件超出仓容量');
    }
    const id = receiptId(tape);
    const staged = join(this.directory, `.pending-${randomUUID()}`);
    const finalPath = join(this.directory, entryName(ordinal));
    const handle = await open(staged, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(pack(tape, id));
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await link(staged, finalPath);
      } catch (error) {
        if (errorCode(error) === 'EEXIST') {
          return null;
        }
        throw error;
      }
      // 只有同步过目录项的收件才能对外确认。
      await this.#syncDirectory();
      return { ordinal, id, tape };
    } finally {
      await unlink(staged);
    }
  }
}
