import { resolve4, resolve6 } from 'node:dns/promises';
import { request } from 'node:https';
import ipaddr from 'ipaddr.js';
import { DestinationError, endpointUrl, type Egress } from './network.ts';

function publicAddress(value: string) {
  if (!ipaddr.isValid(value)) return false;
  const parsed = ipaddr.process(value);
  // IPv6 global public addresses are allocated from 2000::/3.
  return parsed.range() === 'unicast' && (parsed.kind() === 'ipv4' || /^[23][0-9a-f]{3}:/i.test(parsed.toString()));
}

async function resolve(value: string) {
  const url = endpointUrl(value);
  const dns = await Promise.allSettled([resolve4(url.hostname), resolve6(url.hostname)]);
  const ips: string[] = [];
  for (const result of dns) {
    if (result.status === 'fulfilled') ips.push(...result.value);
    else if (!['ENODATA', 'ENOTFOUND'].includes((result.reason as { code?: string })?.code ?? '')) {
      throw new Error('Public address lookup is temporarily unavailable.');
    }
  }
  if (!ips.length || ips.some(address => !publicAddress(address))) throw new DestinationError();
  return { url, address: ips[0] };
}

export const nodeEgress: Egress = {
  async validate(value) { await resolve(value); },
  async send(value, headers, body) {
    const { url, address } = await resolve(value);
    return new Promise<number>((resolve, reject) => {
      const connection = request({
        hostname: address, servername: url.hostname, port: 443, path: url.pathname + url.search,
        method: 'POST', agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(10000),
        headers: { ...headers, Host: url.hostname, 'Content-Length': Buffer.byteLength(body) },
      }, response => {
        resolve(response.statusCode ?? 0);
        response.destroy();
      });
      connection.on('error', reject);
      connection.end(body);
    });
  },
  async readDocument(value) {
    const { url, address } = await resolve(value);
    return new Promise((resolve, reject) => {
      const connection = request({
        hostname: address, servername: url.hostname, port: 443, path: url.pathname + url.search,
        method: 'GET', agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(8000),
        headers: { Host: url.hostname, Accept: 'application/json', 'Accept-Encoding': 'identity' },
      }, async response => {
        const type = response.headers['content-type']?.split(';')[0].trim();
        if (response.statusCode !== 200 || !type || !(type === 'application/json' || type.endsWith('+json'))) {
          response.destroy();
          reject(new DestinationError());
          return;
        }
        try {
          let size = 0;
          const chunks: Buffer[] = [];
          for await (const chunk of response) {
            size += chunk.length;
            if (size > 16000) throw new DestinationError();
            chunks.push(chunk);
          }
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch { reject(new DestinationError()); }
      });
      connection.on('error', reject);
      connection.end();
    });
  },
};
