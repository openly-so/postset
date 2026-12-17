import { Clock3, Pencil } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { request, type Workspace } from '../client.ts';
import { PageHeader, WorkspaceMark, squareImage } from '../ui.tsx';
import { Field, Panel, SaveState, zoneDetail, zones } from './profile.tsx';

type Summary = { accounts: number; members: number; agents: number; owner: string; createdAt: string };

export function Toggle({ on, label, onChange, disabled }: { on: boolean; label: string; onChange: (value: boolean) => void; disabled?: boolean }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} className="switch" disabled={disabled} onClick={() => onChange(!on)}><i /></button>;
}

export function WorkspaceGeneral({ workspace, admin, lifecycle, changed, recovery, accounts }: {
  workspace: Workspace; admin: boolean; lifecycle: (action: 'trash' | 'transfer') => void; changed: () => void; recovery: ReactNode; accounts: number;
}) {
  const [summary, setSummary] = useState<Summary>();
  const [name, setName] = useState(workspace.name);
  const [state, setState] = useState<'saved' | 'saving' | 'error'>('saved');
  const [error, setError] = useState('');
  const timer = useRef<number>(undefined);
  const logo = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let live = true;
    request<Summary>(`/api/v1/workspaces/${workspace.id}/summary`).then(value => { if (live) setSummary(value); }).catch(() => undefined);
    return () => { live = false; };
  }, [workspace.id]);

  async function save(patch: Partial<Pick<Workspace, 'name' | 'timezone' | 'requiresApproval' | 'image'>>) {
    setState('saving');
    setError('');
    try { await request(`/api/v1/workspaces/${workspace.id}/settings`, patch); setState('saved'); changed(); }
    catch (reason) { setState('error'); setError(reason instanceof Error ? reason.message : 'Could not save.'); }
  }
  const detail = zoneDetail(workspace.timezone);
  const abbreviation = new Intl.DateTimeFormat('en-US', { timeZone: workspace.timezone, timeZoneName: 'short' }).formatToParts(new Date())
    .find(part => part.type === 'timeZoneName')?.value ?? '';
  const created = summary ? new Intl.DateTimeFormat('en', { month: 'short', year: 'numeric' }).format(new Date(summary.createdAt)) : '';

  return <>
    <PageHeader title="General"><SaveState state={state} /></PageHeader>
    <div className="page-body">
      {error && <p className="error" role="alert">{error}</p>}
      <section className="profile-hero">
        <div className="hero-avatar"><WorkspaceMark name={workspace.name} image={workspace.image} size={96} />
          {admin && <><button type="button" aria-label="Change workspace logo" onClick={() => logo.current?.click()}><Pencil size={13} color="#fff" strokeWidth={2.4} /></button>
            <input ref={logo} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={async event => {
              const chosen = event.target.files?.[0];
              event.target.value = '';
              if (!chosen) return;
              try { await save({ image: await squareImage(chosen) }); } catch { setState('error'); setError('Could not read that image.'); }
            }} /></>}</div>
        <div className="hero-text"><h2>{workspace.name}</h2>
          <div className="hero-meta">{created && <span>Created {created}</span>}{summary?.owner && <><span className="dot-sep">•</span><span>Owner: {summary.owner}</span></>}</div></div>
        <div className="hero-stats">
          {[[summary?.accounts ?? accounts, 'Accounts'], [summary?.members ?? '–', 'Members'], [summary?.agents ?? '–', 'Agents']].map(([value, label]) =>
            <div key={label}><b>{value}</b><span>{label}</span></div>)}
        </div>
      </section>
      <Panel title="Workspace details" subtitle={`Name and defaults for everyone in ${workspace.name}.`}>
        <div className="two-col">
          <Field label="Workspace name"><input className="input" value={name} maxLength={100} disabled={!admin} onChange={event => {
            const next = event.target.value;
            setName(next);
            window.clearTimeout(timer.current);
            if (next.trim()) timer.current = window.setTimeout(() => void save({ name: next.trim() }), 700);
          }} /></Field>
          <Field label="Default time zone"><select className="input select" value={workspace.timezone} disabled={!admin}
            onChange={event => void save({ timezone: event.target.value })}>{zones.map(zone => <option key={zone}>{zone}</option>)}</select></Field>
        </div>
        <div className="zone-note"><Clock3 size={14} />New posts are scheduled in <b>{abbreviation} · {detail.offset}</b> unless changed</div>
      </Panel>
      <Panel title="Publishing rules" subtitle="Who can publish and what needs a second look.">
        <div className="rule-list"><div className="rule">
          <div><b>Require approval for Editors</b><span>Posts from Editors and agents wait for a Supervisor or Admin, unless auto-approve is on for them.</span></div>
          <Toggle on={workspace.requiresApproval} label="Require approval for Editors" disabled={!admin} onChange={value => void save({ requiresApproval: value })} />
        </div></div>
      </Panel>
      {admin && <section className="panel danger">
        <div className="panel-head"><div><h3>Danger zone</h3><span>These actions affect everyone in {workspace.name}.</span></div></div>
        <div className="rule"><div><b>Transfer ownership</b><span>Move this workspace to another organization’s Admin.</span></div>
          <button type="button" className="btn" disabled={workspace.status !== 'active'} onClick={() => lifecycle('transfer')}>Transfer…</button></div>
        <div className="rule"><div><b>Delete workspace</b><span>Removes posts, inbox history and connected accounts. Cannot be undone.</span></div>
          <button type="button" className="btn btn-danger-outline" onClick={() => lifecycle('trash')}>Delete…</button></div>
      </section>}
      {recovery && <section className="panel"><div className="panel-head"><div><h3>Transfers and deleted workspaces</h3><span>Pending transfers and workspaces you can still restore.</span></div></div>{recovery}</section>}
    </div>
  </>;
}
