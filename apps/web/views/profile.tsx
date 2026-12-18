import { Check, Clock3, MoreHorizontal, Pencil } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { request, type Identity, type Workspace } from '../client.ts';
import { Avatar, PageHeader, Pill, Segmented, WorkspaceMark, squareImage } from '../ui.tsx';
import { usePreferences, type Preferences } from '../preferences.ts';
import { DeleteAccountPanel } from './account-deletion.tsx';

const languages = [['en-US', 'English (US)'], ['en-GB', 'English (UK)'], ['es-MX', 'Español (México)'], ['es-ES', 'Español (España)'],
  ['pt-BR', 'Português (Brasil)'], ['fr-FR', 'Français'], ['de-DE', 'Deutsch']] as const;
export const zones = (() => {
  try { return Intl.supportedValuesOf('timeZone'); } catch { return ['UTC']; }
})();

export function SaveState({ state }: { state: 'saved' | 'saving' | 'error' }) {
  return <span className={`save-state ${state}`} role="status"><i />{state === 'saved' ? 'All changes saved' : state === 'saving' ? 'Saving…' : 'Could not save'}</span>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="fld"><span className="fld-label">{label}</span>{children}</label>;
}

export function Panel({ title, subtitle, children, className = '', action }: { title: string; subtitle?: string; children: ReactNode; className?: string; action?: ReactNode }) {
  return <section className={`panel ${className}`}><div className="panel-head"><div><h3>{title}</h3>{subtitle && <span>{subtitle}</span>}</div>{action}</div>{children}</section>;
}

export function zoneDetail(zone: string) {
  const now = new Date();
  const time = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(now);
  const offset = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(now)
    .find(part => part.type === 'timeZoneName')?.value.replace('GMT', 'UTC').replace('-', '−') ?? 'UTC';
  const city = zone.split('/').pop()!.replaceAll('_', ' ');
  return { time, offset: offset === 'UTC' ? 'UTC+0' : offset, city };
}


export function ProfileSettings({ identity, workspaces, profile, calendar, openWorkspace, cloud, openMembers }: {
  identity: Identity; workspaces: Workspace[]; profile: { name: string; rename: (name: string) => void };
  calendar: { sunday: boolean; hour12: boolean; setSunday: (value: boolean) => void; setHour12: (value: boolean) => void };
  openWorkspace: (id: string) => void; cloud: boolean; openMembers: () => void;
}) {
  const [preferences, save, state] = usePreferences();
  const [first, ...rest] = profile.name.trim().split(/\s+/);
  const [firstName, setFirstName] = useState(first ?? '');
  const [lastName, setLastName] = useState(rest.join(' '));
  const [image, setImage] = useState(identity.user.image);
  const [email, setEmail] = useState(identity.user.email);
  const [emailNote, setEmailNote] = useState('');
  const [nameState, setNameState] = useState<'saved' | 'saving' | 'error'>('saved');
  const file = useRef<HTMLInputElement>(null);
  const timer = useRef<number>(undefined);
  const zone = preferences?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
  const detail = zoneDetail(zone);
  const adminCount = workspaces.filter(item => item.role === 'admin').length;

  useEffect(() => {
    const full = `${firstName.trim()} ${lastName.trim()}`.trim();
    if (!full || full === profile.name) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setNameState('saving');
      request('/api/auth/update-user', { name: full }).then(() => { profile.rename(full); setNameState('saved'); }).catch(() => setNameState('error'));
    }, 600);
    return () => window.clearTimeout(timer.current);
  }, [firstName, lastName]);

  function update(patch: Partial<Preferences>) { void save(patch); }
  const overall = nameState !== 'saved' ? nameState : state;
  const since = preferences?.memberSince ? new Intl.DateTimeFormat('en', { month: 'short', year: 'numeric' }).format(new Date(preferences.memberSince)) : '';

  return <>
    <PageHeader title="Profile"><SaveState state={overall} /></PageHeader>
    <div className="page-body">
      <section className="profile-hero">
        <div className="hero-avatar">
          {image ? <img src={image} alt="" /> : <Avatar name={profile.name} size={96} plain />}
          <button type="button" aria-label="Change photo" onClick={() => file.current?.click()}><Pencil size={13} color="#fff" strokeWidth={2.4} /></button>
          <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={async event => {
            const chosen = event.target.files?.[0];
            if (!chosen) return;
            setNameState('saving');
            try { const data = await squareImage(chosen); await request('/api/auth/update-user', { image: data }); setImage(data); setNameState('saved'); }
            catch { setNameState('error'); }
          }} />
        </div>
        <div className="hero-text">
          <h2>{profile.name}</h2>
          <div className="hero-meta"><span>{identity.user.email}</span>
            {identity.user.emailVerified && <Pill tone="green" icon={<Check size={11} strokeWidth={3} />}>Verified</Pill>}
            {since && <><span className="dot-sep">•</span><span>Member since {since}</span></>}</div>
        </div>
        {adminCount > 0 && <span className="hero-chip"><WorkspaceMark name={workspaces.find(item => item.role === 'admin')!.name} size={22} />Admin in {adminCount} workspace{adminCount === 1 ? '' : 's'}</span>}
      </section>
      <div className="grid-2 top">
        <div className="stack">
          <Panel title="Personal info" subtitle="How your teammates and agents see you.">
            <div className="two-col">
              <Field label="First name"><input className="input" value={firstName} maxLength={60} onChange={event => setFirstName(event.target.value)} autoComplete="given-name" /></Field>
              <Field label="Last name"><input className="input" value={lastName} maxLength={60} onChange={event => setLastName(event.target.value)} autoComplete="family-name" /></Field>
            </div>
            <Field label="Email"><span className="input-row"><input className="input" type="email" value={email} onChange={event => setEmail(event.target.value)} autoComplete="email" />
              <button type="button" className="btn" disabled={email.trim().toLowerCase() === identity.user.email.toLowerCase()} onClick={async () => {
                setEmailNote('');
                try {
                  await request('/api/auth/change-email', { newEmail: email.trim(), callbackURL: '/?settings=profile' });
                  setEmailNote(`We sent a confirmation link to ${email.trim()}.`);
                } catch (reason) { setEmailNote(reason instanceof Error ? reason.message : 'Could not change your email.'); }
              }}>Change</button></span></Field>
            {emailNote && <p className="field-note" role="status">{emailNote}</p>}
            <Field label="Language"><select className="input select" value={preferences?.locale ?? 'en-US'} onChange={event => update({ locale: event.target.value as Preferences['locale'] })}>
              {languages.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field>
          </Panel>
          <Panel title="Appearance" subtitle="Choose how Postset looks on this device.">
            <div className="themes" role="radiogroup" aria-label="Theme">
              {(['light', 'dark', 'system'] as const).map(theme => <button type="button" role="radio" aria-checked={(preferences?.theme ?? 'light') === theme}
                key={theme} className={`theme theme-${theme}`} onClick={() => update({ theme })}>
                <span className="theme-art"><i /><span><b /><b /></span></span>
                <span className="theme-label"><span className="radio" />{theme[0].toUpperCase() + theme.slice(1)}</span>
              </button>)}
            </div>
          </Panel>
        </div>
        <div className="stack">
          <Panel title="Time & calendar" subtitle="Applies to the calendar, scheduling and the date picker.">
            <Field label="Time zone"><select className="input select" value={zone} onChange={event => update({ timezone: event.target.value })}>
              {zones.map(item => <option key={item}>{item}</option>)}</select></Field>
            <div className="zone-note"><Clock3 size={14} />It’s <b>{detail.time}</b> in {detail.city} · {detail.offset}</div>
            <div className="two-col">
              <Field label="Week starts on"><Segmented label="Week starts on" value={calendar.sunday ? 'sunday' : 'monday'}
                options={[{ value: 'monday', label: 'Monday' }, { value: 'sunday', label: 'Sunday' }]}
                onChange={value => { calendar.setSunday(value === 'sunday'); update({ weekStartsSunday: value === 'sunday' }); }} /></Field>
              <Field label="Time format"><Segmented label="Time format" value={calendar.hour12 ? '12' : '24'}
                options={[{ value: '12', label: '12h' }, { value: '24', label: '24h' }]}
                onChange={value => { calendar.setHour12(value === '12'); update({ hour12: value === '12' }); }} /></Field>
            </div>
          </Panel>
          <Panel title="Your workspaces" subtitle="Where you are a member and your role in each.">
            <div className="ws-list">{workspaces.map(item => <div className="ws-row" key={item.id}>
              <WorkspaceMark name={item.name} image={item.image} />
              <button type="button" className="ws-name tr" onClick={() => openWorkspace(item.id)}>{item.name}</button>
              <Pill>{item.role[0].toUpperCase() + item.role.slice(1)}</Pill>
              <button type="button" className="icon-btn" aria-label={`${item.name} settings`} onClick={() => openWorkspace(item.id)}><MoreHorizontal size={16} /></button>
            </div>)}</div>
          </Panel>
        </div>
      </div>
      <DeleteAccountPanel email={identity.user.email} cloud={cloud} openMembers={openMembers} />
    </div>
  </>;
}
