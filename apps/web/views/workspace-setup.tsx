import { Plus } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { request, type Identity, type Workspace } from '../client.ts';
import { squareImage } from '../ui.tsx';
import { AccountDiscovery } from './account-discovery.tsx';
import { AccountGroups, setupKey } from './accounts.tsx';
import { Modal } from './dashboard.tsx';
import { DialogHead, InviteForm } from './members.tsx';

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/**
 * Creates a workspace in three steps: name and logo, accounts, then teammates.
 * Connecting an account leaves Postset, so the wizard reopens on step 2 when the provider sends the person back.
 */
export function WorkspaceSetup({ identity, workspaces, email, resume, close, created, cloud }: {
  cloud: boolean;
  identity: Identity; workspaces: Workspace[]; email: boolean;
  resume?: { workspaceId: string; discovery: string | null; notice: string | null };
  close: () => void; created: (workspace: Workspace) => void;
}) {
  const [workspace, setWorkspace] = useState<Workspace | undefined>(() => workspaces.find(item => item.id === resume?.workspaceId));
  const [step, setStep] = useState(resume ? 2 : 1);
  const [image, setImage] = useState<string | null>(workspace?.image ?? null);
  const [name, setName] = useState(workspace?.name ?? '');
  const [discovery, setDiscovery] = useState(resume?.discovery ?? '');
  const [count, setCount] = useState({ accounts: 0, networks: 0 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const finish = () => { sessionStorage.removeItem(setupKey); close(); };

  async function saveDetails(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      if (workspace) {
        await request(`/api/v1/workspaces/${workspace.id}/settings`, { name: name.trim(), image });
        const next = { ...workspace, name: name.trim(), image };
        setWorkspace(next); created(next);
      } else {
        const result = await request<{ workspace: Workspace }>('/api/v1/workspaces', { name: name.trim(), timezone: zone, ...(image ? { image } : {}) });
        setWorkspace(result.workspace); created(result.workspace);
      }
      setStep(2);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not save the workspace.'); }
    finally { setBusy(false); }
  }

  if (step === 1 || !workspace) return <Modal onClose={finish} className="iv-modal">
    <DialogHead title={workspace ? 'Workspace details' : 'Create workspace'} subtitle="A separate calendar, inbox and team for a brand or client." close={finish} />
    <form onSubmit={saveDetails}>
      <div className="ws-body">
        <button type="button" className="ws-logo" aria-label={image ? 'Change logo' : 'Upload logo'} onClick={() => file.current?.click()}>
          {image ? <img src={image} alt="" /> : <><Plus size={18} /><span>Logo</span></>}</button>
        <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={async event => {
          const chosen = event.target.files?.[0];
          if (!chosen) return;
          try { setImage(await squareImage(chosen)); } catch { setError('That image couldn’t be read. Try a PNG or JPG.'); }
        }} />
        <label className="iv-field ws-name"><b>Workspace name</b>
          <input className="input" value={name} onChange={event => setName(event.target.value)} required maxLength={100} autoFocus placeholder="Northwind Coffee" />
          <span>Use the brand or client name. You can change it later.</span></label>
      </div>
      {error && <p className="error ws-error" role="alert">{error}</p>}
      <footer className="iv-foot"><span className="page-spacer" />
        <button type="button" className="btn btn-lg" onClick={finish}>Cancel</button>
        <button className="btn btn-lg btn-accent" disabled={busy || !name.trim()}>{busy ? 'Saving…' : 'Continue'}</button></footer>
    </form>
  </Modal>;

  if (step === 2) return <Modal onClose={finish} className="iv-modal wide-setup">
    <DialogHead title="Connect accounts" subtitle={`Add every profile ${workspace.name} posts from. You can connect several accounts per network.`} close={finish} />
    <div className="ws-accounts">
      {resume?.notice === 'incomplete' && step === 2 && <p className="error" role="alert">The connection didn’t finish. Try again.</p>}
      {discovery ? <AccountDiscovery workspace={workspace.id} discovery={discovery} finish={() => setDiscovery('')} cancel={() => setDiscovery('')} />
        : <AccountGroups workspace={{ ...workspace, role: 'admin' }} setup onCount={(accounts, networks) => setCount(previous =>
          previous.accounts === accounts && previous.networks === networks ? previous : { accounts, networks })} />}
    </div>
    <footer className="iv-foot"><span className="ws-count">{count.accounts ? `${count.accounts} account${count.accounts === 1 ? '' : 's'} on ${count.networks} network${count.networks === 1 ? '' : 's'}` : '0 accounts connected'}</span>
      <span className="page-spacer" />
      <button type="button" className="btn btn-lg ghost" onClick={() => setStep(3)}>Skip for now</button>
      <button type="button" className="btn btn-lg" onClick={() => setStep(1)}>Back</button>
      <button type="button" className="btn btn-lg btn-accent" disabled={!count.accounts} onClick={() => setStep(3)}>Continue</button></footer>
  </Modal>;

  return <Modal onClose={finish} className="iv-modal">
    <DialogHead title={`Invite members to ${workspace.name}`} subtitle={cloud ? 'No per-seat pricing: invite your whole team.' : 'Invite your whole team.'} close={finish} />
    <InviteForm workspace={workspace} identity={identity} email={email} close={finish} done={finish} setup={{ back: () => setStep(2), skip: finish }} />
  </Modal>;
}
