import { Check } from 'lucide-react';
import type { Workspace } from '../client.ts';
import { PageHeader } from '../ui.tsx';
import { usePreferences, type Notifications } from '../preferences.ts';
import { Panel, SaveState } from './profile.tsx';
import { Toggle } from './workspace-general.tsx';
import { disablePush, enablePush, pushSupported } from '../push.ts';
import { useState } from 'react';

const events: { id: keyof Notifications['events']; title: string; text?: string; roles?: Workspace['role'][] }[] = [
  { id: 'approval_requested', title: 'Posts waiting for my approval', text: 'From Editors and agents', roles: ['admin', 'supervisor'] },
  { id: 'publish_failed', title: 'A post failed to publish', text: 'Includes the reason and a retry link' },
  { id: 'inbox_assigned', title: 'New inbox message assigned to me', roles: ['admin', 'supervisor', 'editor'] },
  { id: 'account_reconnect', title: 'An account needs to reconnect', text: 'Before scheduled posts are affected' },
  { id: 'agent_action', title: 'An agent took an action', text: 'Only actions that need review' },
  { id: 'weekly_summary', title: 'Weekly performance summary', text: 'Every Monday at 09:00' },
];
const hours = Array.from({ length: 48 }, (_, index) => `${String(Math.floor(index / 2)).padStart(2, '0')}:${index % 2 ? '30' : '00'}`);

function Box({ checked, label, onChange, disabled }: { checked: boolean; label: string; onChange: (value: boolean) => void; disabled?: boolean }) {
  return <label className="box"><input type="checkbox" checked={checked} disabled={disabled} aria-label={label} onChange={event => onChange(event.target.checked)} />
    <span aria-hidden="true">{checked && <Check size={12} strokeWidth={3.2} />}</span></label>;
}

export function NotificationSettings({ workspace, email }: { workspace: Workspace; email: string }) {
  const [preferences, save, state] = usePreferences();
  const [problem, setProblem] = useState('');
  const settings = preferences?.notifications;
  if (!settings) return <><PageHeader title="Notifications" /><div className="page-body" /></>;
  const update = (next: Notifications) => void save({ notifications: next });
  const shown = events.filter(event => !event.roles || event.roles.includes(workspace.role));
  return <>
    <PageHeader title="Notifications"><SaveState state={state} /></PageHeader>
    <div className="page-body">
      <Panel title="Channels" subtitle="Where Postset can reach you.">
        <div className="two-col">
          <div className="channel"><div><b>Email</b><span>{email}</span></div>
            <Toggle on={settings.channels.email} label="Email notifications" onChange={email => update({ ...settings, channels: { ...settings.channels, email } })} /></div>
          <div className="channel"><div><b>Push</b><span>{pushSupported() ? 'Browser and mobile app' : 'Not supported in this browser'}</span></div>
            <Toggle on={settings.channels.push} label="Push notifications" disabled={!pushSupported()} onChange={async push => {
              setProblem('');
              if (push) {
                try { await enablePush(); } catch (reason) { setProblem(reason instanceof Error ? reason.message : 'Push notifications are blocked.'); return; }
              } else await disablePush().catch(() => {});
              update({ ...settings, channels: { ...settings.channels, push } });
            }} /></div>
        </div>
        {problem && <p className="error" role="alert">{problem}</p>}
      </Panel>
      <Panel title="What you hear about" subtitle="Pick where each notification goes.">
        <div className="matrix" role="table" aria-label="Notification channels per event">
          <div className="matrix-head" role="row"><span role="columnheader" /><span role="columnheader">IN-APP</span><span role="columnheader">EMAIL</span><span role="columnheader">PUSH</span></div>
          {shown.map(event => {
            const value = settings.events[event.id];
            const set = (channel: keyof typeof value) => (checked: boolean) =>
              update({ ...settings, events: { ...settings.events, [event.id]: { ...value, [channel]: checked } } });
            return <div className="matrix-row" role="row" key={event.id}>
              <span role="cell"><b>{event.title}</b>{event.text && <span>{event.text}</span>}</span>
              <span role="cell"><Box checked={value.inApp} label={`${event.title} in app`} onChange={set('inApp')} /></span>
              <span role="cell"><Box checked={value.email} label={`${event.title} by email`} onChange={set('email')} disabled={!settings.channels.email} /></span>
              <span role="cell"><Box checked={value.push} label={`${event.title} by push`} onChange={set('push')} disabled={!settings.channels.push} /></span>
            </div>;
          })}
        </div>
      </Panel>
      <Panel title="Quiet hours" subtitle="Pause push notifications outside working hours."
        action={<Toggle on={settings.quietHours.enabled} label="Quiet hours" onChange={enabled => update({ ...settings, quietHours: { ...settings.quietHours, enabled } })} />}>
        <div className="quiet">
          <select className="input select small" aria-label="Quiet hours start" value={settings.quietHours.from}
            onChange={event => update({ ...settings, quietHours: { ...settings.quietHours, from: event.target.value } })}>{hours.map(hour => <option key={hour}>{hour}</option>)}</select>
          <span>to</span>
          <select className="input select small" aria-label="Quiet hours end" value={settings.quietHours.to}
            onChange={event => update({ ...settings, quietHours: { ...settings.quietHours, to: event.target.value } })}>{hours.map(hour => <option key={hour}>{hour}</option>)}</select>
          <label className="box-label"><Box checked={settings.quietHours.weekends} label="Also on weekends"
            onChange={weekends => update({ ...settings, quietHours: { ...settings.quietHours, weekends } })} />Also on weekends</label>
          <span className="quiet-note">Failed posts always notify</span>
        </div>
      </Panel>
    </div>
  </>;
}
