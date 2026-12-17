import { z } from 'zod';
import { ProviderError, type DirectMessage, type InboxSyncInput } from './provider.ts';

const participant = z.object({ label: z.string().optional(), names: z.record(z.string(), z.string()).optional() });
type Participants = z.infer<typeof participant>;

const progress = z.object({
  conversations: z.string().optional(), thread: z.string().optional(), messages: z.string().optional(),
  participants: participant.optional(),
});

function readProgress(page: string) {
  try { return progress.parse(JSON.parse(page)); }
  catch { throw new ProviderError(false); }
}

export type DirectHistory = {
  conversations(cursor?: string): Promise<{ thread?: { id: string; updatedAt?: Date; participants?: Participants }; next?: string }>;
  messages(thread: string, participants?: Participants, cursor?: string): Promise<{ items: DirectMessage[]; next?: string }>;
};

/** Traverse one message page per claim. Hold the high-water mark until all pages are stored. */
export async function syncDirectHistory(input: InboxSyncInput, history: DirectHistory) {
  const started = new Date();
  const position = input.page ? readProgress(input.page) : undefined;
  const cutoff = input.newest ? new Date(new Date(input.newest).getTime() - 60000) : undefined;
  let thread = position?.thread;
  let participants = position?.participants;
  let nextConversation = position?.conversations;
  if (!thread) {
    const page = await history.conversations(nextConversation);
    nextConversation = page.next;
    if (page.thread && (!cutoff || !page.thread.updatedAt || page.thread.updatedAt >= cutoff)) {
      thread = page.thread.id;
      participants = page.thread.participants;
    }
  }
  const page = thread ? await history.messages(thread, participants, position?.messages) : { items: [] };
  const keepReading = page.next && (!cutoff || !page.items.length || page.items.some(item => item.createdAt >= cutoff));
  const next = keepReading ? JSON.stringify({ conversations: nextConversation, thread, participants, messages: page.next })
    : nextConversation ? JSON.stringify({ conversations: nextConversation }) : undefined;
  return { messages: cutoff ? page.items.filter(item => item.createdAt >= cutoff) : page.items, next, newest: started.toISOString() };
}

export const dmId = (id: string) => 'dm:' + id;
export const providerDmId = (id: string) => id.startsWith('dm:') ? id.slice(3) : id;
