import { createReadStream } from 'node:fs';
import { mkdir, stat, unlink, writeFile, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { assertObjectKey, type Storage } from './index.ts';

export function localStorage(path: string): Storage {
  const root = resolve(path);
  const objectPath = (key: string) => {
    assertObjectKey(key);
    return resolve(root, key);
  };
  const missing = (error: unknown) => error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
  return {
    async put(key, bytes) {
      const file = objectPath(key);
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      try {
        await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
        await rename(temporary, file);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
    },
    async get(key) {
      const file = objectPath(key);
      try {
        const info = await stat(file);
        return { stream: Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>, size: info.size };
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async delete(key) {
      try { await unlink(objectPath(key)); }
      catch (error) { if (!missing(error)) throw error; }
    },
  };
}
