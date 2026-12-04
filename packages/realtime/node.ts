import type { Server } from 'node:http';
import postgres from 'postgres';
import { WebSocket, WebSocketServer } from 'ws';
import type { Vault } from '../auth/secrets.ts';
import type { Config } from '../config/index.ts';
import type { Database } from '../database/index.ts';
import { subscribe, visibleSignals, type Signal, type Subscription } from './access.ts';

export async function serveRealtime(server: Server, db: Database, config: Config, vault: Vault) {
  const listener = postgres(config.databaseUrl, { max: 1, connect_timeout: 8, onnotice: () => {} });
  const sockets = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 256 });
  const connected = new Map<WebSocket, Subscription>();
  const pending = new Map<string, Signal[]>();
  let flush: NodeJS.Timeout | undefined;
  const notify = async () => {
    const batch = new Map(pending);
    pending.clear();
    for (const [socket, subscription] of connected) {
      const signals = batch.get(subscription.organizationId);
      if (!signals || socket.readyState !== WebSocket.OPEN) continue;
      try {
        const result = await visibleSignals(db, subscription, signals, !!config.smtp);
        if (result === 'visible' && socket.readyState === WebSocket.OPEN) socket.send('refresh');
        if (result === 'expired') socket.close(1008, 'Session expired');
      } catch { socket.close(1011, 'Refresh unavailable'); }
    }
  };
  const channel = await listener.listen('postset_events', (payload: string) => {
    const { organizationId, ...signal } = JSON.parse(payload) as Signal & { organizationId: string };
    if (![...connected.values()].some(subscription => subscription.organizationId === organizationId)) return;
    const existing = pending.get(organizationId) ?? [];
    existing.push(signal);
    pending.set(organizationId, existing);
    if (!flush) flush = setTimeout(() => { flush = undefined; void notify(); }, 120);
  });

  server.on('upgrade', async (request, socket, head) => {
    if (request.url !== '/api/realtime' || connected.size >= 300) return socket.destroy();
    const timeout = setTimeout(() => socket.destroy(), 10000);
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) if (typeof value === 'string') headers.set(name, value);
      const subscription = await subscribe(db, config, vault, headers);
      if (!subscription || socket.destroyed) return socket.destroy();
      sockets.handleUpgrade(request, socket, head, client => {
        connected.set(client, subscription);
        const expiry = setTimeout(() => client.close(1000, 'Reconnect to refresh your session'), 5 * 60000);
        client.on('close', () => { connected.delete(client); clearTimeout(expiry); });
        client.on('error', () => client.terminate());
      });
    } catch { socket.destroy(); }
    finally { clearTimeout(timeout); }
  });
  return async () => {
    if (flush) clearTimeout(flush);
    for (const socket of connected.keys()) socket.terminate();
    sockets.close();
    await channel.unlisten();
    await listener.end({ timeout: 2 });
  };
}
