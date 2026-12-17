import { DestinationError, endpointUrl, type Egress } from './network.ts';

export function boundEgress(binding: { fetch(request: Request): Promise<Response> }, secret?: unknown): Egress | undefined {
  if (typeof secret !== 'string' || secret.length < 32) return undefined;
  async function relay(payload: unknown) {
    const response = await binding.fetch(new Request('http://egress.internal/request', {
      method: 'POST', headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), redirect: 'error', signal: AbortSignal.timeout(15000),
    }));
    if (response.status === 422) throw new DestinationError();
    if (!response.ok) throw new Error('Public endpoint relay is unavailable.');
    return (await response.json()) as { status?: number; document?: unknown };
  }
  return {
    async validate(url) { await relay({ action: 'validate', url: endpointUrl(url).href }); },
    async send(url, headers, body) {
      const result = await relay({ action: 'send', url: endpointUrl(url).href, headers, body });
      return result.status ?? 0;
    },
    async readDocument(url) {
      const result = await relay({ action: 'metadata', url: endpointUrl(url).href });
      return result.document;
    },
  };
}
