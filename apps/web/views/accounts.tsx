import { Check, Link2, Lock, MoreHorizontal, Plus } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { request, type Workspace } from '../client.ts';
import { AccountMark, NetworkDot, PageHeader, networkName } from '../ui.tsx';
import { AccountDiscovery } from './account-discovery.tsx';
import { XChat } from './x-chat.tsx';
import { Modal } from './dashboard.tsx';
import { useAccounts, type SocialAccount } from './social.tsx';

type Account = SocialAccount & { followers?: number | null; usedBy?: { members: number; agents: number } | null };
const kinds: Record<string, string> = {
  instagram: 'Posts, reels, stories', x: 'Posts and threads', linkedin: 'Pages and profiles', threads: 'Posts', bluesky: 'Posts', facebook: 'Pages',
  youtube: 'Videos and shorts', tiktok: 'Videos', pinterest: 'Pins', google_business: 'Updates and reviews',
};
const order = ['instagram', 'x', 'linkedin', 'threads', 'bluesky', 'facebook', 'tiktok', 'youtube', 'pinterest', 'google_business'];
const rank = (provider: string) => { const index = order.indexOf(provider); return index < 0 ? order.length : index; };
const compact = (value: number) => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(value).toLowerCase();
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
/** Marks the workspace whose setup wizard should reopen after a provider sends the person back. */
export const setupKey = 'postset.setup';

function usage(account: Account) {
  if (!account.usedBy) return '';
  const parts = [account.usedBy.members && plural(account.usedBy.members, 'member'), account.usedBy.agents && plural(account.usedBy.agents, 'agent')].filter(Boolean);
  return parts.length ? `Used by ${parts.join(' · ')}` : '';
}

function AccountMenu({ account, workspace, changed, fail }: { account: Account; workspace: Workspace; changed: () => void; fail: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setOpen(false);
    try { await action(); changed(); } catch (reason) { fail(reason instanceof Error ? reason.message : 'Could not change the account.'); }
  };
  const inbox = account.inboxEnabled ? account.capabilities.disableInbox : account.capabilities.enableInbox;
  return <span className="sec-menu-wrap"><button type="button" className="sec-more" aria-label={`Options for ${account.label}`} aria-expanded={open} onClick={() => setOpen(!open)}>
    <MoreHorizontal size={16} /></button>
    {open && <span className="sec-menu" role="menu">
      {workspace.capabilities.inbox.allowed && inbox.allowed && <button type="button" role="menuitem" onClick={() => void run(() =>
        request(`/api/v1/workspaces/${workspace.id}/accounts/${account.id}/inbox`, { enabled: !account.inboxEnabled }))}>
        {account.inboxEnabled ? 'Pause inbox' : 'Turn on inbox'}</button>}
      {account.capabilities.disconnect.allowed && <button type="button" role="menuitem" className="danger" onClick={() => {
        if (window.confirm(`Disconnect ${account.label}? Scheduled posts to this account will wait until you connect it again.`)) {
          void run(() => request(`/api/v1/workspaces/${workspace.id}/accounts/${account.id}/disconnect`, {}));
        }
      }}>Disconnect</button>}</span>}</span>;
}

/** Connected accounts grouped by network, with buttons to add more. Used in Settings and in workspace setup. */
export function AccountGroups({ workspace, setup = false, onCount, chooser = false, closeChooser }: {
  workspace: Workspace; setup?: boolean; onCount?: (accounts: number, networks: number) => void; chooser?: boolean; closeChooser?: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [bluesky, setBluesky] = useState(false);
  const load = useAccounts(workspace.id, revision);
  const canEdit = workspace.capabilities.connectAccount.allowed;
  const accounts = ((load?.result?.accounts ?? []) as Account[]).filter(account => account.status !== 'disconnected');
  const providers = [...(load?.result?.providers ?? [])].sort((a, b) => rank(a.id) - rank(b.id));
  const groups = [...new Set(accounts.map(account => account.provider))].sort((a, b) => rank(a) - rank(b));
  const more = providers.filter(provider => !groups.includes(provider.id));
  const changed = () => setRevision(value => value + 1);
  const loaded = !!load?.result;
  useEffect(() => { if (loaded) onCount?.(accounts.length, groups.length); }, [loaded, accounts.length, groups.length, onCount]);

  async function connect(provider: string) {
    if (provider === 'bluesky') { setBluesky(true); return; }
    setBusy(provider); setError('');
    try {
      if (setup) sessionStorage.setItem(setupKey, workspace.id);
      const response = await request<{ url: string }>(`/api/v1/workspaces/${workspace.id}/accounts/connect`, { provider });
      location.assign(response.url);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not start the connection.'); setBusy(''); sessionStorage.removeItem(setupKey); }
  }
  async function connectBluesky(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const handle = String(new FormData(event.currentTarget).get('handle') ?? '').trim();
    setBusy('bluesky'); setError('');
    try {
      if (setup) sessionStorage.setItem(setupKey, workspace.id);
      const response = await request<{ url: string }>(`/api/v1/workspaces/${workspace.id}/accounts/bluesky/connect`, { handle: handle || undefined });
      location.assign(response.url);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not start the connection.'); setBusy(''); }
  }

  if (!load) return <p className="muted" role="status">Loading accounts…</p>;
  return <div className="acc">
    {(error || load.error) && <p className="error" role="alert">{error || load.error}</p>}
    {!accounts.length && setup && <div className="acc-empty"><span className="sec-icon light"><Link2 size={17} /></span>
      <div><b>No accounts connected yet</b><span>Pick a network to get started. You can add several accounts per network.</span></div></div>}
    {!accounts.length && !setup && <div className="acc-empty"><span className="sec-icon light"><Link2 size={17} /></span>
      <div><b>No accounts connected yet</b><span>{canEdit ? 'Connect the profiles this workspace posts from.' : 'Ask an Admin to connect the profiles this workspace posts from.'}</span></div></div>}
    {accounts.length > 0 && setup && <span className="acc-label">CONNECTED · {accounts.length}</span>}
    {!setup && workspace.capabilities.inbox.allowed && !load.result?.xChatAvailable && load.result?.accounts.map(account =>
      account.status === 'disconnected' && account.capabilities.manageXChat.allowed &&
        <XChat key={account.id} account={account} workspaceId={workspace.id} managementOnly />)}
    {groups.map(provider => {
      const items = accounts.filter(account => account.provider === provider);
      const available = providers.some(item => item.id === provider);
      return <section key={provider} className="acc-group">
        <header><NetworkDot provider={provider} size={30} /><b>{networkName(provider)}</b><span className="acc-count">{plural(items.length, 'account')}</span>
          <span className="page-spacer" />
          {canEdit && available && <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void connect(provider)}><Plus size={14} />Add account</button>}</header>
        {items.map(account => {
          const reconnect = account.status === 'reauthorization_required' || (account.status === 'connected' && !account.canPublish && available);
          return <div key={account.id} className={`acc-row ${reconnect ? 'attention' : ''}`}>
            <span className="acct-mark"><AccountMark workspaceId={workspace.id} accountId={account.id} name={account.label} size={36} /><NetworkDot provider={account.provider} size={14} ring /></span>
            <span className="acc-text"><b>{account.label}</b>
              <small>{[account.username ? `@${account.username.replace(/^@/, '')}` : provider === 'linkedin' ? 'Company page' : networkName(provider),
                account.followers != null ? `${compact(account.followers)} followers` : ''].filter(Boolean).join(' · ')}</small></span>
            <span className="acc-usage">{usage(account)}</span>
            {!setup && workspace.capabilities.inbox.allowed && account.capabilities.manageXChat.allowed &&
              <XChat account={account} workspaceId={workspace.id} managementOnly={!load.result?.xChatAvailable} />}
            {reconnect ? <span className="pill pill-red">Reconnect needed</span> : <span className="pill pill-green"><Check size={12} strokeWidth={3} />Connected</span>}
            {(reconnect || account.needsMediaReconnect) && account.capabilities.reconnect.allowed &&
              <button type="button" className="btn btn-dark btn-sm" disabled={!!busy} onClick={() => void connect(provider)}>
                {reconnect ? 'Reconnect' : 'Reconnect for images'}</button>}
            {account.capabilities.disconnect.allowed && <AccountMenu account={account} workspace={workspace} changed={changed} fail={setError} />}
          </div>;
        })}
      </section>;
    })}
    {canEdit && more.length > 0 && <>
      <span className="acc-label">{accounts.length ? 'ADD MORE NETWORKS' : 'CHOOSE A NETWORK'}</span>
      <div className={`acc-networks ${accounts.length ? 'small' : ''}`}>{more.map(provider => <div key={provider.id} className="acc-network">
        <NetworkDot provider={provider.id} size={accounts.length ? 32 : 44} /><b>{networkName(provider.id)}</b>
        {!accounts.length && <span>{kinds[provider.id] ?? 'Posts'}</span>}
        {accounts.length ? <button type="button" className="ib-link" disabled={!!busy} onClick={() => void connect(provider.id)}>Connect</button>
          : <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void connect(provider.id)}><Plus size={14} />Connect</button>}
      </div>)}</div>
    </>}
    {canEdit && !providers.length && <p className="muted small">No networks are set up on this server yet. Add provider keys to your Postset configuration to connect accounts.</p>}
    {canEdit && providers.length > 0 && <p className="acc-safe"><Lock size={13} />Official sign-in for every network. Postset never sees your passwords.</p>}
    {chooser && <Modal title="Connect an account" onClose={() => closeChooser?.()}><div className="sec-dialog">
      <p className="muted small">You can connect several accounts per network.</p>
      <div className="acc-networks">{providers.map(provider => <div key={provider.id} className="acc-network">
        <NetworkDot provider={provider.id} size={40} /><b>{networkName(provider.id)}</b><span>{kinds[provider.id] ?? 'Posts'}</span>
        <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => { closeChooser?.(); void connect(provider.id); }}><Plus size={14} />Connect</button></div>)}</div>
      {!providers.length && <p className="muted">No networks are set up on this server yet.</p>}</div></Modal>}
    {bluesky && <Modal title="Connect Bluesky" onClose={() => setBluesky(false)}><form className="sec-dialog" onSubmit={connectBluesky}>
      <label className="field">Bluesky handle<input className="input" name="handle" placeholder="name.bsky.social" maxLength={253} autoFocus /></label>
      <p className="muted small">Optional. Leave it empty to choose your account on Bluesky.</p>
      <div className="sec-dialog-actions"><button type="button" className="btn" onClick={() => setBluesky(false)}>Cancel</button>
        <button className="btn btn-dark" disabled={busy === 'bluesky'}>Continue to Bluesky</button></div></form></Modal>}
  </div>;
}

export function AccountsSettings({ workspace, params, finishDiscovery }: { workspace: Workspace; params: URLSearchParams; finishDiscovery: () => void }) {
  // The setup wizard handles account selection itself when it reopens after a connection.
  const [discovery, setDiscovery] = useState(sessionStorage.getItem(setupKey) === workspace.id ? '' : params.get('discovery') ?? '');
  const [choosing, setChoosing] = useState(false);
  const load = useAccounts(workspace.id);
  const list = ((load?.result?.accounts ?? []) as Account[]).filter(account => account.status !== 'disconnected');
  const available = new Set((load?.result?.providers ?? []).map(provider => provider.id));
  const attention = list.filter(account => account.status === 'reauthorization_required' || (account.status === 'connected' && !account.canPublish && available.has(account.provider))).length;
  const notice = params.get('connection');
  const canEdit = workspace.capabilities.connectAccount.allowed;
  return <>
    <PageHeader title="Accounts">
      {load?.result && <span className="acc-summary">{plural(list.length, 'account')}{attention ? ` · ${attention} needs attention` : ''}</span>}
      {canEdit && <button type="button" className="btn btn-dark tall" onClick={() => setChoosing(true)}><Plus size={15} />Connect account</button>}
    </PageHeader>
    <div className="page-body">
      {notice === 'connected' && <p className="notice" role="status">Account connected.</p>}
      {notice === 'incomplete' && <p className="error" role="alert">The connection didn’t finish. Try connecting again.</p>}
      {discovery && workspace.id === params.get('workspace')
        ? <section className="panel"><AccountDiscovery workspace={workspace.id} discovery={discovery} finish={() => { setDiscovery(''); finishDiscovery(); }} cancel={() => setDiscovery('')} /></section>
        : <AccountGroups workspace={workspace} chooser={choosing} closeChooser={() => setChoosing(false)} />}
    </div>
  </>;
}
