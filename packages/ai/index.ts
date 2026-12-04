import { z } from 'zod';
import type { Config } from '../config/index.ts';

const completion = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().trim().min(1).max(20000) }) })).min(1),
});

export class RewriteError extends Error {
  constructor(public retryable: boolean) {
    super('Could not rewrite this draft');
  }
}

export async function rewriteDraft(config: NonNullable<Config['ai']>, content: string, send = fetch) {
  const base = new URL(config.AI_BASE_URL);
  base.pathname = base.pathname.replace(/\/$/, '') + '/chat/completions';
  async function complete(model: string) {
    let result: Response;
    try {
      result = await send(base, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${config.AI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: 'Rewrite this social media draft for clarity. Preserve meaning, language and factual claims. Return only the revised draft.' },
            { role: 'user', content },
          ],
        }),
      });
    } catch (error) {
      const retryable = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new RewriteError(retryable);
    }
    if (!result.ok) throw new RewriteError(result.status === 408 || result.status === 429 || result.status >= 500);
    const parsed = completion.safeParse(await result.json().catch(() => undefined));
    if (!parsed.success) throw new RewriteError(false);
    return parsed.data.choices[0].message.content;
  }

  try {
    return await complete(config.AI_MODEL);
  } catch (error) {
    if (!(error instanceof RewriteError) || !error.retryable || !config.BACKUP_AI_MODEL || config.BACKUP_AI_MODEL === config.AI_MODEL) throw error;
    return complete(config.BACKUP_AI_MODEL);
  }
}
