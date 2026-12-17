import { and, asc, count, desc, eq, gte, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Vault } from '../auth/secrets.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import {
  inboxThreads, notifications, organizationMemberships, postTargets, posts, pushSubscriptions, socialAccounts, userPreferences, users, workspaceMemberships, workspaces,
  type NotificationPreferences,
} from '../database/schema.ts';
import { queueEmail } from '../email/index.ts';
import type { WeeklyMail } from '../email/templates.ts';
import { agentActivity } from './activity.ts';
import { workspaceAnalytics } from './analytics.ts';
import { onlyHuman } from './access.ts';
import { AppError, type Human } from './identity.ts';
import { defaultNotifications, notificationEvents } from './preferences.ts';

type Store = Database | DatabaseTransaction;
export type NotificationEvent = typeof notificationEvents[number];
export type Notice = { event: NotificationEvent; key: string; title: string; body: string; path: string; workspaceId: string | null };

const preferencesFor = async (db: Store, userIds: string[]) => {
  const rows = userIds.length ? await db.select({ userId: userPreferences.userId, notifications: userPreferences.notifications, timezone: userPreferences.timezone })
    .from(userPreferences).where(inArray(userPreferences.userId, userIds)) : [];
  return new Map(rows.map(row => [row.userId, row]));
};

/**
 * Records a notice for each person, on the channels they keep on for that event. Nothing is stored for someone who turned the event off
 * everywhere, and the same key is never stored twice for one person.
 */
export async function notify(db: Store, userIds: string[], notice: Notice) {
  const unique = [...new Set(userIds)];
  const preferences = await preferencesFor(db, unique);
  const rows = unique.flatMap(userId => {
    const settings: NotificationPreferences = preferences.get(userId)?.notifications ?? defaultNotifications;
    const event = settings.events[notice.event] ?? defaultNotifications.events[notice.event];
    const push = settings.channels.push && event.push;
    const email = settings.channels.email && event.email;
    if (!event.inApp && !push && !email) return [];
    return [{ userId, workspaceId: notice.workspaceId, event: notice.event, key: notice.key, title: notice.title.slice(0, 200), body: notice.body.slice(0, 600),
      url: notice.path, inApp: event.inApp, push: push ? 'pending' as const : 'none' as const, email: email ? 'pending' as const : 'none' as const }];
  });
  if (rows.length) await db.insert(notifications).values(rows).onConflictDoNothing();
  return rows.length;
}

/** People who manage a workspace: organization Admins and the workspace's Supervisors. */
export async function workspaceManagers(db: Store, workspaceId: string, roles: ('supervisor' | 'editor')[] = ['supervisor']) {
  const [space] = await db.select({ organizationId: workspaces.organizationId }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!space) return [];
  const [admins, members] = await Promise.all([
    db.select({ id: organizationMemberships.userId }).from(organizationMemberships)
      .where(and(eq(organizationMemberships.organizationId, space.organizationId), eq(organizationMemberships.role, 'admin'))),
    db.select({ id: workspaceMemberships.userId }).from(workspaceMemberships)
      .where(and(eq(workspaceMemberships.workspaceId, workspaceId), inArray(workspaceMemberships.role, roles))),
  ]);
  return [...new Set([...admins, ...members].map(row => row.id))];
}

export async function listNotifications(db: Database, human: Human) {
  onlyHuman(human);
  const [items, [unread]] = await Promise.all([
    db.select({ id: notifications.id, event: notifications.event, title: notifications.title, body: notifications.body, url: notifications.url,
      workspaceId: notifications.workspaceId, createdAt: notifications.createdAt, readAt: notifications.readAt })
      .from(notifications).where(and(eq(notifications.userId, human.id), eq(notifications.inApp, true)))
      .orderBy(desc(notifications.createdAt)).limit(30),
    db.select({ total: count() }).from(notifications).where(and(eq(notifications.userId, human.id), eq(notifications.inApp, true), isNull(notifications.readAt))),
  ]);
  return { notifications: items, unread: unread?.total ?? 0 };
}

export const readInput = z.object({ ids: z.array(z.uuid()).max(100).optional() });
export async function markRead(db: Database, human: Human, ids?: string[]) {
  onlyHuman(human);
  await db.update(notifications).set({ readAt: new Date() }).where(and(eq(notifications.userId, human.id), isNull(notifications.readAt),
    ids ? inArray(notifications.id, ids) : undefined));
}

/** The newest notice a push was sent for, which the service worker shows when the empty push arrives. */
export async function latestPushed(db: Database, human: Human) {
  onlyHuman(human);
  const [item] = await db.select({ id: notifications.id, title: notifications.title, body: notifications.body, url: notifications.url })
    .from(notifications).where(and(eq(notifications.userId, human.id), eq(notifications.push, 'sent'), gte(notifications.createdAt, new Date(Date.now() - 86400000))))
    .orderBy(desc(notifications.createdAt)).limit(1);
  return item ?? null;
}

// Push services browsers use today. Restricting hosts keeps a subscription from turning Postset into a request proxy.
const pushHosts = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];
export const subscriptionInput = z.object({
  endpoint: z.url({ protocol: /^https$/ }).max(1000).refine(value => pushHosts.some(host => host.test(new URL(value).hostname)), 'Unsupported push service'),
  keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }).optional(),
  expirationTime: z.number().nullable().optional(),
});
export async function savePushSubscription(db: Database, human: Human, endpoint: string) {
  onlyHuman(human);
  await db.insert(pushSubscriptions).values({ userId: human.id, endpoint })
    .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { userId: human.id } });
}
export async function removePushSubscriptions(db: Database, human: Human) {
  onlyHuman(human);
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, human.id));
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const fromBase64url = (text: string) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - text.length % 4) % 4)), char => char.charCodeAt(0));

/** Signs the VAPID header (RFC 8292) for one push service origin. */
export async function vapidHeader(keys: { publicKey: string; privateKey: string }, endpoint: string, subject: string, now = Date.now()) {
  const raw = fromBase64url(keys.publicKey);
  const key = await crypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', x: base64url(raw.slice(1, 33)), y: base64url(raw.slice(33, 65)), d: keys.privateKey, ext: true,
  }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
  const unsigned = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })}`;
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(unsigned)));
  return `vapid t=${unsigned}.${base64url(signature)}, k=${keys.publicKey}`;
}

/** Whether `now` falls in the person's quiet hours, in their own time zone. */
export function quiet(settings: NotificationPreferences['quietHours'], zone: string, now: Date) {
  if (!settings.enabled) return false;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).map(part => [part.type, part.value]));
  if (settings.weekends && (parts.weekday === 'Sat' || parts.weekday === 'Sun')) return true;
  const clock = `${parts.hour}:${parts.minute}`;
  return settings.from <= settings.to ? clock >= settings.from && clock < settings.to : clock >= settings.from || clock < settings.to;
}

/**
 * Sends an empty push to each browser of people with pending notices. The browser then asks Postset what changed, so no notice
 * content passes through the push service. Notices during quiet hours are skipped rather than delayed.
 */
export async function deliverPush(db: Database, keys: { publicKey: string; privateKey: string } | undefined, subject: string,
  send: typeof fetch = (input, init) => fetch(input, init), now = new Date()) {
  const claimed = await db.transaction(async tx => {
    const rows = await tx.select({ id: notifications.id, userId: notifications.userId }).from(notifications)
      .where(eq(notifications.push, 'pending')).orderBy(asc(notifications.createdAt)).limit(25).for('update', { skipLocked: true });
    if (!rows.length) return rows;
    if (!keys) {
      await tx.update(notifications).set({ push: 'skipped' }).where(inArray(notifications.id, rows.map(row => row.id)));
      return [];
    }
    return rows;
  });
  if (!claimed.length || !keys) return 0;
  const people = [...new Set(claimed.map(row => row.userId))];
  const preferences = await preferencesFor(db, people);
  const subscriptions = await db.select().from(pushSubscriptions).where(inArray(pushSubscriptions.userId, people));
  let sent = 0;
  for (const userId of people) {
    const ids = claimed.filter(row => row.userId === userId).map(row => row.id);
    const settings = preferences.get(userId);
    const hushed = quiet((settings?.notifications ?? defaultNotifications).quietHours, settings?.timezone ?? 'UTC', now);
    const targets = subscriptions.filter(item => item.userId === userId);
    let delivered = false;
    if (!hushed) for (const subscription of targets) {
      try {
        const response = await send(subscription.endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000), headers: {
          Authorization: await vapidHeader(keys, subscription.endpoint, subject, now.getTime()), TTL: '3600', Urgency: 'normal', 'Content-Length': '0',
        } });
        if (response.status === 404 || response.status === 410) await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, subscription.id));
        else if (response.ok) {
          delivered = true;
          await db.update(pushSubscriptions).set({ lastSuccessAt: now }).where(eq(pushSubscriptions.id, subscription.id));
        }
      } catch { /* The push service is unreachable; the notice stays in the app. */ }
    }
    await db.update(notifications).set({ push: delivered ? 'sent' : 'skipped' }).where(inArray(notifications.id, ids));
    if (delivered) sent++;
  }
  return sent;
}

const actions: Record<NotificationEvent, string> = {
  approval_requested: 'Review post', publish_failed: 'Open post', inbox_assigned: 'Open conversation',
  account_reconnect: 'Reconnect account', agent_action: 'See activity', weekly_summary: 'Open analytics',
};

/** Hands pending notice emails to the email queue. Weekly summaries carry their own content and are queued separately. */
export async function deliverNotificationEmails(db: Database, vault: Vault, appUrl: string, enabled: boolean) {
  const rows = await db.transaction(async tx => {
    const claimed = await tx.select({ id: notifications.id, event: notifications.event, title: notifications.title, body: notifications.body, url: notifications.url, email: users.email })
      .from(notifications).innerJoin(users, eq(users.id, notifications.userId))
      .where(and(eq(notifications.email, 'pending'), ne(notifications.event, 'weekly_summary'))).orderBy(asc(notifications.createdAt)).limit(20)
      .for('update', { of: notifications, skipLocked: true });
    if (claimed.length) await tx.update(notifications).set({ email: 'sent' }).where(inArray(notifications.id, claimed.map(row => row.id)));
    return claimed;
  });
  if (!enabled) return 0;
  for (const row of rows) {
    await queueEmail(db, vault, row.email, 'notice', JSON.stringify({
      title: row.title, body: row.body, url: new URL(row.url, appUrl).href, action: actions[row.event as NotificationEvent] ?? 'Open Postset',
      preferences: new URL('/?settings=notifications', appUrl).href,
    }), 24 * 60);
  }
  return rows.length;
}

/** ISO week label, such as 2026-W49, for one-summary-per-week keys. */
function isoWeek(date: Date) {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const start = new Date(Date.UTC(day.getUTCFullYear(), 0, 1));
  return `${day.getUTCFullYear()}-W${String(Math.ceil(((day.getTime() - start.getTime()) / 86400000 + 1) / 7)).padStart(2, '0')}`;
}

const providerNames: Record<string, string> = { x: 'X', linkedin: 'LinkedIn', instagram: 'Instagram', bluesky: 'Bluesky', threads: 'Threads', facebook: 'Facebook',
  tiktok: 'TikTok', youtube: 'YouTube', google_business: 'Google Business', pinterest: 'Pinterest' };
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

/** Builds one person's weekly summary for one workspace from the same numbers the Analytics page shows. */
export async function weeklySummary(db: Database, human: Human, workspaceId: string, appUrl: string, now = new Date()): Promise<WeeklyMail | null> {
  const [space] = await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!space) return null;
  const report = await workspaceAnalytics(db, human, workspaceId, 7);
  const since = new Date(now.getTime() - 7 * 86400000);
  const [agents, [scheduled], [waiting]] = await Promise.all([
    agentActivity(db, human, workspaceId, since),
    db.select({ total: count() }).from(postTargets).where(and(eq(postTargets.workspaceId, workspaceId), eq(postTargets.status, 'scheduled'))),
    db.select({ total: count() }).from(postTargets).where(and(eq(postTargets.workspaceId, workspaceId), eq(postTargets.status, 'pending_approval'))),
  ]);
  const posts = report.allPosts.length;
  if (!posts && !agents.length && !scheduled?.total && !waiting?.total) return null;
  const up = (value: string | null) => value === null ? null : !value.startsWith('-');
  const format = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
  const top = report.topPosts[0];
  const engagements = report.byNetwork.reduce((sum, row) => sum + row.engagements, 0);
  const kpis = report.kpis;
  return {
    name: human.name.split(/\s+/)[0] || human.name, workspace: space.name,
    range: `${format.format(new Date(report.range.from + 'T12:00:00Z'))} – ${format.format(new Date(report.range.to + 'T12:00:00Z'))}`,
    headline: posts ? `${posts} post${posts === 1 ? '' : 's'} went out this week` : 'A quiet week',
    summary: report.measured ? `Your posts reached ${kpis.impressions.display} people${kpis.impressions.change ? ` (${kpis.impressions.change} vs last week)` : ''}.`
      : 'Metrics appear once your networks report them.',
    url: new URL('/?view=analytics', appUrl).href, preferences: new URL('/?settings=notifications', appUrl).href,
    stats: [
      { label: 'Impressions', value: kpis.impressions.value === null ? '—' : kpis.impressions.display, change: kpis.impressions.change, up: up(kpis.impressions.change) },
      { label: 'Engagement rate', value: kpis.engagementRate.value === null ? '—' : kpis.engagementRate.display, change: kpis.engagementRate.change, up: up(kpis.engagementRate.change) },
      { label: 'New followers', value: kpis.followers.value === null ? '—' : kpis.followers.display, change: kpis.followers.change, up: up(kpis.followers.change) },
    ],
    top: top ? { account: top.account, provider: top.provider, date: format.format(new Date(top.publishedAt)), text: top.body.slice(0, 220),
      detail: `${compact.format(top.impressions)} impressions · ${compact.format(top.engagements)} engagements` } : null,
    networks: report.byNetwork.filter(row => row.engagements > 0).slice(0, 4).map(row => ({
      provider: row.provider, name: providerNames[row.provider] ?? row.provider, value: compact.format(row.engagements),
      share: engagements ? Math.round(row.engagements / engagements * 100) : 0, change: row.change, up: up(row.change),
    })),
    agents: agents.slice(0, 3).map(item => ({ name: item.agent, text: item.text })),
    next: { scheduled: scheduled?.total ?? 0, waiting: waiting?.total ?? 0 },
  };
}

/**
 * On Monday morning (8:00 or later in each person's time zone) queues last week's summary for every workspace they can see.
 * Runs every tick; the per-week key keeps each summary to one email.
 */
export async function queueWeeklySummaries(db: Database, vault: Vault, appUrl: string, enabled: boolean, now = new Date(), limit = 10) {
  if (!enabled) return 0;
  const week = isoWeek(now);
  const people = await db.select({ id: users.id, email: users.email, name: users.name, emailVerified: users.emailVerified,
    notifications: userPreferences.notifications, timezone: userPreferences.timezone })
    .from(users).leftJoin(userPreferences, eq(userPreferences.userId, users.id)).where(eq(users.emailVerified, true));
  let queued = 0;
  for (const person of people) {
    if (queued >= limit) break;
    const settings = person.notifications ?? defaultNotifications;
    if (!settings.channels.email || !(settings.events.weekly_summary ?? defaultNotifications.events.weekly_summary).email) continue;
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: person.timezone ?? 'UTC', weekday: 'short', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(now).map(part => [part.type, part.value]));
    if (parts.weekday !== 'Mon' || Number(parts.hour) < 8) continue;
    const spaces = await db.selectDistinct({ id: workspaces.id }).from(workspaces)
      .leftJoin(organizationMemberships, and(eq(organizationMemberships.organizationId, workspaces.organizationId), eq(organizationMemberships.userId, person.id)))
      .leftJoin(workspaceMemberships, and(eq(workspaceMemberships.workspaceId, workspaces.id), eq(workspaceMemberships.userId, person.id)))
      .where(and(eq(workspaces.status, 'active'), or(eq(organizationMemberships.role, 'admin'), sql`${workspaceMemberships.userId} is not null`)));
    for (const space of spaces) {
      const key = `weekly:${space.id}:${week}`;
      const [claimed] = await db.insert(notifications).values({ userId: person.id, workspaceId: space.id, event: 'weekly_summary', key,
        title: 'Your weekly summary', body: 'Last week in numbers.', url: '/?view=analytics', inApp: false, email: 'sent' })
        .onConflictDoNothing().returning({ id: notifications.id });
      if (!claimed) continue;
      const human: Human = { id: person.id, email: person.email, name: person.name, emailVerified: person.emailVerified };
      const summary = await weeklySummary(db, human, space.id, appUrl, now).catch(() => null);
      if (!summary) continue;
      await queueEmail(db, vault, person.email, 'weekly', JSON.stringify(summary), 24 * 60);
      queued++;
    }
  }
  return queued;
}

/** Notifies whoever can fix it when an account needs reconnecting. Called after a provider rejects a token. */
export async function notifyReconnect(db: Store, accountId: string) {
  const [account] = await db.select({ id: socialAccounts.id, workspaceId: socialAccounts.workspaceId, label: socialAccounts.label, provider: socialAccounts.provider,
    generation: socialAccounts.generation }).from(socialAccounts).where(and(eq(socialAccounts.id, accountId), eq(socialAccounts.status, 'reauthorization_required')));
  if (!account) return;
  const managers = await workspaceManagers(db, account.workspaceId, []);
  await notify(db, managers, { event: 'account_reconnect', key: `reconnect:${account.id}:${account.generation}`, workspaceId: account.workspaceId,
    title: `Reconnect ${account.label}`, body: `${providerNames[account.provider] ?? account.provider} stopped accepting Postset’s access. Scheduled posts to this account won’t publish until you reconnect.`,
    path: '/?settings=accounts' });
}

export function assertKnownEvent(event: string): asserts event is NotificationEvent {
  if (!(notificationEvents as readonly string[]).includes(event)) throw new AppError(400, 'Unknown notification event');
}

/** Removes in-app notices older than 90 days. */
export async function pruneNotifications(db: Database, now = new Date()) {
  await db.delete(notifications).where(lt(notifications.createdAt, new Date(now.getTime() - 90 * 86400000)));
}

const preview = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line ? `“${line.length > 90 ? line.slice(0, 89) + '…' : line}”` : 'A post';
};

/** Turns workspace events into notices for the people who need to act on them. */
export async function eventNotice(tx: DatabaseTransaction, scope: { id: string; workspaceId: string }, type: string, payload: Record<string, unknown>) {
  if (type === 'post.approval_requested') {
    const [post] = await tx.select({ body: posts.body, createdBy: posts.createdBy, author: users.name }).from(posts)
      .innerJoin(users, eq(users.id, posts.createdBy)).where(eq(posts.id, scope.id));
    if (!post) return;
    const reviewers = (await workspaceManagers(tx, scope.workspaceId)).filter(id => id !== post.createdBy);
    await notify(tx, reviewers, { event: 'approval_requested', key: `approval:${scope.id}:${Date.now()}`, workspaceId: scope.workspaceId,
      title: `${post.author} needs your approval`, body: `${preview(post.body)} is waiting for review before it can publish.`, path: '/?view=approvals' });
  } else if (type === 'post.target.changed' && payload.status === 'failed' && typeof payload.targetId === 'string') {
    const [post] = await tx.select({ body: posts.body, createdBy: posts.createdBy, account: socialAccounts.label }).from(posts)
      .innerJoin(postTargets, eq(postTargets.postId, posts.id)).innerJoin(socialAccounts, eq(socialAccounts.id, postTargets.accountId))
      .where(and(eq(posts.id, scope.id), eq(postTargets.id, payload.targetId)));
    if (!post) return;
    await notify(tx, [post.createdBy], { event: 'publish_failed', key: `failed:${payload.targetId}`, workspaceId: scope.workspaceId,
      title: `A post to ${post.account} didn’t publish`, body: `${preview(post.body)} couldn’t be published. Open it to see why and try again.`, path: '/?view=calendar' });
  } else if (type === 'inbox.conversation.assigned') {
    const [thread] = await tx.select({ assignedTo: inboxThreads.assignedTo, author: inboxThreads.author, account: socialAccounts.label }).from(inboxThreads)
      .innerJoin(socialAccounts, eq(socialAccounts.id, inboxThreads.accountId)).where(eq(inboxThreads.id, scope.id));
    if (!thread?.assignedTo) return;
    await notify(tx, [thread.assignedTo], { event: 'inbox_assigned', key: `assigned:${scope.id}:${thread.assignedTo}:${Date.now()}`, workspaceId: scope.workspaceId,
      title: 'A conversation was assigned to you', body: `${thread.author} on ${thread.account} is waiting for a reply.`, path: `/?view=inbox&thread=${scope.id}` });
  }
}
