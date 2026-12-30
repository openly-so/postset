import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

// Standalone visual fixture, never imported by the application.
const js = await build({ loader: { '.html': 'text' }, jsx: 'automatic', bundle: true, write: false,
  define: { 'process.env.NODE_ENV': '"production"' }, stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import {createRoot} from 'react-dom/client';
    import {XChat} from './apps/web/views/x-chat.tsx';
    import {Dashboard} from './apps/web/views/dashboard.tsx';
    import {WorkspaceRecovery} from './apps/web/views/workspace-lifecycle.tsx';
    import {realtimeEvent} from './apps/web/realtime.ts';
    let choices=['11-22'], newer=false, release;
    const scenario=new URLSearchParams(location.search).get('reply');
    const requests=[];
    let receipt, sends=0;
    const plan = location.pathname.slice(1);
    const dashboard = ['starter','pro','agency'].includes(plan);
    const starter = plan === 'starter';
    const chat = new URLSearchParams(location.search).get('chat');
    const available = !starter && !['off','recovery','removing'].includes(chat);
    const yes={allowed:true}, no={allowed:false,code:'inbox_unavailable'};
    const inbox = starter ? no : yes;
    const workspace={id:'demo',role:'admin',name:'Studio',status:'active',timezone:'UTC',
      capabilities:{inbox,connectAccount:yes,manage:yes,reviewPosts:yes,createDraft:yes,schedule:yes,publish:yes,requestApproval:no}};
    const identity={user:{id:'demo',name:'Manager',email:'manager@fixture.invalid'},organization:{role:'admin',name:'Studio',organizationId:'demo'},
      plan:{id:plan,interval:'month',inbox:inbox.allowed}};
    let optedIn=false;
    window.replyFixture={requests, get sends(){return sends}, finish:()=>release?.()};
    window.addEventListener('keydown', e=>{
      if(e.key==='F2') choices=['11-33','11-22']; else if(e.key==='F3') choices=['11-33']; else if(e.key==='F4') newer=true; else return;
      window.dispatchEvent(new Event(realtimeEvent));
    });
    const incoming=(id,text)=>({id,direction:'inbound',status:'received',text,createdAt:'2026-03-20T10:00:00Z'});
    window.fetch=async (url, opts)=>{
      const input=opts?.body ? JSON.parse(opts.body):{};
      if(dashboard){
        if(starter && (url.includes('/x-chat') || url.includes('/api/v1/inbox'))){
          requests.push(url);throw Error('Inbox not allowed');
        }
        if(url.endsWith('/workspaces'))return Response.json({workspaces:[workspace]});
        if(url.endsWith('/drafts'))return Response.json({drafts:[]});
        if(url.startsWith('/api/v1/publications?'))return Response.json({posts:[],pagination:{next_cursor:null}});
        if(url.endsWith('/accounts'))return Response.json({xChatAvailable:available,providers:[{id:'x',label:'X'}],accounts:[
          {id:'studio',provider:'x',label:'Studio',status:chat==='removing'?'disconnected':'connected',canPublish:true,needsMediaReconnect:true,
            capabilities:{enableInbox:inbox,manageXChat:chat==='off'?no:inbox,disconnect:yes,reconnect:yes,schedule:yes,publish:yes,requestApproval:no}},
          {id:'other',provider:'facebook',label:'Other network',status:'connected',canPublish:true,
            capabilities:{enableInbox:inbox,manageXChat:no,disconnect:yes,reconnect:yes,schedule:yes,publish:yes,requestApproval:no}}]});
        if(url.endsWith('/studio/x-chat')){
          if(chat==='off'){requests.push(url);throw Error('Chat not available')}
          if(!available || chat==='self')return Response.json({state:'off',sync:chat==='removing'?'removing':'off',
            configured:false,canManage:true,canDisable:chat==='recovery',canReply:false});
          if(input.action==='enable' && input.consent==='fixture')optedIn=true;
          return Response.json({state:optedIn?'active':'off',period:'current',sync:optedIn?'active':'off',cost:3,configured:true,
            canManage:true,canDisable:optedIn,canReply:optedIn,consent:'fixture'});
        }
        if(url.startsWith('/api/v1/inbox?'))return Response.json({threads:[],counts:{open:0,unread:0},accounts:{}});
      }
      if(url.endsWith('/conversations'))return Response.json(choices);
      if(url.endsWith('/messages')){
        const original=incoming('delivery',input.conversation==='11-22'?'What time does the studio open?':'Do you offer evening classes?');
        if(scenario==='sentinel' && !input.before)return Response.json([...Array.from({length:50},(_,i)=>({
          ...incoming('out-'+i,'Retained reply'), direction:'outbound',status:'sent',
        })),original]);
        return Response.json(newer ? [incoming('new-delivery','Is the studio open tomorrow?'),original] : [original]);
      }
      if(url.endsWith('/reply')){
        requests.push(input);
        if(receipt?.requestId===input.requestId){
          if(input.id!==receipt.id || input.text!==receipt.text)return Response.json({message:'Reply identity changed.'},{status:409});
          return Response.json({id:'local-reply',status:receipt.status});
        }
        if(input.checkOnly)return Response.json({status:'not_found'});
        if(scenario==='lost-before' && requests.length===1) throw new TypeError('Synthetic request lost before arrival');
        sends++;
        receipt={...input,status: scenario==='failed' && sends===1 ? 'failed' : scenario==='uncertain' ? 'uncertain' :
          scenario==='delayed' ? 'preparing' : 'sent'};
        if(scenario==='delayed' || scenario==='lost') release=()=>{receipt.status='sent'};
        if(scenario==='lost' && sends===1){
          newer=true;
          receipt.status='sending';
          window.dispatchEvent(new Event(realtimeEvent));
          throw new TypeError('Synthetic response lost');
        }
        return Response.json({id:'local-reply',status:receipt.status});
      }
      if(url.endsWith('/workspace-trash'))return Response.json({workspaces:[]});
      if(url.endsWith('/workspace-transfers'))return Response.json({transfers:[]});
      if(url.endsWith('/organization/x-chat/unresolved'))return Response.json([{id:'00000000-0000-4000-8000-000000000001',accountId:'example-studio',createdAt:'2026-03-20T10:00:00Z'}]);
      if(url.endsWith('/unresolved'))return Response.json([]);
      if(!url.endsWith('/x-chat') || opts?.body)throw Error('No external operations');
      const paused=url.includes('/design/');
      return Response.json({state:paused?'paused':'active',period:'current',sync:paused?'off':'active',cost:3,configured:true,canManage:true,canDisable:true,canReply:!paused,consent:'fixture'});
    };
    createRoot(document.querySelector('main')).render(dashboard
      ? <Dashboard identity={identity} cloud={chat!=='self'} /> : location.pathname === '/recovery'
      ? <WorkspaceRecovery organizationId="example" revision={0} changed={()=>{}} />
      : <section className="ib-list card"><header><h1>Inbox</h1></header><div className="ib-rows">
      <XChat workspaceId="demo" account={{id:'studio',label:'Studio',provider:'x'}} inbox />
      <XChat workspaceId="demo" account={{id:'design',label:'Design',provider:'x'}} inbox />
    </div></section>);
  ` } });
const css = ['style','app'].map(file => readFileSync(`apps/web/${file}.css`, 'utf8')).join('\n');
createServer((req, res) => {
  if (req.url === '/fixture.js') { res.setHeader('content-type', 'text/javascript'); res.end(js.outputFiles[0].contents); return; }
  if (req.url === '/postset-logo-light.svg') { res.setHeader('content-type', 'image/svg+xml'); res.end(readFileSync('apps/web/public/postset-logo-light.svg')); return; }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:");
  res.end(`<!doctype html><html lang="en"><title>Inbox fixture</title><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style><main></main><script src="/fixture.js"></script></html>`);
}).listen(49182, '127.0.0.1');
