import type { z } from 'zod';
import type { accountCapabilities, publishingFormats } from '../../../packages/contracts/capabilities.ts';
import { Link2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { request, type Workspace } from '../client.ts';
import { NetworkDot } from '../ui.tsx';

export type SocialAccount = {
  id: string; provider: string; label: string; username?: string; status: string; canPublish: boolean; inboxEnabled: boolean; supportsInbox: boolean; publicVideo?: boolean;
  needsMediaReconnect?: boolean;
  capabilities: z.infer<typeof accountCapabilities>;
  publishingFormats: z.infer<typeof publishingFormats>;
};
export type Accounts = {
  accounts: SocialAccount[];
  publicationCosts?: Record<string, { publish: number; publishWithLink?: number }>;
  xChatAvailable?: boolean;
  providers: { id: string; label: string }[];
  canSchedule: boolean;
};

export function Network({ provider, size = 34 }: { provider: string; size?: number }) {
  return <NetworkDot provider={provider} size={size} className="network" />;
}

export function useAccounts(workspaceId: string | undefined, revision = 0) {
  const [load, setLoad] = useState<{ workspaceId: string; result?: Accounts; error?: string }>();
  useEffect(() => {
    if (!workspaceId) return;
    let active = true;
    request<Accounts>(`/api/v1/workspaces/${workspaceId}/accounts`).then(result => {
      if (active) setLoad({ workspaceId, result });
    }).catch(error => {
      if (active) setLoad({ workspaceId, error: error.message });
    });
    return () => { active = false; };
  }, [workspaceId, revision]);
  return load && load.workspaceId === workspaceId ? load : undefined;
}

export function SocialSettings({ workspace, notice }: { workspace: Workspace; notice: string | null }) {
  const [revision, update] = useState(0);
  const [busy, setBusy] = useState('');
  const [problem, setProblem] = useState('');
  const [disconnect, setDisconnect] = useState<SocialAccount>();
  const [connectBluesky, setConnectBluesky] = useState(false);
  const load = useAccounts(workspace.id, revision);
  const canEdit = workspace.capabilities.connectAccount.allowed;

  async function act(key: string, operation: () => Promise<void>) {
    setBusy(key);
    setProblem('');
    try { await operation(); }
    catch (error) { setProblem(error instanceof Error ? error.message : 'Could not change the connection.'); }
    finally { setBusy(''); }
  }

  return <div className="fields">
    {notice === 'connected' && <p role="status">Social account connected.</p>}
    {notice === 'incomplete' && <p role="alert" className="error">The connection could not be completed. Try connecting again.</p>}
    {(problem || load?.error) && <p role="alert" className="error">{problem || load?.error}</p>}
    {!load && <p role="status">Loading accounts…</p>}
    {load?.result && <>
      {!load.result.accounts.length && <div className="empty-box"><Link2 size={22} /> No accounts are connected to this workspace.</div>}
      {load.result.accounts.map(account => <div className="account-row" key={account.id}>
        <Network provider={account.provider} />
        <div><strong>{account.label}</strong><p>{account.username ? `@${account.username}` : account.provider}</p></div>
        <span className="pill">{account.canPublish ? 'Connected' : account.status === 'disconnected' ? 'Disconnected' : 'Reconnect to publish'}</span>
        {workspace.capabilities.inbox.allowed && (account.inboxEnabled ? account.capabilities.disableInbox.allowed : account.capabilities.enableInbox.allowed) && <button className="secondary" disabled={!!busy}
          onClick={() => void act(account.id, async () => {
            await request(`/api/v1/workspaces/${workspace.id}/accounts/${account.id}/inbox`, { enabled: !account.inboxEnabled });
            update(value => value + 1);
          })}>{account.inboxEnabled ? 'Pause Inbox' : 'Enable Inbox'}</button>}
        {account.capabilities.disconnect.allowed && account.status !== 'disconnected' && <button className="secondary" disabled={!!busy} onClick={() => setDisconnect(account)}>Disconnect</button>}
      </div>)}
      {disconnect && <section className="panel fields" aria-label="Confirm disconnect">
        <p>Disconnect {disconnect.label}? Pending posts to this account will require a new connection.</p>
        <div className="form-actions"><button className="secondary" onClick={() => setDisconnect(undefined)}>Keep connected</button>
          <button className="primary" disabled={!!busy} onClick={() => void act(disconnect.id, async () => {
            await request(`/api/v1/workspaces/${workspace.id}/accounts/${disconnect.id}/disconnect`, {});
            setDisconnect(undefined);
            update(value => value + 1);
          })}>Disconnect account</button></div>
      </section>}
      {canEdit && load.result.providers.length ? <div className="provider-actions">
        {load.result.providers.map(provider => <button className="secondary" key={provider.id} disabled={!!busy}
          onClick={() => provider.id === 'bluesky' ? setConnectBluesky(true) : void act(provider.id, async () => {
            const response = await request<{ url: string }>(`/api/v1/workspaces/${workspace.id}/accounts/connect`, { provider: provider.id });
            location.assign(response.url);
          })}><Network provider={provider.id} size={23} /> Connect {provider.label}</button>)}
      </div> : canEdit && <p>Configure a provider in your Postset deployment to connect an account.</p>}
      {canEdit && connectBluesky && <form className="panel fields" onSubmit={event => {
        event.preventDefault();
        const handle = new FormData(event.currentTarget).get('handle');
        void act('bluesky', async () => {
          const response = await request<{ url: string }>(`/api/v1/workspaces/${workspace.id}/accounts/bluesky/connect`, { handle: handle || undefined });
          location.assign(response.url);
        });
      }}>
        <label className="field">Bluesky handle (optional) <input name="handle" placeholder="name.bsky.social" maxLength={253} /></label>
        <div className="action-links"><button className="secondary" type="button" onClick={() => setConnectBluesky(false)}>Cancel</button>
          <button className="primary" disabled={!!busy}>Continue to Bluesky</button></div>
      </form>}
    </>}
  </div>;
}
