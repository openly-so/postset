import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

// Standalone visual fixture, never imported by the application. Press F2 to simulate a new sender.
const js = await build({ loader: { '.html': 'text' }, jsx: 'automatic', bundle: true, write: false,
  define: { 'process.env.NODE_ENV': '"production"' }, stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import {createRoot} from 'react-dom/client';
    import {XChat} from './apps/web/views/x-chat.tsx';
    import {WorkspaceRecovery} from './apps/web/views/workspace-lifecycle.tsx';
    import {realtimeEvent} from './apps/web/realtime.ts';
    let choices=['11-22'];
    window.addEventListener('keydown', e=>{
      if(e.key==='F2') choices=['11-33','11-22']; else if(e.key==='F3') choices=['11-33']; else return;
      window.dispatchEvent(new Event(realtimeEvent));
    });
    window.fetch=async (url, opts)=>{
      const input=opts?.body ? JSON.parse(opts.body):{};
      if(url.endsWith('/conversations'))return Response.json(choices);
      if(url.endsWith('/messages'))return Response.json([{id:'delivery',direction:'inbound',status:'received',text:input.conversation==='11-22'?'What time does the studio open?':'Do you offer evening classes?',createdAt:'2026-03-20T10:00:00Z'}]);
      if(url.endsWith('/workspace-trash'))return Response.json({workspaces:[]});
      if(url.endsWith('/workspace-transfers'))return Response.json({transfers:[]});
      if(url.endsWith('/organization/x-chat/unresolved'))return Response.json([{id:'00000000-0000-4000-8000-000000000001',accountId:'example-studio',createdAt:'2026-03-20T10:00:00Z'}]);
      if(url.endsWith('/unresolved'))return Response.json([]);
      if(!url.endsWith('/x-chat') || opts?.body)throw Error('No external operations');
      const paused=url.includes('/design/');
      return Response.json({state:paused?'paused':'active',period:'current',sync:paused?'off':'active',cost:3,configured:true,canManage:true,canReply:!paused,consent:'fixture'});
    };
    createRoot(document.querySelector('main')).render(location.pathname === '/recovery'
      ? <WorkspaceRecovery organizationId="example" revision={0} changed={()=>{}} />
      : <section className="ib-list card"><header><h1>Inbox</h1></header><div className="ib-rows">
      <XChat workspaceId="demo" account={{id:'studio',label:'Studio',provider:'x'}} inbox />
      <XChat workspaceId="demo" account={{id:'design',label:'Design',provider:'x'}} inbox />
    </div></section>);
  ` } });
const css = ['style','app'].map(file => readFileSync(`apps/web/${file}.css`, 'utf8')).join('\n');
createServer((req, res) => {
  if (req.url === '/fixture.js') { res.setHeader('content-type', 'text/javascript'); res.end(js.outputFiles[0].contents); return; }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:");
  res.end(`<!doctype html><html lang="en"><title>Inbox fixture</title><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style><main></main><script src="/fixture.js"></script></html>`);
}).listen(49182, '127.0.0.1');
