import { useState, type FormEvent } from 'react';
import type { z } from 'zod';
import type { reconcileInput } from '../../../packages/contracts/publishing.ts';

export function ReconcileForm({ busy, save }: { busy: boolean; save: (result: z.infer<typeof reconcileInput>) => void }) {
  const [outcome, setOutcome] = useState<'published' | 'absent'>('published');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const reason = String(data.get('reason') ?? '').trim();
    if (outcome === 'published') save({ outcome, reason, externalId: String(data.get('publication') ?? '').trim() });
    else save({ outcome, reason });
  }
  return <details className="reconcile">
    <summary>Record verified outcome</summary>
    <form className="fields" onSubmit={submit}>
      <label className="field">Provider outcome <select value={outcome}
        onChange={event => setOutcome(event.target.value === 'published' ? 'published' : 'absent')}>
        <option value="published">Publication found</option><option value="absent">Confirmed absent</option>
      </select></label>
      {outcome === 'published' && <label className="field">Provider publication ID <input name="publication"
        pattern="[A-Za-z0-9._:\\-]{1,250}" maxLength={250} required /></label>}
      <label className="field">What did you verify? <textarea name="reason" minLength={8} maxLength={500} required rows={2} /></label>
      <button className="secondary" disabled={busy}>Save outcome</button>
    </form>
  </details>;
}
