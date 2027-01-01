import { detectMediaType } from '../application/media.ts';
import { endpoint } from './provider.ts';

const maximumBytes = 300 * 1024;
const imageTypes = ['image/jpeg', 'image/png', 'image/webp'];

function pictureUrl(value: string) {
  const url = new URL(value);
  // URL parsing already turned every numeric IPv4 spelling into dotted decimals and put IPv6 in brackets.
  const host = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.port || url.username || url.password || host.startsWith('[') ||
    /^\d+(?:\.\d+){3}$/.test(host) || host === 'localhost' || host.endsWith('.localhost')) throw new Error('Unsupported picture address');
  return url.href;
}

/** Downloads a small profile picture without any credentials and returns it as a data URL. Throws when it can't be used. */
export async function downloadAvatar(address: string, send: typeof fetch = (input, init) => fetch(input, init)) {
  const response = await endpoint(send, pictureUrl(address));
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maximumBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Picture unavailable');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop early cancels the stream.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > maximumBytes) throw new Error('Picture too large');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const type = detectMediaType(bytes);
  if (!type || !imageTypes.includes(type)) throw new Error('Unsupported picture format');
  return `data:${type};base64,${bytes.toString('base64')}`;
}
