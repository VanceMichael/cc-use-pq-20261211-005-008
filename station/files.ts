import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export async function readBounded(path: string, maximum: number): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maximum) {
      throw new Error('输入须为大小在限额内的普通文件');
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    if (offset !== stat.size) {
      throw new Error('读取期间输入文件大小发生变化');
    }
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export async function writeNew(path: string, bytes: Buffer): Promise<void> {
  const directory = dirname(path);
  const staged = join(directory, `.orchard-${randomUUID()}`);
  const handle = await open(staged, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(staged, path);
    const folder = await open(directory, constants.O_DIRECTORY | constants.O_RDONLY);
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
  } finally {
    await unlink(staged);
  }
}
