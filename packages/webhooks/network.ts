export type Egress = {
  validate(url: string): Promise<void>;
  send(url: string, headers: Record<string, string>, body: string): Promise<number>;
  readDocument?(url: string): Promise<unknown>;
};

export class DestinationError extends Error {
  constructor() { super('The webhook URL must resolve to a public HTTPS endpoint.'); }
}

export function endpointUrl(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new DestinationError(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port || !url.hostname.includes('.')) {
    throw new DestinationError();
  }
  return url;
}
