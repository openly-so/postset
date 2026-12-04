import { useEffect, useState, type FormEvent } from 'react';
import { publicEvents, type PublicEvent } from '../../../packages/contracts/webhooks.ts';
import { request, type Workspace } from '../client.ts';

type Endpoint = { id: string; url: string; workspaceId: string | null; events: PublicEvent[]; disabledAt: string | null };
type Delivery = { id: string; type: string; status: string; statusCode: number | null; attempts: number };
type Action = { endpoint: Endpoint; method: 'disable' | 'rotate-secret' };

export function WebhookSettings({ workspaces }: { workspaces: Workspace[] }) {
  const [endpoints, setEndpoints] = useState<Endpoint[]>();
  const [deliveries, setDeliveries] = useState<Delivery[]>();
  const [selected, setSelected] = useState<string>();
  const [secret, setSecret] = useState('');
  const [confirmation, setConfirmation] = useState<Action>();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let current = true;
    request<{ endpoints: Endpoint[] }>('/api/v1/webhooks')
      .then(result => { if (current) setEndpoints(result.endpoints); })
      .catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, [revision]);

  useEffect(() => {
    if (!selected) return;
    let current = true;
    request<{ deliveries: Delivery[] }>(`/api/v1/webhooks/${selected}/deliveries`)
      .then(result => { if (current) setDeliveries(result.deliveries); })
      .catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, [selected, revision]);

  async function act(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await operation();
      setRevision(value => value + 1);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'The webhook could not be updated.'); }
    finally { setBusy(false); }
  }
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const events = data.getAll('event');
    if (!events.length) { setError('Select at least one event.'); return; }
    void act(async () => {
      const result = await request<Endpoint & { secret: string }>('/api/v1/webhooks', {
        url: data.get('url'), workspaceId: data.get('workspace') || null, events,
      });
      setSecret(result.secret);
      setAdding(false);
    });
  }

  return <div className="fields">
    {error && <p className="error" role="alert">{error}</p>}
    {secret && <section className="panel fields" aria-label="Webhook signing secret">
      <label className="field">Copy the signing secret <input value={secret} readOnly onFocus={event => event.currentTarget.select()} /></label>
      <button className="secondary" onClick={() => setSecret('')}>Done</button>
    </section>}
    {!endpoints && !error && <p role="status">Loading webhooks…</p>}
    {endpoints?.length === 0 && <p>No webhooks are configured.</p>}
    {endpoints?.map(endpoint => <div key={endpoint.id} className="account-row">
      <div><strong>{new URL(endpoint.url).hostname}</strong>
        <p>{endpoint.workspaceId ? workspaces.find(space => space.id === endpoint.workspaceId)?.name ?? 'Workspace' : 'All workspaces'}
          {' · '}{endpoint.disabledAt ? 'Disabled' : 'Active'}</p></div>
      <button className="secondary" onClick={() => {
        setDeliveries(undefined); setSelected(selected === endpoint.id ? undefined : endpoint.id);
      }}>{selected === endpoint.id ? 'Hide deliveries' : 'View deliveries'}</button>
      {!endpoint.disabledAt && <div className="action-links">
        <button className="secondary" onClick={() => setConfirmation({ endpoint, method: 'rotate-secret' })}>Rotate secret</button>
        <button className="secondary" onClick={() => setConfirmation({ endpoint, method: 'disable' })}>Disable</button>
      </div>}
    </div>)}
    {confirmation && <section className="panel fields" aria-label="Confirm webhook change">
      <p>{confirmation.method === 'disable' ? 'Disable future deliveries to this endpoint?' : 'Replace the signing secret for future deliveries? Update the receiver after rotation.'}</p>
      <div className="action-links">
        <button className="secondary" onClick={() => setConfirmation(undefined)}>Cancel</button>
        <button className="primary" disabled={busy} onClick={() => void act(async () => {
          const result = await request<{ secret?: string }>(`/api/v1/webhooks/${confirmation.endpoint.id}/${confirmation.method}`, {});
          if (result?.secret) setSecret(result.secret);
          setConfirmation(undefined);
        })}>{confirmation.method === 'disable' ? 'Disable webhook' : 'Rotate signing secret'}</button>
      </div>
    </section>}
    {selected && <section className="panel fields" aria-label="Webhook deliveries">
      <h3>Recent deliveries</h3>
      {deliveries?.length === 0 && <p>No deliveries for this endpoint.</p>}
      {deliveries?.map(delivery => <div key={delivery.id} className="account-row">
        <div><strong>{delivery.type}</strong><p>{delivery.status} · {delivery.attempts} attempts{delivery.statusCode ? ` · HTTP ${delivery.statusCode}` : ''}</p></div>
        {delivery.status === 'failed' && <button className="secondary" disabled={busy} onClick={() => void act(async () => {
          await request(`/api/v1/webhooks/deliveries/${delivery.id}/retry`, {});
        })}>Retry delivery</button>}
      </div>)}
    </section>}
    {adding ? <form className="panel fields" onSubmit={create}>
      <label className="field">Destination URL <input type="url" name="url" placeholder="https://receiver.example/events" maxLength={2048} required /></label>
      <label className="field">Workspace <select name="workspace"><option value="">All workspaces</option>
        {workspaces.filter(space => space.status === 'active').map(space => <option value={space.id} key={space.id}>{space.name}</option>)}</select></label>
      <fieldset className="field grant-options"><legend>Events</legend>
        {publicEvents.map(event => <label key={event} className="check-field"><input name="event" type="checkbox" value={event} />{event}</label>)}
      </fieldset>
      <div className="action-links"><button className="secondary" type="button" onClick={() => setAdding(false)}>Cancel</button>
        <button className="primary" disabled={busy}>Create webhook</button></div>
    </form> : <div><button className="primary" onClick={() => { setError(''); setAdding(true); }}>Create webhook</button></div>}
  </div>;
}
