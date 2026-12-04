import { useEffect, useState } from 'react';
import { request } from '../client.ts';
import { plans, type Plan } from '../../../packages/contracts/billing.ts';

type Billing = {
  subscription: { plan: Plan; interval: 'month' | 'year'; status: string; endsAt: string; trialEnd: string | null } | null;
  credits: number; checkoutAvailable: boolean; sandbox: boolean;
};

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

export function BillingView() {
  const [billing, setBilling] = useState<Billing>();
  const [interval, setInterval] = useState<'month' | 'year'>('month');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    const load = () => request<Billing>('/api/v1/billing').then(value => {
      if (current) { setBilling(value); setError(''); }
    }).catch(reason => { if (current) setError(reason.message); });
    void load();
    const timer = new URLSearchParams(location.search).get('checkout') === 'complete' ? window.setInterval(load, 5000) : undefined;
    return () => { current = false; if (timer) window.clearInterval(timer); };
  }, []);

  async function launch(path: string, value: unknown) {
    setBusy(true);
    setError('');
    try {
      const result = await request<{ url: string }>(path, value);
      location.assign(result.url);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Billing is unavailable.');
      setBusy(false);
    }
  }

  return <div className="fields">
    {error && <p className="error" role="alert">{error}</p>}
    {!billing && !error && <p role="status">Loading billing…</p>}
    {billing && <div className="billing-summary">
      <div><small>Current plan</small><h2>{billing.subscription ? plans[billing.subscription.plan].title : 'Choose a plan'}</h2>
        {billing.subscription && <p>{billing.subscription.status === 'trialing' ? 'Trial ends' : 'Current period ends'} {' '}
          {new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date(billing.subscription.endsAt))}</p>}</div>
      {billing.subscription && <><div><small>Available credits</small><h2>{billing.credits.toLocaleString('en-US')}</h2></div>
        <button className="secondary" disabled={!billing.checkoutAvailable || busy}
          onClick={() => void launch('/api/v1/billing/portal', {})}>Manage billing</button></>}
    </div>}
    {billing && !billing.subscription && <>
      {!billing.checkoutAvailable && <p>Stripe Checkout is unavailable in this deployment.</p>}
      {billing.sandbox && <p>Checkout uses Stripe Sandbox.</p>}
      <div className="billing-toggle" aria-label="Billing period">
        <button className="secondary" aria-pressed={interval === 'month'} onClick={() => setInterval('month')}>Monthly</button>
        <button className="secondary" aria-pressed={interval === 'year'} onClick={() => setInterval('year')}>Yearly</button>
      </div>
      <div className="billing-plans">{(Object.entries(plans) as [Plan, typeof plans[Plan]][]).map(([id, plan]) =>
        <article className="panel fields" key={id}>
          <h2>{plan.title}</h2><p className="plan-price">{money.format(plan[interval])}<small> / {interval}</small></p>
          <ul><li>{plan.workspaces === null ? 'Unlimited workspaces' : `Up to ${plan.workspaces} workspaces`}</li>
            <li>{plan.credits.toLocaleString('en-US')} monthly credits</li>{plan.inbox && <li>Social Inbox</li>}</ul>
          <button className="primary" disabled={!billing.checkoutAvailable || busy} onClick={() => void launch('/api/v1/billing/checkout', { plan: id, interval })}>Start 7-day trial</button>
        </article>)}</div>
    </>}
  </div>;
}
