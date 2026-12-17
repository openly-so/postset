import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Context } from 'hono';
import { OpenAPIHono } from '@hono/zod-openapi';
import { loadConfig } from '../../packages/config/index.ts';
import { connect } from '../../packages/database/index.ts';
import { createVault, validateVault } from '../../packages/auth/secrets.ts';
import { s3Storage } from '../../packages/storage/index.ts';
import { localStorage } from '../../packages/storage/local.ts';
import { nodeMediaEngine } from '../../packages/media/node.ts';
import { nodeEgress } from '../../packages/webhooks/node.ts';
import { serveRealtime } from '../../packages/realtime/node.ts';
import { makeApp } from './app.ts';

const config = loadConfig(process.env, 'node');
const connection = connect(config.databaseUrl);
const vault = await createVault(config.encryptionKey, config.previousEncryptionKey);
await validateVault(connection.db, vault);
const app = new OpenAPIHono();
const storage = config.storage ? s3Storage(config.storage) : localStorage(process.env.POSTSET_STORAGE_DIR ?? '.postset/storage');
const api = makeApp(connection.db, config, vault, storage, undefined, nodeEgress, !!nodeMediaEngine(process.env.POSTSET_MEDIA_ENGINE_URL));
const forward = (context: Context) => {
  const request = context.req.raw;
  const headers = new Headers(request.headers);
  const remote = getConnInfo(context).remote.address;
  const proxyIp = process.env.POSTSET_TRUST_PROXY === 'true' ? headers.get('x-postset-client-ip') : undefined;
  headers.set('x-postset-client-ip', proxyIp ?? remote ?? '');
  return api.fetch(new Request(request, { headers }));
};
for (const path of ['/api/*', '/mcp', '/oauth/token', '/webhooks/*', '/.well-known/*']) app.all(path, forward);
app.use('*', serveStatic({ root: './dist/web' }));
app.get('*', serveStatic({ path: './dist/web/index.html' }));
const server = createServer(getRequestListener(app.fetch));
const closeRealtime = await serveRealtime(server, connection.db, config, vault);
server.listen(Number(process.env.PORT ?? (new URL(config.appUrl).port || 3000)),
  process.env.BIND_ADDRESS ?? '127.0.0.1', () => console.log('Postset HTTP server listening.'));
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void closeRealtime().finally(() => server.close(() => void connection.close())));
}
