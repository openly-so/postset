import { Check, Copyright, Download, FileText, Inbox, Info, LayoutGrid, X } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { request } from '../client.ts';
import { PageHeader } from '../ui.tsx';
import { plans, type Interval, type Plan } from '../../../packages/contracts/billing.ts';
import { Modal } from './dashboard.tsx';
import { DialogHead } from './members.tsx';

type Billing = {
  subscription: {
    plan: Plan; interval: Interval; status: string; startsAt: string; endsAt: string; trialStart: string | null; trialEnd: string | null;
    cancelAtPeriodEnd: boolean; amount: number;
  } | null;
  credits: number; checkoutAvailable: boolean; sandbox: boolean; customer: boolean; stripeUnavailable: boolean;
  usage: { credits: { available: number; granted: number }; workspaces: { used: number; limit: number | null }; inbox: boolean };
  account: { email: string | null; card: { brand: string; last4: string; expMonth: number; expYear: number } | null } | null;
  invoices: { id: string; number: string | null; date: string; amount: number; currency: string; status: string | null; plan: Plan | null; interval: Interval | null; pdf: string | null; url: string | null }[];
};
type Dialog = 'plans' | 'cancel' | 'email' | null;

const order: Plan[] = ['starter', 'pro', 'agency'];
const whole = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const cents = (amount: number, currency = 'usd') => new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase() }).format(amount / 100);
const day = (value: string | Date) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(value));
const short = (value: string | Date) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(value));
const ordinal = (value: number) => value + (value % 10 === 1 && value !== 11 ? 'st' : value % 10 === 2 && value !== 12 ? 'nd' : value % 10 === 3 && value !== 13 ? 'rd' : 'th');
const period = (interval: Interval) => interval === 'year' ? 'Annual' : 'Monthly';

function features(plan: Plan) {
  const item = plans[plan];
  return [
    { text: item.workspaces === null ? 'Unlimited workspaces' : `${item.workspaces} workspaces`, on: true },
    { text: `${item.credits.toLocaleString('en-US')} credits / month`, on: true },
    { text: 'Social Inbox', on: item.inbox },
  ];
}

function Feature({ text, on }: { text: string; on: boolean }) {
  return <li className={on ? '' : 'off'}><span className="bl-tick">{on ? <Check size={11} strokeWidth={3} /> : <X size={11} strokeWidth={3} />}</span>{text}</li>;
}

function Card({ brand, last4 }: { brand: string; last4: string }) {
  return <span className="bl-card-line"><span className="bl-brand">{brand === 'visa' ? 'VISA' : brand.toUpperCase().slice(0, 4)}</span>
    {brand === 'visa' ? 'Visa' : brand.charAt(0).toUpperCase() + brand.slice(1)} ending in {last4}</span>;
}

function Meter({ value, total, tone }: { value: number; total: number; tone: 'accent' | 'dark' }) {
  return <span className="bl-meter"><span className={tone} style={{ width: `${total ? Math.min(100, Math.round(value / total * 100)) : 0}%` }} /></span>;
}

function Tile({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return <div className="bl-tile"><header><span className="bl-icon">{icon}</span><b>{title}</b></header>{children}</div>;
}

export function BillingView() {
  const [billing, setBilling] = useState<Billing>();
  const [revision, setRevision] = useState(0);
  const [dialog, setDialog] = useState<Dialog>(() => new URLSearchParams(location.search).has('plans') ? 'plans' : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (!params.has('plans')) return;
    params.delete('plans');
    history.replaceState(null, '', `${location.pathname}${params.size ? `?${params}` : ''}`);
  }, []);
  useEffect(() => {
    let current = true;
    const load = () => request<Billing>('/api/v1/billing').then(value => {
      if (current) { setBilling(value); setError(''); }
    }).catch(reason => { if (current) setError(reason.message); });
    void load();
    const timer = new URLSearchParams(location.search).get('checkout') === 'complete' ? window.setInterval(load, 5000) : undefined;
    return () => { current = false; if (timer) window.clearInterval(timer); };
  }, [revision]);

  async function act(path: string, value: unknown, redirect = false) {
    setBusy(true); setError('');
    try {
      const result = await request<{ url?: string } | undefined>(path, value);
      if (redirect && result?.url) { location.assign(result.url); return true; }
      setRevision(revision + 1);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Billing is unavailable.');
      return false;
    } finally { if (!redirect) setBusy(false); }
  }

  const header = <PageHeader title="Billing" />;
  if (!billing) return <>{header}<div className="page-body">{error ? <p className="error" role="alert">{error}</p> : <p role="status">Loading billing…</p>}</div></>;
  const subscription = billing.subscription;
  const trial = subscription?.status === 'trialing' && subscription.trialEnd ? subscription : null;
  const card = billing.account?.card;
  const live = billing.checkoutAvailable;
  const daysLeft = trial ? Math.max(0, Math.ceil((new Date(trial.trialEnd!).getTime() - Date.now()) / 86400000)) : 0;
  const trialDays = trial?.trialStart ? Math.max(1, Math.round((new Date(trial.trialEnd!).getTime() - new Date(trial.trialStart).getTime()) / 86400000)) : 7;
  const workspaces = billing.usage.workspaces;
  const credits = billing.usage.credits;
  const planName = subscription ? plans[subscription.plan].title : '';

  return <>{header}<div className="page-body bl-page">
    {error && <p className="error" role="alert">{error}</p>}
    {billing.sandbox && <p className="bl-note"><Info size={14} />Checkout uses Stripe’s test mode. No real charges are made.</p>}
    {!live && <p className="bl-note"><Info size={14} />Stripe isn’t configured on this server, so plans can’t be changed here.</p>}

    <section className="bl-panel bl-plan">
      <div className="bl-plan-main">
        <div className="bl-tags"><span className="eyebrow">Current plan</span>
          {trial && <span className="pill pill-orange">Free trial</span>}
          {subscription && <span className="pill">{period(subscription.interval)}</span>}
          {subscription?.cancelAtPeriodEnd && <span className="pill pill-red">Ends {short(subscription.endsAt)}</span>}</div>
        {subscription ? <>
          <h2 className="bl-plan-name">{planName}<span><b>{whole.format(subscription.amount / 100)}</b> / {subscription.interval}{trial ? ' after trial' : ''}</span></h2>
          <ul className="bl-features">{features(subscription.plan).filter(item => item.on).map(item => <Feature key={item.text} {...item} />)}</ul>
          <div className="bl-actions">
            <button type="button" className="btn btn-lg btn-accent" disabled={!live || busy} onClick={() => setDialog('plans')}>Change plan</button>
            {subscription.cancelAtPeriodEnd
              ? <button type="button" className="btn btn-lg" disabled={!live || busy} onClick={() => void act('/api/v1/billing/cancel', { cancel: false })}>Keep {trial ? 'trial' : 'plan'}</button>
              : <button type="button" className="btn btn-lg" disabled={!live || busy} onClick={() => setDialog('cancel')}>Cancel {trial ? 'trial' : 'plan'}</button>}
          </div>
        </> : <>
          <h2 className="bl-plan-name">No plan yet</h2>
          <p className="bl-muted">Every plan starts with a 7-day free trial. You won’t be charged until it ends.</p>
          <div className="bl-actions"><button type="button" className="btn btn-lg btn-accent" disabled={!live || busy} onClick={() => setDialog('plans')}>Choose a plan</button></div>
        </>}
      </div>
      {subscription && <aside className="bl-next">
        {trial ? <>
          <span className="bl-label">Trial</span>
          <b className="bl-big">{daysLeft} day{daysLeft === 1 ? '' : 's'} left</b>
          <span className="bl-segments" aria-hidden="true">{Array.from({ length: trialDays }, (_, index) =>
            <span key={index} className={index < trialDays - daysLeft ? 'on' : ''} />)}</span>
          <span className="bl-muted">{subscription.cancelAtPeriodEnd ? <>Your trial ends on <b>{day(trial.trialEnd!)}</b>. You won’t be charged.</>
            : <>First charge of <b>{cents(subscription.amount)}</b> on <b>{day(trial.trialEnd!)}</b></>}</span>
        </> : <>
          <span className="bl-label">{subscription.cancelAtPeriodEnd ? 'Plan ends' : 'Next invoice'}</span>
          <b className="bl-big">{subscription.cancelAtPeriodEnd ? day(subscription.endsAt) : cents(subscription.amount)}</b>
          <span className="bl-muted">{subscription.cancelAtPeriodEnd ? 'No further charges.' : <>Renews on <b>{day(subscription.endsAt)}</b></>}</span>
        </>}
        {card && <><hr /><Card brand={card.brand} last4={card.last4} /></>}
      </aside>}
    </section>

    <section className="bl-panel">
      <h3 className="bl-title">Usage<span>{subscription ? `${trial ? 'Trial · ' : ''}${short(trial?.trialStart ?? subscription.startsAt)} – ${day(trial?.trialEnd ?? subscription.endsAt)}` : 'Free'}</span></h3>
      <div className="bl-tiles">
        <Tile icon={<Copyright size={15} />} title="Credits">
          <p className="bl-count">{credits.available.toLocaleString('en-US')}<small>/ {credits.granted.toLocaleString('en-US')} left</small></p>
          <Meter value={credits.available} total={credits.granted} tone="accent" />
          <small className="bl-caption">{!subscription ? 'Credits come with a plan' : trial ? `Trial credits · ${plans[subscription.plan].credits.toLocaleString('en-US')} per month once your plan starts`
            : `Resets on ${short(subscription.interval === 'year' ? nextMonth(subscription.startsAt) : subscription.endsAt)}`}</small>
        </Tile>
        <Tile icon={<LayoutGrid size={15} />} title="Workspaces">
          <p className="bl-count">{workspaces.used}<small>{workspaces.limit === null ? ' · unlimited' : `/ ${workspaces.limit}`}</small></p>
          {workspaces.limit !== null && <Meter value={workspaces.used} total={workspaces.limit} tone="dark" />}
          <small className="bl-caption">{workspaces.limit === null ? `Unlimited on ${planName}` : `${Math.max(0, workspaces.limit - workspaces.used)} left on ${planName || 'the free tier'}`}</small>
        </Tile>
        <Tile icon={<Inbox size={15} />} title="Social Inbox">
          <p className="bl-count bl-word">{billing.usage.inbox ? 'Included' : 'Not included'}</p>
          <span className={`pill ${billing.usage.inbox ? 'pill-green' : ''} bl-inline`}>Available on Pro and Agency</span>
        </Tile>
      </div>
      <p className="bl-hint"><Info size={14} />Credits are used when you publish. They reset each billing cycle and unused credits don’t roll over. Credits and workspaces are separate limits.</p>
    </section>

    {billing.customer && <div className="bl-split">
      <section className="bl-panel">
        <h3 className="bl-title stack">Payment method{subscription && <span>Charged on the {ordinal(new Date(trial?.trialEnd ?? subscription.endsAt).getDate())} of each {subscription.interval}.</span>}</h3>
        {billing.stripeUnavailable ? <p className="bl-muted">Stripe didn’t respond. Card and invoices will show when it’s back.</p> : <>
          <div className="bl-method">
            {card ? <><span className="bl-brand big">{card.brand === 'visa' ? 'VISA' : card.brand.toUpperCase().slice(0, 4)}</span>
              <span><b>{card.brand === 'visa' ? 'Visa' : card.brand.charAt(0).toUpperCase() + card.brand.slice(1)} ending in {card.last4}</b>
                <small>Expires {String(card.expMonth).padStart(2, '0')}/{String(card.expYear).slice(-2)}</small></span></>
              : <span><b>No card on file</b><small>Add one before your next invoice.</small></span>}
            <span className="page-spacer" />
            <button type="button" className="btn" disabled={busy} onClick={() => void act('/api/v1/billing/payment-method', {}, true)}>{card ? 'Update' : 'Add card'}</button>
          </div>
          <p className="bl-email"><span>Invoices sent to</span><b>{billing.account?.email ?? 'No email set'}</b><span className="page-spacer" />
            <button type="button" className="ib-link" onClick={() => setDialog('email')}>Edit</button></p>
        </>}
      </section>
      <section className="bl-panel">
        <h3 className="bl-title">Invoices{billing.invoices.length > 0 && <><span className="page-spacer" />
          <button type="button" className="ib-link" disabled={busy} onClick={() => void act('/api/v1/billing/portal', {}, true)}>View all</button></>}</h3>
        {billing.invoices.length ? <ul className="bl-invoices">{billing.invoices.slice(0, 4).map(invoice => <li key={invoice.id}>
          <span><b>{day(invoice.date)}</b><small>{[invoice.number, invoice.plan && plans[invoice.plan].title, invoice.interval && period(invoice.interval)].filter(Boolean).join(' · ')}</small></span>
          <b className="bl-amount">{cents(invoice.amount, invoice.currency)}</b>
          <span className={`pill ${invoice.status === 'paid' ? 'pill-green' : invoice.status === 'open' ? 'pill-orange' : ''} bl-status`}>{invoice.status === 'paid' ? 'Paid' : invoice.status === 'open' ? 'Due' : invoice.status === 'void' ? 'Void' : 'Unpaid'}</span>
          {invoice.pdf || invoice.url ? <a className="sq-btn" href={invoice.pdf ?? invoice.url!} target="_blank" rel="noreferrer" aria-label={`Download invoice from ${day(invoice.date)}`}><Download size={15} /></a> : <span className="sq-btn" />}
        </li>)}</ul> : <div className="bl-empty"><span className="bl-icon big"><FileText size={18} /></span><b>No invoices yet</b>
          {subscription && !subscription.cancelAtPeriodEnd && <small>Your first invoice arrives on {day(trial?.trialEnd ?? subscription.endsAt)}.</small>}</div>}
      </section>
    </div>}

    {dialog === 'plans' && <PlanDialog current={subscription} close={() => setDialog(null)} busy={busy} choose={async (plan, interval) => {
      if (subscription) { if (await act('/api/v1/billing/plan', { plan, interval })) setDialog(null); }
      else await act('/api/v1/billing/checkout', { plan, interval }, true);
    }} />}
    {dialog === 'cancel' && subscription && <Modal onClose={() => setDialog(null)} className="iv-modal">
      <DialogHead title={trial ? 'Cancel trial?' : `Cancel ${planName}?`} subtitle={trial
        ? `You won’t be charged. Publishing stops on ${day(trial.trialEnd!)}.`
        : `You keep ${planName} until ${day(subscription.endsAt)}. After that, scheduled posts stop publishing.`} close={() => setDialog(null)} />
      <div className="ws-body bl-cancel"><p>Your posts, accounts and team stay in Postset. You can pick a plan again any time.</p></div>
      <footer className="iv-foot"><span className="page-spacer" />
        <button type="button" className="btn btn-lg" onClick={() => setDialog(null)}>Keep {trial ? 'trial' : 'plan'}</button>
        <button type="button" className="btn btn-lg btn-danger" disabled={busy} onClick={async () => {
          if (await act('/api/v1/billing/cancel', { cancel: true })) setDialog(null);
        }}>{busy ? 'Cancelling…' : `Cancel ${trial ? 'trial' : 'plan'}`}</button></footer>
    </Modal>}
    {dialog === 'email' && <EmailDialog value={billing.account?.email ?? ''} busy={busy} close={() => setDialog(null)} save={async email => {
      if (await act('/api/v1/billing/email', { email })) setDialog(null);
    }} />}
  </div></>;
}

function nextMonth(value: string) {
  const start = new Date(value);
  const now = new Date();
  const next = new Date(start);
  while (next <= now) next.setUTCMonth(next.getUTCMonth() + 1);
  return next;
}

function EmailDialog({ value, busy, close, save }: { value: string; busy: boolean; close: () => void; save: (email: string) => void }) {
  const [email, setEmail] = useState(value);
  return <Modal onClose={close} className="iv-modal">
    <DialogHead title="Invoice email" subtitle="Receipts and invoices go to this address." close={close} />
    <form onSubmit={(event: FormEvent) => { event.preventDefault(); save(email.trim()); }}>
      <div className="ws-body"><label className="iv-field ws-name"><b>Email</b>
        <input className="input" type="email" required maxLength={320} value={email} autoFocus onChange={event => setEmail(event.target.value)} placeholder="billing@company.com" /></label></div>
      <footer className="iv-foot"><span className="page-spacer" />
        <button type="button" className="btn btn-lg" onClick={close}>Cancel</button>
        <button className="btn btn-lg btn-accent" disabled={busy || !email.trim() || email.trim() === value}>{busy ? 'Saving…' : 'Save'}</button></footer>
    </form>
  </Modal>;
}

function PlanDialog({ current, busy, close, choose }: {
  current: Billing['subscription']; busy: boolean; close: () => void; choose: (plan: Plan, interval: Interval) => void;
}) {
  const [interval, setInterval] = useState<Interval>(current?.interval ?? 'year');
  const trial = current?.status === 'trialing';
  return <Modal onClose={close} className="iv-modal bl-plans-modal">
    <header className="iv-head"><div><h2 id="modal-heading">{current ? 'Change plan' : 'Choose a plan'}</h2>
      <p>{interval === 'year' ? 'Pay yearly and get 12 months for the price of 10. Prices in USD.' : 'Billed monthly. Cancel any time. Prices in USD.'}</p></div>
      <span className="bl-period" role="group" aria-label="Billing period">
        <button type="button" aria-pressed={interval === 'month'} onClick={() => setInterval('month')}>Monthly</button>
        <button type="button" aria-pressed={interval === 'year'} onClick={() => setInterval('year')}>Annual<span className="pill pill-green">2 months free</span></button></span>
      <button type="button" className="sq-btn" aria-label="Close dialog" onClick={close}><X size={16} /></button></header>
    <div className="bl-plan-grid">{order.map(id => {
      const plan = plans[id];
      const mine = current?.plan === id;
      const same = mine && current?.interval === interval;
      const rank = current ? order.indexOf(id) - order.indexOf(current.plan) : 0;
      const label = !current ? 'Start free trial' : same ? 'Current plan' : mine ? `Switch to ${interval === 'year' ? 'annual' : 'monthly'}` : rank > 0 ? `Upgrade to ${plan.title}` : `Switch to ${plan.title}`;
      return <article key={id} className={`bl-option ${mine ? 'mine' : ''}`}>
        <h3>{plan.title}{mine && <span className="pill pill-orange">{trial ? 'Your trial' : 'Your plan'}</span>}</h3>
        <p className="bl-price"><b>{whole.format(plan[interval])}</b> / {interval}</p>
        <p className="bl-sub">{interval === 'year' ? <>{cents(plan.year * 100 / 12)}/mo · <s>{whole.format(plan.month * 12)}</s> <em>Save {whole.format(plan.month * 12 - plan.year)}</em></>
          : <>{whole.format(plan.month * 12)} a year billed monthly</>}</p>
        <ul className="bl-features column">{features(id).map(item => <Feature key={item.text} {...item} />)}</ul>
        <button type="button" className={`btn btn-lg ${mine && !same ? 'btn-dark' : ''}`} disabled={busy || same} onClick={() => choose(id, interval)}>{label}</button>
      </article>;
    })}</div>
  </Modal>;
}
