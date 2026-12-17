import type { MediaEngine } from './normalize.ts';

const allowedPaths = new Set(['/health', '/jpeg-x-v1', '/jpeg-bluesky-v1']);

interface Container {
  running: boolean;
  images: { base: string };
  start(options: { image: string; instance: string; enableInternet: boolean }): void;
  setInactivityTimeout(ms: number): Promise<void>;
  getTcpPort(port: number): { fetch(request: Request): Promise<Response> };
}
interface ContainerState { container?: Container }
export interface MediaBinding { getByName(name: string): MediaEngine }

export class MediaContainer {
  private starting?: Promise<void>;
  constructor(private readonly state: ContainerState) {}

  async fetch(request: Request) {
    const container = this.state.container;
    const url = new URL(request.url);
    if (!container || !allowedPaths.has(url.pathname)) return new Response(null, { status: 404 });
    this.starting ??= this.ready(container).finally(() => { this.starting = undefined; });
    try { await this.starting; }
    catch { return new Response(null, { status: 503 }); }
    return container.getTcpPort(8080).fetch(new Request(new URL(url.pathname, 'http://container'), request));
  }

  private async ready(container: Container) {
    if (!container.running) container.start({ image: container.images.base, instance: 'basic', enableInternet: false });
    await container.setInactivityTimeout(120000);
    const port = container.getTcpPort(8080);
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        const response = await port.fetch(new Request('http://container/health', { signal: AbortSignal.timeout(700) }));
        await response.body?.cancel();
        if (response.ok) return;
      } catch {
        // A newly started container may not be listening yet.
      }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    throw new Error('Media container did not start');
  }
}
