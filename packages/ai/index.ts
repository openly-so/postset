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

export const rewriteStyles = {
  clarity: 'Rewrite this social media draft for clarity. Preserve meaning, language and factual claims. Return only the revised draft.',
  shorter: 'Shorten this social media draft by about a third. Preserve meaning, language and factual claims. Return only the revised draft.',
  hashtags: 'Add two to four relevant hashtags at the end of this social media draft, in its language. Leave the rest of the text unchanged. Return only the revised draft.',
  thread: 'Split this social media draft into a thread of short posts, each under 280 characters, separated by a blank line. Preserve meaning, language and factual claims. Return only the thread.',
} as const;
export type RewriteStyle = keyof typeof rewriteStyles;

/** Sends one system and one user message, retrying once on the backup model when the failure is transient. */
async function chat(config: NonNullable<Config['ai']>, system: string, content: string, send = fetch) {
  const base = new URL(config.AI_BASE_URL);
  base.pathname = base.pathname.replace(/\/$/, '') + '/chat/completions';
  async function complete(model: string) {
    let result: Response;
    try {
      result = await send(base, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${config.AI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content }] }),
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

export async function rewriteDraft(config: NonNullable<Config['ai']>, content: string, send = fetch, style: RewriteStyle = 'clarity') {
  return chat(config, rewriteStyles[style], content, send);
}

const labels = ['question', 'lead', 'praise', 'complaint'] as const;
export type ReplyContext = {
  workspace: string; provider: string | null; post: string | null; style: 'draft' | 'friendlier' | 'shorter'; text?: string;
  messages: { direction: 'inbound' | 'outbound'; author: string; text: string }[];
};

/**
 * Drafts a reply for an Inbox conversation and, for a fresh draft, classifies the latest message.
 * The model answers in JSON; anything else is used as the reply text.
 */
export async function suggestReply(config: NonNullable<Config['ai']>, context: ReplyContext, send = fetch) {
  const transcript = context.messages.map(message => `${message.direction === 'inbound' ? message.author : `${context.workspace} (us)`}: ${message.text}`).join('\n');
  const task = context.style === 'draft'
    ? `Write the next reply from ${context.workspace} to the latest message. Answer only what you can support from the conversation and our post; never invent prices, dates or links. Use [LINK] where a link belongs. Match the language of the latest message. Keep it under 280 characters when possible.`
    : `Rewrite our reply so it is ${context.style === 'friendlier' ? 'warmer and friendlier' : 'about a third shorter'}. Keep its facts and language.`;
  const system = `You help a social media team reply to their audience on ${context.provider ?? 'social media'}. ${task}
Respond with JSON only: {"reply": string${context.style === 'draft' ? ', "label": one of "question", "lead", "praise", "complaint" or null' : ''}}.`;
  const content = [context.post ? `Our post:\n${context.post}` : '', `Conversation:\n${transcript}`, context.text ? `Our reply so far:\n${context.text}` : '']
    .filter(Boolean).join('\n\n');
  const answer = await chat(config, system, content, send);
  const json = answer.match(/\{[\s\S]*\}/)?.[0];
  try {
    const parsed = z.object({ reply: z.string().trim().min(1).max(2000), label: z.enum(labels).nullable().optional() }).parse(JSON.parse(json ?? ''));
    return { reply: parsed.reply, label: parsed.label ?? null };
  } catch {
    return { reply: answer.slice(0, 2000), label: null };
  }
}
