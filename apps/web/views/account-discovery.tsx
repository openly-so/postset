import { useEffect, useState, type FormEvent } from 'react';
import { request } from '../client.ts';
import { Network } from './social.tsx';

type Data = { provider: string; maximum: number; accounts: { externalId: string; label: string; username?: string }[] };

export function AccountDiscovery({ workspace, discovery, finish, cancel }: { workspace: string; discovery: string; finish: () => void; cancel: () => void }) {
  const [results, setResults] = useState<Data>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const path = `/api/v1/workspaces/${workspace}/accounts/discovery/${discovery}`;

  useEffect(() => {
    let current = true;
    request<Data>(path).then(value => { if (current) setResults(value); })
      .catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, [path]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const accounts = new FormData(event.currentTarget).getAll('account');
    if (!accounts.length) { setError('Choose at least one account.'); return; }
    setBusy(true);
    setError('');
    try { await request(path, { accounts }); finish(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'These accounts could not be connected.'); }
    finally { setBusy(false); }
  }

  return <form className="panel fields" onSubmit={submit}>
    <h3>Choose accounts to connect</h3>
    {error && <p className="error" role="alert">{error}</p>}
    {!results && !error && <p role="status">Finding eligible accounts…</p>}
    {results && <fieldset className="field grant-options"><legend>Available accounts</legend>
      {results.accounts.map(account => <label key={account.externalId} className="check-field">
        <input name="account" value={account.externalId} type={results.maximum === 1 ? 'radio' : 'checkbox'} />
        <Network provider={results.provider} /> {account.label}
        {account.username && <small>@{account.username}</small>}
      </label>)}
    </fieldset>}
    <div className="action-links">
      <button className="secondary" type="button" onClick={cancel}>Cancel</button>
      <button className="primary" disabled={busy || !results}>Connect selected accounts</button>
    </div>
  </form>;
}
