import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Exercise the exact bundled adapter/glue. Expose local symbols in memory only, never on a deployed route.
const dir = resolve('.wrangler/build');
const wasm = readdirSync(dir).find(name => name.endsWith('chat_xdk_wasm_bg.wasm'));
const worker = readFileSync(`${dir}/cloudflare.js`, 'utf8');
const factory = worker.match(/function (\w+)\(options\) \{\n  initSync\(\{ module: wasm\d* \}\);/)?.[1];
assert.ok(wasm && factory, 'Run npm run build:worker first');
const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), contents: `import { exerciseConnected } from './tests/x-connected-fixture.ts';
    export default { async fetch() { return Response.json(await exerciseConnected()); } };` },
  format: 'esm', bundle: true, write: false, plugins: [{ name: 'bundle', setup(builder) {
    builder.onResolve({ filter: /^(?:@xdevplatform\/chat-xdk-server|\.\.\/packages\/social\/x-chat\.ts)$/ }, () => ({ path: './cloudflare.js', external: true }));
  } }],
});
const runtime = new Miniflare(convertV4MiniflareOptions({ cf: false, compatibilityDate: '2026-12-01',
  compatibilityFlags: ['nodejs_compat','fetch_redirect_error'], modulesRoot: dir, modules: [
    { type: 'ESModule', path: `${dir}/test.mjs`, contents: outputFiles[0].text },
    { type: 'ESModule', path: `${dir}/cloudflare.js`, contents: worker + `\nexport {${factory} as createChat, chatSession, connectedChat, acceptRequest};` },
    { type: 'CompiledWasm', path: `${dir}/${wasm}`, contents: readFileSync(`${dir}/${wasm}`) },
  ] }));
try {
  const result = await runtime.dispatchFetch('http://localhost/');
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { verified: true, posts: 1, accepts: 1, rotated: true });
  console.info('Connected App fixture passed on workerd');
} finally { await runtime.dispose(); }
