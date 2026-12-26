import type { Publication } from './publications.tsx';

type Post = Pick<Publication, 'status' | 'scheduledAt'>;
const day = 86_400_000;
/** How long a failed post stays under "Needs attention" before it moves to Sent. */
const attentionWindow = 14 * day;

export function splitQueue<T extends Post>(posts: T[], now: Date) {
  const queued: T[] = [];
  const attention: T[] = [];
  const sent: T[] = [];
  for (const post of posts) {
    if (post.status === 'scheduled' || post.status === 'pending_approval' || post.status === 'publishing') queued.push(post);
    else if (post.status === 'published' || post.status === 'partially_published') sent.push(post);
    else if (post.status === 'failed' || post.status === 'outcome_unknown') {
      (now.getTime() - Date.parse(post.scheduledAt) <= attentionWindow ? attention : sent).push(post);
    }
  }
  const earliest = (a: T, b: T) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt);
  const latest = (a: T, b: T) => earliest(b, a);
  return { queued: queued.sort(earliest), attention: attention.sort(latest), sent: sent.sort(latest) };
}

export function groupByDay<T extends Post>(posts: T[], dayOf: (scheduledAt: string) => string) {
  const groups = new Map<string, T[]>();
  for (const post of posts) {
    const key = dayOf(post.scheduledAt);
    const group = groups.get(key);
    if (group) group.push(post);
    else groups.set(key, [post]);
  }
  return Array.from(groups, ([key, grouped]) => ({ key, posts: grouped }));
}

/** Names a YYYY-MM-DD day relative to another. Both are calendar days, so the math stays in UTC. */
export function dayLabel(key: string, todayKey: string) {
  const date = new Date(key + 'T00:00:00Z');
  const offset = (date.getTime() - Date.parse(todayKey + 'T00:00:00Z')) / day;
  const text = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric',
    year: key.slice(0, 4) === todayKey.slice(0, 4) ? undefined : 'numeric',
  }).format(date);
  const near = offset === 0 ? 'Today' : offset === 1 ? 'Tomorrow' : offset === -1 ? 'Yesterday' : '';
  return near ? `${near} · ${text}` : text;
}
