import { asc, inArray, isNull } from 'drizzle-orm';
import type { Vault } from '../auth/secrets.ts';
import { loadConfig, type Config } from '../config/index.ts';
import { connect, type Database } from '../database/index.ts';
import { outboxEvents } from '../database/schema.ts';
import { subscribe, visibleSignals, type Signal, type Subscription } from './access.ts';

type DurableSocket = WebSocket & {
  serializeAttachment(value: Subscription): void;
  deserializeAttachment(): Subscription;
};
declare const WebSocketPair: new () => { 0: WebSocket; 1: DurableSocket };
interface SocketState {
  acceptWebSocket(socket: DurableSocket): void;
  getWebSockets(): DurableSocket[];
}
export interface RealtimeBinding {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export class RealtimeHub {
  constructor(private readonly state: SocketState, private readonly env: Record<string, unknown>) {}

  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (path === '/open' && request.headers.get('upgrade') === 'websocket') {
      if (this.state.getWebSockets().length >= 100) return new Response(null, { status: 429 });
      const subscription = JSON.parse(request.headers.get('x-postset-subscription') ?? 'null') as Subscription | null;
      if (!subscription) return new Response(null, { status: 403 });
      const { 0: client, 1: server } = new WebSocketPair();
      this.state.acceptWebSocket(server);
      server.serializeAttachment(subscription);
      const upgrade = { status: 101, webSocket: client };
      return new Response(null, upgrade);
    }
    if (path !== '/signal' || request.method !== 'POST') return new Response(null, { status: 404 });
    const clients = this.state.getWebSockets();
    if (!clients.length) return new Response(null, { status: 204 });
    const signals = await request.json() as Signal[];
    const config = loadConfig(this.env, 'worker');
    const connection = connect(config.databaseUrl, 4, 'worker');
    try {
      for (const socket of clients) {
        if (socket.readyState !== 1) continue;
        const subscription = socket.deserializeAttachment();
        const result = await visibleSignals(connection.db, subscription, signals, !!config.smtp);
        if (result === 'visible') socket.send('refresh');
        if (result === 'expired') socket.close(1008, 'Session expired');
      }
      return new Response(null, { status: 204 });
    } finally { await connection.close(); }
  }

  webSocketClose(socket: DurableSocket) {
    socket.close();
  }
}

export async function connectRealtime(request: Request, db: Database, config: Config, vault: Vault, binding?: RealtimeBinding) {
  if (!binding) return new Response(null, { status: 503 });
  const subscription = await subscribe(db, config, vault, request.headers);
  if (!subscription) return new Response(null, { status: 403 });
  const requestForHub = new Request('https://realtime.internal/open', { headers: {
    upgrade: 'websocket', 'x-postset-subscription': JSON.stringify(subscription),
  } });
  return binding.get(binding.idFromName(subscription.organizationId)).fetch(requestForHub);
}

export async function fanoutRealtime(db: Database, binding: RealtimeBinding) {
  const events = await db.select({ id: outboxEvents.id, organizationId: outboxEvents.organizationId,
    workspaceId: outboxEvents.workspaceId, type: outboxEvents.type, payload: outboxEvents.payload })
    .from(outboxEvents).where(isNull(outboxEvents.realtimeAt)).orderBy(asc(outboxEvents.createdAt)).limit(200);
  const groups = new Map<string, { ids: string[]; signals: Map<string, Signal> }>();
  for (const event of events) {
    const group = groups.get(event.organizationId) ?? { ids: [] as string[], signals: new Map<string, Signal>() };
    const accountId = typeof event.payload.accountId === 'string' ? event.payload.accountId : undefined;
    const inbox = event.type.startsWith('inbox.');
    group.ids.push(event.id);
    group.signals.set(JSON.stringify([event.workspaceId, accountId, inbox]), { workspaceId: event.workspaceId, accountId, inbox });
    groups.set(event.organizationId, group);
  }
  for (const [organizationId, group] of groups) {
    const result = await binding.get(binding.idFromName(organizationId)).fetch(new Request('https://realtime.internal/signal', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify([...group.signals.values()]),
    }));
    if (!result.ok) continue;
    await db.update(outboxEvents).set({ realtimeAt: new Date() }).where(inArray(outboxEvents.id, group.ids));
  }
}
