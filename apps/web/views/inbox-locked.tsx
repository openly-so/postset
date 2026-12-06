import { Bot, Lock, MessageSquare, Search, Users } from 'lucide-react';
import { useState } from 'react';
import { request, type Identity, type Workspace } from '../client.ts';
import { NetworkDot } from '../ui.tsx';
import { plans } from '../../../packages/contracts/billing.ts';
import { AccountFilter, RailSlot } from './calendar.tsx';
import { useAccounts } from './social.tsx';

type Go = (page: 'settings', section: string) => void;

// Illustrative conversations shown blurred behind the upgrade card. They are never real data.
const preview: { name: string; provider: string; kind: string; time: string; label: string; text: string; tone: string; unread?: boolean }[] = [
  { name: 'Maya Chen', provider: 'x', kind: 'Comment', time: '2m', label: 'question', text: 'Does the offer apply to annual plans too?', tone: '#fde2d4', unread: true },
  { name: 'Daniel Ortiz', provider: 'linkedin', kind: 'Comment', time: '14m', label: 'lead', text: 'We run 12 client accounts. Do you support agencies?', tone: '#dbe7ff', unread: true },
  { name: 'luna.makes', provider: 'instagram', kind: 'DM', time: '1h', label: 'praise', text: 'Switched last week, loving it so far', tone: '#e6dcff', unread: true },
  { name: 'Sam Rivera', provider: 'bluesky', kind: 'Mention', time: '3h', label: 'complaint', text: 'Scheduled post went out an hour late', tone: '#d9f2e3' },
  { name: 'Priya N.', provider: 'threads', kind: 'Comment', time: '5h', label: 'question', text: 'Can I self-host this on Docker?', tone: '#fde68a' },
  { name: 'Tom Becker', provider: 'x', kind: 'Comment', time: 'Yesterday', label: 'lead', text: 'Pricing for 20 seats?', tone: '#fbcfe8' },
];
const labelText: Record<string, string> = { question: 'Question', lead: 'Lead', praise: 'Praise', complaint: 'Complaint' };
const views = ['All open', 'Assigned to me', 'Unassigned', 'Leads', 'Done'];
const benefits = [
  { icon: MessageSquare, title: 'Reply from one place', text: 'Comments, DMs and mentions from all your accounts.' },
  { icon: Users, title: 'Work as a team', text: 'Assign conversations and see who replied.' },
  { icon: Bot, title: 'Bring your agents', text: 'Let your AI agents draft replies for your team to review.' },
];
const initials = (name: string) => name.replace(/[^A-Za-z ]/g, '').split(' ').filter(Boolean).map(word => word[0]).join('').slice(0, 2).toUpperCase();
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

function Person({ name, provider, tone }: { name: string; provider: string; tone: string }) {
  return <span className="ib-person" style={{ width: 40, height: 40 }}>
    <span className="ib-initials" style={{ background: tone, fontSize: 13 }}>{initials(name)}</span>
    <NetworkDot provider={provider} size={18} ring /></span>;
}

export function InboxLocked({ workspace, identity, go }: { workspace: Workspace; identity: Identity; go: Go }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const accounts = (useAccounts(workspace.id)?.result?.accounts ?? []).filter(account => account.status !== 'disconnected');
  const current = identity.plan?.id ?? null;
  const interval = identity.plan?.interval ?? 'month';
  const pro = plans.pro;
  const admin = identity.organization?.role === 'admin';
  const sample = preview[0];

  async function upgrade() {
    setBusy(true); setError('');
    try {
      if (current) {
        await request('/api/v1/billing/plan', { plan: 'pro', interval });
        location.assign('/?view=inbox');
      } else {
        const result = await request<{ url?: string }>('/api/v1/billing/checkout', { plan: 'pro', interval });
        if (result?.url) location.assign(result.url);
        else setBusy(false);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not change your plan.');
      setBusy(false);
    }
  }

  return <section className="ib ib-locked">
    <RailSlot>
      <div className="ibl-contents" inert>
        <div className="rail-card rail-list ib-views"><span className="rail-title">Views</span>
          {views.map((label, index) => <button type="button" key={label} aria-pressed={index === 0}><span>{label}</span></button>)}</div>
        {accounts.length > 0 && <AccountFilter accounts={accounts} total={accounts.length} hidden={new Set()} counts={new Map()} label="Unread" workspace={workspace.name}
          toggle={() => undefined} renderCount={() => null} />}
      </div>
    </RailSlot>

    <aside className="ib-list card ibl-list">
      <header><h1>Inbox</h1></header>
      <div className="ibl-veil" aria-hidden="true" />
      <div className="ibl-preview" aria-hidden="true" inert>
        <div className="ib-search"><Search size={15} /><input tabIndex={-1} placeholder="Search people, posts, words…" readOnly /></div>
        <div className="ib-rows">
          {preview.map((item, index) => <div key={item.name} className={`ib-row ${index === 0 ? 'chosen' : ''} ${item.unread ? 'unread' : 'ibl-read'}`}>
            <Person name={item.name} provider={item.provider} tone={item.tone} />
            <span className="ib-row-text">
              <span className="ib-row-top"><b>{item.name}</b><small>{item.time}</small></span>
              <span className="ib-snippet">{item.text}</span>
              <span className="ib-row-tags"><span>{item.kind}</span><span className={`ib-label ${item.label}`}>{labelText[item.label]}</span></span>
            </span></div>)}
        </div>
      </div>
    </aside>

    <div className="ib-detail card ibl-detail">
      <div className="ibl-preview" aria-hidden="true" inert>
        <header className="ib-head">
          <Person name={sample.name} provider={sample.provider} tone={sample.tone} />
          <div className="ib-who"><span><b>{sample.name}</b><span className={`ib-label ${sample.label}`}>{labelText[sample.label]}</span></span>
            <small>Comment on X · @mayabuilds · 3 conversations</small></div>
          <span className="page-spacer" />
          <span className="ib-assign">Assigned to me</span>
          <span className="btn btn-dark tall">Mark done</span>
        </header>
        <div className="ib-scroll">
          <article className="ib-post">
            <header><span className="cp-avatar">{workspace.name.slice(0, 1).toUpperCase()}</span>
              <span className="cp-who"><b>{workspace.name}</b><small>Nov 27</small></span><NetworkDot provider="x" size={24} /></header>
            <p>Our biggest offer of the year starts today.{'\n'}Scheduler and social inbox in one place.</p>
            <div className="ibl-media" />
            <footer><span>3 replies in this thread</span></footer>
          </article>
          <div className="ib-thread">
            <div className="ib-msg inbound"><p>Does the offer apply to annual plans too? Thinking of moving our team of 5.</p><small>{sample.name} · 2m</small></div>
            <div className="ib-msg outbound"><p>Yes! It applies to annual plans too, and there are no per-seat fees. Want the link?</p><small>Sent on X</small></div>
          </div>
        </div>
        <div className="ib-reply"><div className="ib-box"><textarea tabIndex={-1} rows={3} readOnly /><div className="ib-tools">
          <span className="chip">Friendlier</span><span className="chip">Shorter</span><span className="chip">Add link</span><span className="chip">Saved replies</span>
          <span className="page-spacer" /><span className="btn btn-accent tall">Send reply</span></div></div></div>
      </div>

      <div className="ibl-overlay">
        <section className="ibl-card" aria-labelledby="ibl-title">
          <div className="ibl-top">
            <span className="ibl-nets" aria-hidden="true">{['x', 'linkedin', 'instagram', 'threads', 'bluesky'].map(provider =>
              <NetworkDot key={provider} provider={provider} size={30} style={{ marginLeft: provider === 'x' ? 0 : -7, boxShadow: '0 0 0 3px #fff' }} />)}</span>
            <span className="ibl-pill"><Lock size={12} strokeWidth={2.4} aria-hidden="true" />Pro and Agency</span>
          </div>
          <div className="ibl-copy">
            <h2 id="ibl-title">Every comment and DM, in one inbox</h2>
            <p>{current
              ? `Social Inbox isn’t included in ${plans[current].title}. Upgrade to reply to your audience without switching apps.`
              : 'Social Inbox isn’t included in the free tier. Start Pro to reply to your audience without switching apps.'}</p>
          </div>
          <ul className="ibl-benefits">{benefits.map(({ icon: Icon, title, text }) => <li key={title}>
            <span className="ibl-icon"><Icon size={16} strokeWidth={2} aria-hidden="true" /></span>
            <span><b>{title}</b><small>{text}</small></span></li>)}</ul>
          <div className="ibl-plan">
            <span className="ibl-plan-main"><small>{current ? `You’re on ${plans[current].title}` : 'You’re on the free tier'}</small>
              <b>Pro · <span className="ibl-price">{money.format(pro[interval])}</span><span className="ibl-per"> / {interval}</span></b></span>
            <span className="ibl-plan-side">{pro.workspaces} workspaces<br />{pro.credits.toLocaleString('en-US')} credits / month</span>
          </div>
          {error && <p className="error" role="alert">{error}</p>}
          {admin ? <div className="ibl-actions">
            <button type="button" className="ibl-upgrade" disabled={busy} onClick={() => void upgrade()}>{busy ? 'Upgrading…' : current ? 'Upgrade to Pro' : 'Start Pro trial'}</button>
            <button type="button" className="ibl-compare" disabled={busy} onClick={() => {
              history.replaceState(null, '', '/?settings=billing&plans=1');
              go('settings', 'Billing');
            }}>Compare plans</button>
          </div> : <p className="ibl-ask">Only an organization Admin can change the plan. Ask an Admin to upgrade to Pro.</p>}
        </section>
      </div>
    </div>
  </section>;
}
