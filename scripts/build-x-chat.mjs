import { build } from 'esbuild';

// Only the SDK sees the web runtime. With nodejs_compat its Node path would try to read Wasm from disk.
const sdk = '@xdevplatform/chat-xdk-server';
await build({
  stdin: { resolveDir: process.cwd(), contents: `
    import wasm from '../node_modules/${sdk}/pkg/chat_xdk_wasm_bg.wasm';
    import { initSync } from './node_modules/${sdk}/pkg/chat_xdk_wasm.js';
    import { createChat as create } from './node_modules/${sdk}/index.js';
    export function createChat(options) {
      initSync({ module: wasm });
      return create(options);
    }` },
  bundle: true, format: 'esm', platform: 'browser', outfile: '.wrangler/x-chat-sdk.js',
  define: { process: 'undefined' }, external: ['*.wasm', 'fs', 'url', 'module', 'crypto'],
  plugins: [{ name: 'no-pin-backup', setup(builder) {
    builder.onResolve({ filter: /^juicebox-sdk/ }, () => ({ path: 'pin-backup', namespace: 'disabled' }));
    builder.onLoad({ filter: /.*/, namespace: 'disabled' }, () => ({ contents: 'throw new Error("PIN backup unavailable");' }));
  } }],
});
