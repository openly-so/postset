import { AwsClient } from 'aws4fetch';
import type { Config } from '../config/index.ts';

export interface StoredObject {
  stream: ReadableStream<Uint8Array>;
  size: number;
}

export interface Storage {
  put(key: string, data: Uint8Array<ArrayBuffer>, mime: string): Promise<void>;
  get(key: string): Promise<StoredObject | null>;
  delete(key: string): Promise<void>;
}

export function assertObjectKey(key: string) {
  if (!/^media\/[a-f0-9-]{36}\/[a-f0-9-]{36}\/[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(key)) {
    throw new Error('Invalid storage key');
  }
}

export function s3Storage(settings: NonNullable<Config['storage']>): Storage {
  const client = new AwsClient({
    service: 's3', region: settings.STORAGE_S3_REGION,
    accessKeyId: settings.STORAGE_S3_ACCESS_KEY_ID, secretAccessKey: settings.STORAGE_S3_SECRET_ACCESS_KEY,
  });
  const url = (key: string) => {
    assertObjectKey(key);
    const endpoint = new URL(settings.STORAGE_S3_ENDPOINT);
    const path = endpoint.pathname.replace(/\/$/, '');
    if (settings.STORAGE_S3_FORCE_PATH_STYLE) {
      endpoint.pathname = `${path}/${encodeURIComponent(settings.STORAGE_S3_BUCKET)}/${key}`;
    } else {
      endpoint.hostname = `${settings.STORAGE_S3_BUCKET}.${endpoint.hostname}`;
      endpoint.pathname = `${path}/${key}`;
    }
    return endpoint;
  };
  return {
    async put(key, data, mime) {
      const result = await client.fetch(url(key), {
        method: 'PUT', headers: { 'Content-Type': mime }, body: data,
      });
      if (!result.ok) throw new Error(`Storage PUT failed (${result.status})`);
    },
    async get(key) {
      const result = await client.fetch(url(key));
      if (result.status === 404) return null;
      if (!result.ok || !result.body) throw new Error(`Storage GET failed (${result.status})`);
      const length = result.headers.get('Content-Length');
      if (length === null || !/^\d+$/.test(length)) throw new Error('Storage returned an invalid object length');
      return { stream: result.body, size: Number(length) };
    },
    async delete(key) {
      const result = await client.fetch(url(key), { method: 'DELETE' });
      if (!result.ok && result.status !== 404) throw new Error(`Storage DELETE failed (${result.status})`);
    },
  };
}
