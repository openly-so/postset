import { and, eq, gte, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import type { Database } from '../database/index.ts';
import { accountMetrics, inboxMessages, postMetrics, postTargets, posts, socialAccounts } from '../database/schema.ts';
import { requireScope } from './access.ts';
import { canAccessAccount } from './social.ts';
import { workspaceAccess, type Human } from './identity.ts';

const DAY = 86_400_000;
const dayFormats = new Map<string, Intl.DateTimeFormat>();
const keyCache = new WeakMap<Date, string>();
/** The calendar day of an instant in a time zone, as YYYY-MM-DD. Formatters and results are cached: reports call this per post and per day. */
function dayKey(date: Date, zone: string) {
  const cached = keyCache.get(date);
  if (cached && cached.startsWith(zone + '|')) return cached.slice(zone.length + 1);
  let format = dayFormats.get(zone);
  if (!format) { format = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }); dayFormats.set(zone, format); }
  const key = format.format(date);
  keyCache.set(date, zone + '|' + key);
  return key;
}
const compact = (value: number) => value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 10_000 ? `${(value / 1000).toFixed(1)}k`
  : value.toLocaleString('en-US');
function change(current: number, previous: number, mode: 'percent' | 'points' | 'minutes') {
  if (mode === 'points') { const delta = (current - previous) * 100; return `${delta >= 0 ? '+' : ''}${delta.toFixed(1)} pt`; }
  if (mode === 'minutes') { const delta = Math.round(current - previous); return `${delta > 0 ? '+' : ''}${delta} min`; }
  if (!previous) return current ? 'New' : null;
  const delta = Math.round(((current - previous) / previous) * 100);
  return `${delta >= 0 ? '+' : ''}${delta}%`;
}

type TargetRow = { targetId: string; accountId: string; provider: string; label: string; postId: string; body: string; publishedAt: Date };

async function publishedTargets(db: Database, workspaceId: string, from: Date, to: Date) {
  return db.select({
    targetId: postTargets.id, accountId: postTargets.accountId, provider: socialAccounts.provider, label: socialAccounts.label,
    postId: posts.id, body: posts.body, publishedAt: postTargets.publishedAt,
  }).from(postTargets).innerJoin(posts, eq(postTargets.postId, posts.id)).innerJoin(socialAccounts, eq(postTargets.accountId, socialAccounts.id))
    .where(and(eq(posts.workspaceId, workspaceId), eq(postTargets.status, 'published'), isNotNull(postTargets.publishedAt),
      gte(postTargets.publishedAt, from), lt(postTargets.publishedAt, to))) as Promise<TargetRow[]>;
}

/** Latest cumulative metrics for each destination, as of the end of the window. */
async function latestMetrics(db: Database, targetIds: string[], until: string) {
  if (!targetIds.length) return new Map<string, { impressions: number; engagements: number }>();
  const rows = await db.selectDistinctOn([postMetrics.targetId], { targetId: postMetrics.targetId, impressions: postMetrics.impressions, engagements: postMetrics.engagements })
    .from(postMetrics).where(and(inArray(postMetrics.targetId, targetIds), sql`${postMetrics.day} <= ${until}`))
    .orderBy(postMetrics.targetId, sql`${postMetrics.day} desc`);
  return new Map(rows.map(row => [row.targetId, row]));
}

async function followerGain(db: Database, workspaceId: string, accountIds: string[], from: string, to: string) {
  if (!accountIds.length) return { total: 0, byAccount: new Map<string, number>(), daily: [] as number[], measured: false };
  const rows = await db.select({ accountId: accountMetrics.accountId, day: accountMetrics.day, followers: accountMetrics.followers }).from(accountMetrics)
    .where(and(eq(accountMetrics.workspaceId, workspaceId), inArray(accountMetrics.accountId, accountIds), gte(accountMetrics.day, from), sql`${accountMetrics.day} <= ${to}`))
    .orderBy(accountMetrics.day);
  const byAccount = new Map<string, number>();
  const firsts = new Map<string, number>();
  const dailyTotals = new Map<string, number>();
  for (const row of rows) {
    if (!firsts.has(row.accountId)) firsts.set(row.accountId, row.followers);
    byAccount.set(row.accountId, row.followers - firsts.get(row.accountId)!);
    dailyTotals.set(row.day, (dailyTotals.get(row.day) ?? 0) + row.followers);
  }
  return { total: [...byAccount.values()].reduce((sum, value) => sum + value, 0), byAccount, daily: [...dailyTotals.values()], measured: rows.length > 0 };
}

async function firstReply(db: Database, workspaceId: string, from: Date, to: Date) {
  const [row] = await db.execute<{ minutes: number | null; count: number }>(sql`
    select avg(extract(epoch from (reply.created_at - inbound.created_at)) / 60)::float as minutes, count(*)::int as count
    from (select thread_id, min(created_at) as created_at from ${inboxMessages}
          where workspace_id = ${workspaceId} and direction = 'inbound' and created_at >= ${from.toISOString()}::timestamptz and created_at < ${to.toISOString()}::timestamptz group by thread_id) inbound
    join lateral (select min(coalesce(sent_at, created_at)) as created_at from ${inboxMessages} m
          where m.thread_id = inbound.thread_id and m.direction = 'outbound' and m.status = 'sent' and m.created_at > inbound.created_at) reply on reply.created_at is not null`);
  return row && row.count ? Number(row.minutes) : null;
}

function windowFor(days: number, zone: string, end = new Date()) {
  const to = new Date(end.getTime());
  const from = new Date(to.getTime() - days * DAY);
  const previous = new Date(from.getTime() - days * DAY);
  return { from, to, previous, fromKey: dayKey(from, zone), toKey: dayKey(to, zone), previousKey: dayKey(previous, zone) };
}

function totals(targets: TargetRow[], metrics: Map<string, { impressions: number; engagements: number }>) {
  let impressions = 0, engagements = 0, measured = 0;
  for (const target of targets) {
    const value = metrics.get(target.targetId);
    if (!value) continue;
    measured++;
    impressions += value.impressions;
    engagements += value.engagements;
  }
  return { impressions, engagements, measured, rate: impressions ? engagements / impressions : 0 };
}

export async function workspaceAnalytics(db: Database, human: Human, workspaceId: string, days: number) {
  requireScope(human, 'posts:read');
  const space = await workspaceAccess(db, human, workspaceId);
  const zone = space.timezone;
  const range = windowFor(days, zone);
  const accounts = (await db.select({ id: socialAccounts.id, provider: socialAccounts.provider, label: socialAccounts.label, status: socialAccounts.status })
    .from(socialAccounts).where(and(eq(socialAccounts.workspaceId, space.id), eq(socialAccounts.organizationId, space.organizationId))))
    .filter(account => canAccessAccount(space, account.id));
  const allowed = new Set(accounts.map(account => account.id));
  const [current, earlier] = (await Promise.all([
    publishedTargets(db, space.id, range.from, range.to), publishedTargets(db, space.id, range.previous, range.from),
  ])).map(list => list.filter(target => allowed.has(target.accountId)));
  const [now, before] = await Promise.all([
    latestMetrics(db, current.map(target => target.targetId), range.toKey),
    latestMetrics(db, earlier.map(target => target.targetId), range.fromKey),
  ]);
  const [gain, priorGain, reply, priorReply] = await Promise.all([
    followerGain(db, space.id, [...allowed], range.fromKey, range.toKey),
    followerGain(db, space.id, [...allowed], range.previousKey, range.fromKey),
    firstReply(db, space.id, range.from, range.to), firstReply(db, space.id, range.previous, range.from),
  ]);
  const a = totals(current, now), b = totals(earlier, before);

  const dayList = Array.from({ length: days }, (_, index) => dayKey(new Date(range.from.getTime() + (index + 1) * DAY), zone));
  const providers = [...new Set(accounts.map(account => account.provider))];
  const perDay = dayList.map(day => {
    const entry: Record<string, number | string> = { day };
    for (const provider of providers) entry[provider] = 0;
    for (const target of current) if (dayKey(target.publishedAt, zone) === day) entry[target.provider] = Number(entry[target.provider] ?? 0) + (now.get(target.targetId)?.engagements ?? 0);
    return entry;
  });
  const impressionsDaily = dayList.map(day => current.filter(target => dayKey(target.publishedAt, zone) === day)
    .reduce((sum, target) => sum + (now.get(target.targetId)?.impressions ?? 0), 0));
  const rateDaily = dayList.map(day => {
    const list = current.filter(target => dayKey(target.publishedAt, zone) === day);
    const value = totals(list, now);
    return value.rate * 100;
  });

  const breakdown = accounts.map(account => {
    const mine = current.filter(target => target.accountId === account.id);
    const prior = earlier.filter(target => target.accountId === account.id);
    const value = totals(mine, now).engagements, previous = totals(prior, before).engagements;
    return { id: account.id, provider: account.provider, label: account.label, engagements: value, change: change(value, previous, 'percent'),
      followers: gain.byAccount.get(account.id) ?? null, reconnect: account.status === 'reauthorization_required' };
  }).sort((x, y) => y.engagements - x.engagements);
  const byNetwork = providers.map(provider => {
    const value = breakdown.filter(row => row.provider === provider).reduce((sum, row) => sum + row.engagements, 0);
    const previous = totals(earlier.filter(target => target.provider === provider), before).engagements;
    return { provider, engagements: value, change: change(value, previous, 'percent') };
  }).sort((x, y) => y.engagements - x.engagements);

  const topPosts = current.flatMap(target => {
    const value = now.get(target.targetId);
    return value ? [{ id: target.targetId, postId: target.postId, body: target.body, provider: target.provider, account: target.label,
      publishedAt: target.publishedAt.toISOString(), impressions: value.impressions, engagements: value.engagements,
      rate: value.impressions ? value.engagements / value.impressions : 0 }] : [];
  }).sort((x, y) => y.impressions - x.impressions);

  const buckets = Array.from({ length: 7 }, () => Array.from({ length: 6 }, () => ({ impressions: 0, engagements: 0 })));
  const history = await publishedTargets(db, space.id, new Date(range.to.getTime() - 90 * DAY), range.to);
  const historyMetrics = await latestMetrics(db, history.filter(target => allowed.has(target.accountId)).map(target => target.targetId), range.toKey);
  const slotFormat = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', hour: 'numeric', hourCycle: 'h23' });
  for (const target of history) {
    const value = historyMetrics.get(target.targetId);
    if (!value) continue;
    const parts = Object.fromEntries(slotFormat.formatToParts(target.publishedAt).map(part => [part.type, part.value]));
    const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday);
    const slot = Math.min(5, Math.max(0, Math.floor((Number(parts.hour) - 6) / 3)));
    buckets[weekday][slot].impressions += value.impressions;
    buckets[weekday][slot].engagements += value.engagements;
  }
  const bestTimes = buckets.map(row => row.map(cell => cell.impressions ? cell.engagements / cell.impressions : 0));
  const peak = Math.max(0, ...bestTimes.flat());
  let insight: string | null = null;
  if (peak > 0) {
    const flat = bestTimes.flatMap((row, day) => row.map((value, slot) => ({ value, day, slot }))).sort((x, y) => y.value - x.value).slice(0, 4);
    const weekday = flat.every(cell => cell.day < 5);
    const labels = ['6–9am', '9am–12pm', '12–3pm', '3–6pm', '6–9pm', '9pm–12am'];
    insight = `${weekday ? 'Weekday' : 'Your best'} ${labels[flat[0].slot]} slots drive most of your engagement. Postset suggests these slots when you schedule.`;
  }

  return {
    range: { from: range.fromKey, to: range.toKey, days },
    measured: a.measured > 0 || gain.measured,
    kpis: {
      impressions: { value: a.measured ? a.impressions : null, display: compact(a.impressions), change: a.measured ? change(a.impressions, b.impressions, 'percent') : null, series: impressionsDaily },
      engagementRate: { value: a.measured ? a.rate : null, display: `${(a.rate * 100).toFixed(1)}%`, change: a.measured && b.measured ? change(a.rate, b.rate, 'points') : null, series: rateDaily },
      followers: { value: gain.measured ? gain.total : null, display: `${gain.total >= 0 ? '+' : ''}${compact(gain.total)}`, change: gain.measured && priorGain.measured ? change(gain.total, priorGain.total, 'percent') : null, series: gain.daily },
      firstReply: { value: reply, display: reply === null ? '—' : reply >= 120 ? `${(reply / 60).toFixed(1)} h` : `${Math.round(reply)} min`,
        change: reply !== null && priorReply !== null ? change(reply, priorReply, 'minutes') : null, series: [] as number[] },
    },
    providers, perDay, breakdown, byNetwork, topPosts: topPosts.slice(0, 5), allPosts: topPosts, bestTimes, insight,
  };
}

/** Yesterday's numbers for the Today page, and the best post of the past week. */
export async function workspacePulse(db: Database, human: Human, workspaceId: string) {
  const week = await workspaceAnalytics(db, human, workspaceId, 7);
  const day = await workspaceAnalytics(db, human, workspaceId, 1);
  const metric = (label: string, value: typeof day.kpis.impressions, series: number[]) => ({ label, value: value.value, display: value.display, change: value.change, series });
  const top = week.topPosts[0];
  return {
    metrics: [
      metric('Impressions', day.kpis.impressions, week.kpis.impressions.series),
      metric('Engagement rate', day.kpis.engagementRate, week.kpis.engagementRate.series),
      metric('New followers', day.kpis.followers, week.kpis.followers.series),
    ],
    topPost: top ? { id: top.postId, body: top.body, provider: top.provider, account: top.account, publishedAt: top.publishedAt,
      impressions: compact(top.impressions), engagements: top.engagements.toLocaleString('en-US'), rate: `${(top.rate * 100).toFixed(1)}%` } : null,
  };
}

export async function analyticsCsv(db: Database, human: Human, workspaceId: string, days: number) {
  const report = await workspaceAnalytics(db, human, workspaceId, days);
  const quote = (value: string | number) => `"${String(value).replaceAll('"', '""')}"`;
  const lines = [['Post', 'Network', 'Account', 'Published', 'Impressions', 'Engagements', 'Rate'].map(quote).join(',')];
  for (const post of report.allPosts) lines.push([post.body.split('\n')[0], post.provider, post.account, post.publishedAt, post.impressions, post.engagements,
    `${(post.rate * 100).toFixed(2)}%`].map(quote).join(','));
  lines.push('', ['Account', 'Network', 'Engagements', 'Change', 'Followers gained'].map(quote).join(','));
  for (const row of report.breakdown) lines.push([row.label, row.provider, row.engagements, row.change ?? '', row.followers ?? ''].map(quote).join(','));
  return lines.join('\n');
}
