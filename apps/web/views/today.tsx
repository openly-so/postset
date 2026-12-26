import {
  Bell, Bot, Check, CircleCheck, Eye, Inbox, Link2, PenLine, Plug, Plus, Send, Users,
} from 'lucide-react';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { request, type Identity, type Workspace } from '../client.ts';
import {
  Avatar, Card, EmptyState, LinkAction, NetworkDot, NetworkStack, PageHeader, Pill, Sparkline, relativeTime, type Tone,
} from '../ui.tsx';
import type { Draft } from './composer.tsx';
import { dateKey, type Publication } from './publications.tsx';
import { useAccounts } from './social.tsx';
import { usePulse } from './analytics.tsx';

type Thread = { id: string; author: string; snippet: string; provider: string; updatedAt: string; assignedTo: string | null; resolvedAt: string | null };
type Activity = { agent: string; text: string; at: string };
export type Go = (page: 'today' | 'calendar' | 'queue' | 'inbox' | 'approvals' | 'analytics' | 'settings', section?: string) => void;

const statusPill: Record<string, [Tone, string]> = {
  published: ['green', 'Published'], partially_published: ['orange', 'Partly published'], pending_approval: ['orange', 'Waiting approval'],
  scheduled: ['slate', 'Scheduled'], publishing: ['blue', 'Publishing'], failed: ['red', 'Failed'], outcome_unknown: ['red', 'Check provider'],
  canceled: ['slate', 'Canceled'],
};
export function PostStatus({ status }: { status: string }) {
  const [tone, label] = statusPill[status] ?? ['slate', status];
  return <Pill tone={tone} icon={status === 'published' ? <Check size={11} strokeWidth={3} /> : undefined}>{label}</Pill>;
}
export const title = (body: string) => body.split('\n').find(line => line.trim())?.trim() || 'Untitled post';
const clock = (value: string, timezone: string, hour12: boolean) => new Intl.DateTimeFormat('en-GB', {
  timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12,
}).format(new Date(value));
function until(value: string, timezone: string) {
  const hours = (new Date(value).getTime() - Date.now()) / 3_600_000;
  if (hours < 0) return { text: 'Overdue', urgent: true };
  if (dateKey(value, timezone) === dateKey(new Date(), timezone)) return { text: hours < 1 ? `in ${Math.max(1, Math.round(hours * 60))}m` : `in ${Math.round(hours)}h`, urgent: true };
  const tomorrow = new Date(Date.now() + 86_400_000);
  if (dateKey(value, timezone) === dateKey(tomorrow, timezone)) return { text: 'Tomorrow', urgent: false };
  return { text: new Intl.DateTimeFormat('en', { weekday: 'short', timeZone: timezone }).format(new Date(value)), urgent: false };
}
function greeting(timezone: string) {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: timezone }).format(new Date()));
  return hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
}
const plural = (count: number, noun: string, many = noun + 's') => `${count} ${count === 1 ? noun : many}`;

function Timeline({ posts, hour12, showAuthor, open }: { posts: Publication[]; hour12: boolean; showAuthor: boolean; open: (post: Publication) => void }) {
  const now = Date.now();
  const firstFuture = posts.findIndex(post => new Date(post.scheduledAt).getTime() > now);
  return <div className="timeline">
    {posts.map((post, index) => {
      const past = new Date(post.scheduledAt).getTime() <= now;
      const by = post.author.agent ?? post.author.name;
      return <Fragment key={post.id}>
        {index === firstFuture && index > 0 && <div className="now-line"><span>NOW</span><i /></div>}
        <button type="button" className={past ? 'tl-row past' : 'tl-row'} onClick={() => open(post)}>
          {index < posts.length - 1 && <span className="tl-rail" />}
          <span className="tl-time">{clock(post.scheduledAt, post.timezone, hour12)}</span>
          <span className="tl-dot"><NetworkDot provider={post.targets[0]?.provider ?? 'x'} /></span>
          <span className="tl-text"><span className="tr strong">{title(post.body)}</span>
            <span className="tr muted">{post.targets.map(target => target.label).filter((label, at, all) => all.indexOf(label) === at).join(', ')}
              {showAuthor && by ? ` · by ${by}` : ''}</span></span>
          <PostStatus status={post.status} />
        </button>
      </Fragment>;
    })}
  </div>;
}

function TimelineSkeleton({ label }: { label: string }) {
  return <div className="skeleton-wrap">
    {[70, 55, 62].map((width, index) => <div className="skeleton-row" key={index}><span className="sk-time" /><span className="sk-dot" />
      <span className="sk-lines"><span style={{ width: `${width}%` }} /><span style={{ width: `${width - 30}%` }} /></span></div>)}
    <span className="skeleton-label">{label}</span>
  </div>;
}

function Pulse({ workspaceId, go }: { workspaceId: string; go: Go }) {
  const pulse = usePulse(workspaceId);
  const metrics = pulse?.metrics;
  const ready = metrics && metrics.some(metric => metric.value !== null);
  return <Card title="Yesterday’s pulse" action={ready ? <LinkAction onClick={() => go('analytics')}>Analytics</LinkAction>
    : <span className="card-hint">Fills in once your accounts post</span>}>
    <div className="pulse-grid">
      {(metrics ?? [{ label: 'Impressions' }, { label: 'Engagement rate' }, { label: 'New followers' }] as typeof metrics & object).map((metric, index) =>
        <div className="pulse" key={metric.label}>
          <span className="pulse-label">{metric.label}</span>
          {ready && metric.value !== null && metric.value !== undefined ? <>
            <span className="pulse-value"><b>{metric.display}</b>{metric.change && <span className={metric.change.startsWith('-') ? 'delta down' : 'delta'}>{metric.change}</span>}</span>
            <Sparkline values={metric.series ?? []} color={['#ff4d2e', '#0f172a', '#2563eb'][index]} />
          </> : <><span className="pulse-value empty-value">—</span><span className="dash-line" /></>}
        </div>)}
    </div>
  </Card>;
}

function StatCard({ icon, tint, color, value, label, action, onClick }: {
  icon: ReactNode; tint: string; color: string; value: number; label: string; action: string; onClick: () => void;
}) {
  return <div className="stat-card">
    <span className="stat-icon" style={{ background: tint, color }}>{icon}</span>
    <span className="stat-text"><b>{value}</b><span>{label}</span></span>
    <LinkAction onClick={onClick}>{action}</LinkAction>
  </div>;
}

type Step = { title: string; text: string; done: boolean; icon: ReactNode; action?: ReactNode };
function Checklist({ heading, subtitle, steps }: { heading: string; subtitle: string; steps: Step[] }) {
  const done = steps.filter(step => step.done).length;
  const current = steps.findIndex(step => !step.done);
  return <Card title={heading} subtitle={subtitle} action={<div className="progress"><span className="bar"><i style={{ width: `${(done / steps.length) * 100}%` }} /></span>
    <span>{done} of {steps.length}</span></div>}>
    {steps.map((step, index) => <div key={step.title} className={index === current ? 'step current' : 'step'}>
      <span className={step.done ? 'step-num done' : index === current ? 'step-num active' : 'step-num'}>{step.done ? <Check size={15} strokeWidth={3} /> : index + 1}</span>
      <span className="step-icon">{step.icon}</span>
      <span className="step-text"><span className={step.done ? 'step-title done' : 'step-title'}>{step.title}</span><span>{step.text}</span></span>
      {!step.done && step.action}
    </div>)}
  </Card>;
}

export function Today({ identity, workspace, posts, drafts, hour12, organizationAdmin, inbox, go, newPost, edit, viewPost, invite }: {
  identity: Identity; workspace: Workspace; posts: Publication[]; drafts: Draft[]; hour12: boolean; organizationAdmin: boolean; inbox: boolean;
  go: Go; newPost: () => void; edit: (draft: Draft) => void; viewPost: (post: Publication) => void; invite: () => void;
}) {
  const role = workspace.role;
  const zone = workspace.timezone;
  const me = identity.user.id;
  const firstName = identity.user.name.trim().split(/\s+/)[0];
  const accounts = useAccounts(workspace.id)?.result?.accounts ?? [];
  const [threads, setThreads] = useState<Thread[]>([]);
  const [activity, setActivity] = useState<Activity[]>();
  const [setup, setSetup] = useState<{ connected: boolean; teammate: boolean; agent: boolean }>();

  useEffect(() => {
    let live = true;
    if (inbox) request<{ threads: Thread[] }>(`/api/v1/inbox?status=open&sort=latest&workspaceId=${workspace.id}`)
      .then(result => { if (live) setThreads(result.threads); }).catch(() => undefined);
    const key = `postset.lastVisit.${workspace.id}`;
    const since = localStorage.getItem(key) ?? '';
    if (role === 'admin') {
      request<{ activity: Activity[] }>(`/api/v1/workspaces/${workspace.id}/activity?since=${encodeURIComponent(since)}`)
        .then(result => { if (live) setActivity(result.activity); }).catch(() => undefined);
      request<typeof setup>(`/api/v1/workspaces/${workspace.id}/setup-progress`).then(result => { if (live) setSetup(result); }).catch(() => undefined);
    }
    const stamp = window.setTimeout(() => localStorage.setItem(key, new Date().toISOString()), 4000);
    return () => { live = false; window.clearTimeout(stamp); };
  }, [workspace.id, role, inbox]);

  const today = dateKey(new Date(), zone);
  const todayPosts = posts.filter(post => dateKey(post.scheduledAt, zone) === today);
  const waiting = posts.filter(post => post.status === 'pending_approval');
  const reviewable = waiting.filter(post => post.capabilities.requestChanges.allowed);
  const reconnect = accounts.filter(account => account.status === 'reauthorization_required');
  const unassigned = threads.filter(thread => !thread.assignedTo);
  const mine = threads.filter(thread => thread.assignedTo === me);
  const sentBack = drafts.filter(draft => draft.review && draft.review.decision !== 'approve');
  const myChanges = sentBack.filter(draft => draft.createdBy === me);
  const myReview = waiting.filter(post => post.author.id === me);
  const longDate = new Intl.DateTimeFormat('en', { weekday: 'long', month: 'long', day: 'numeric', timeZone: zone }).format(new Date()).toUpperCase();
  const roleLabel = role[0].toUpperCase() + role.slice(1);
  const showAuthor = role !== 'viewer';
  const timeline = (subset = todayPosts) => subset.length
    ? <Timeline posts={subset} hour12={hour12} showAuthor={showAuthor} open={viewPost} />
    : <TimelineSkeleton label="Your scheduled posts will show here" />;
  const goingOut = (subset?: Publication[], heading = 'Going out today') => <Card title={heading}
    action={(subset ?? todayPosts).length ? <LinkAction onClick={() => go('calendar')}>Calendar</LinkAction> : undefined}>{timeline(subset)}</Card>;

  const published = posts.some(post => ['published', 'partially_published'].includes(post.status));
  const adminSetup = organizationAdmin && role === 'admin' && setup && !(setup.connected && setup.teammate && setup.agent) && !published;
  const editorNew = role === 'editor' && !posts.some(post => post.author.id === me) && !drafts.some(draft => draft.createdBy === me);
  const isNew = adminSetup || editorNew;

  let subtitle: string;
  if (isNew) subtitle = role === 'admin' ? `Let’s get ${workspace.name} ready to publish.` : `You joined ${workspace.name} as ${/^[AEIOU]/.test(roleLabel) ? 'an' : 'a'} ${roleLabel}.`;
  else if (role === 'admin') {
    const needs = reconnect.length + reviewable.length + unassigned.length;
    subtitle = `${plural(todayPosts.length, 'post')} ${todayPosts.length === 1 ? 'goes' : 'go'} out today and ${plural(needs, 'thing')} ${needs === 1 ? 'needs' : 'need'} you.`;
  } else if (role === 'supervisor') {
    const publishToday = reviewable.filter(post => dateKey(post.scheduledAt, zone) === today).length;
    subtitle = `${plural(reviewable.length, 'post')} ${reviewable.length === 1 ? 'is' : 'are'} waiting for you. ${publishToday} publish today.`;
  } else if (role === 'editor') {
    subtitle = `${plural(myChanges.length, 'post')} ${myChanges.length === 1 ? 'needs' : 'need'} changes and ${plural(mine.length, 'conversation')} ${mine.length === 1 ? 'is' : 'are'} assigned to you.`;
  } else subtitle = `Here’s how ${workspace.name} is doing today.`;

  const steps: Step[] = role === 'admin' ? [
    { title: 'Create your workspace', text: 'Done', done: true, icon: <Link2 size={16} /> },
    { title: 'Connect your social accounts', text: 'X, LinkedIn, Instagram, Threads and Bluesky', done: !!setup?.connected, icon: <Plug size={16} />,
      action: <span className="step-action"><NetworkStack providers={['x', 'linkedin', 'instagram', 'threads', 'bluesky']} />
        <button className="btn btn-dark" onClick={() => go('settings', 'Accounts')}>Connect</button></span> },
    { title: 'Invite your team', text: 'Add Supervisors, Editors or Viewers', done: !!setup?.teammate, icon: <Users size={16} />,
      action: <button className="btn" onClick={invite}>Invite</button> },
    { title: 'Connect an agent', text: 'Let Claude, Cursor or any MCP client join as a teammate', done: !!setup?.agent, icon: <Bot size={16} />,
      action: <button className="btn" onClick={() => go('settings', 'MCP')}>Set up MCP</button> },
  ] : [
    { title: `Join ${workspace.name}`, text: 'Done', done: true, icon: <Link2 size={16} /> },
    { title: 'Write your first post', text: workspace.requiresApproval ? 'A Supervisor reviews it before it goes out' : 'Schedule it on the calendar', done: false,
      icon: <PenLine size={16} />, action: <button className="btn btn-dark" onClick={newPost}><Plus size={15} strokeWidth={2.4} /> New post</button> },
    { title: 'Choose how you hear about reviews', text: 'Know when a post is approved or needs changes', done: false, icon: <Bell size={16} />,
      action: <button className="btn" onClick={() => go('settings', 'Notifications')}>Set up</button> },
  ];

  const reviewRow = (post: Publication) => {
    const due = until(post.scheduledAt, zone);
    return <div className="review-row" key={post.id}>
      <NetworkStack providers={post.targets.map(target => target.provider)} size={20} />
      <span className="review-text"><span className="tr strong">{title(post.body)}</span>
        <span className="review-by">{post.author.agent ? <span className="agent-chip"><Bot size={9} /></span> : <Avatar name={post.author.name} size={16} />}{post.author.agent ?? post.author.name}</span></span>
      <span className={due.urgent ? 'due urgent' : 'due'}>{due.text}</span>
      <button className="btn btn-sm" onClick={() => viewPost(post)}>Review</button>
    </div>;
  };

  return <>
    <PageHeader eyebrow={longDate} title={isNew ? `Welcome to Postset, ${firstName}` : `${greeting(zone)}, ${firstName}`} subtitle={subtitle}>
      <Pill>{roleLabel}</Pill>
    </PageHeader>
    <div className="page-body">
      {isNew && <Checklist heading={role === 'admin' ? `Set up ${workspace.name}` : `Get started as ${roleLabel}`}
        subtitle={role === 'admin' ? 'About 5 minutes. You can skip any step.' : inbox ? 'You can write posts and reply in the inbox.' : 'You can write and schedule posts.'} steps={steps} />}

      {role === 'viewer' && <div className="notice-bar"><Eye size={16} /><span>You have <b>view-only</b> access to {workspace.name}.</span></div>}

      {role === 'admin' && !isNew && <div className={inbox ? 'stat-grid' : 'stat-grid stat-grid-3'}>
        <StatCard icon={<Plug size={17} />} tint="#fdecec" color="#dc2626" value={reconnect.length}
          label={reconnect.length === 1 ? 'Account needs reconnect' : 'Accounts need reconnect'}
          action={reconnect.length === 1 ? `Reconnect ${reconnect[0].label}` : 'Open accounts'} onClick={() => go('settings', 'Accounts')} />
        <StatCard icon={<CircleCheck size={17} />} tint="#fff1ec" color="#ff4d2e" value={reviewable.length} label="Posts waiting approval" action="Review" onClick={() => go('approvals')} />
        {inbox && <StatCard icon={<Inbox size={17} />} tint="#eaf1fe" color="#1d4ed8" value={unassigned.length} label="Unassigned conversations" action="Open inbox" onClick={() => go('inbox')} />}
        <StatCard icon={<Send size={17} />} tint="#f1f5f9" color="#0f172a" value={todayPosts.length} label="Posts going out today" action="See calendar" onClick={() => go('calendar')} />
      </div>}

      {role === 'supervisor' && !isNew && reviewable.length > 0 && <Card title="Waiting for your approval"
        subtitle={`${reviewable.filter(post => dateKey(post.scheduledAt, zone) === today).length} publish today`}
        action={<button className="btn btn-dark" onClick={() => go('approvals')}>Review all {reviewable.length}</button>}>
        <div className="review-list">{reviewable.slice(0, 4).map(reviewRow)}</div>
      </Card>}

      {role === 'viewer' && <Pulse workspaceId={workspace.id} go={go} />}

      {role === 'admin' && !isNew && <div className="grid-2 wide-left">
        {goingOut()}
        <Card title="Agent activity" subtitle="Since your last visit" action={<LinkAction onClick={() => go('settings', 'MCP')}>MCP</LinkAction>}>
          {activity?.length ? activity.map(item => <div className="activity" key={item.agent + item.text}>
            <span className="agent-mark"><Bot size={15} /></span>
            <span className="tr activity-text"><b>{item.agent}</b> <span>{item.text}</span></span>
            <span className="activity-time">{relativeTime(item.at)}</span>
          </div>) : <EmptyState icon={<Bot size={17} />} title="No agent activity yet" text="Posts and replies from connected agents will show here." />}
        </Card>
      </div>}

      {role === 'supervisor' && !isNew && <div className="grid-2 wide-left">
        {goingOut()}
        <Card title="Sent back for changes">
          {sentBack.length ? sentBack.slice(0, 4).map(draft => <button className="soft-row" key={draft.id} onClick={() => edit(draft)}>
            <Avatar name={draft.review?.reviewer ?? ''} size={28} />
            <span className="review-text"><span className="tr strong">{title(draft.body)}</span>
              <span className="tr muted">Your note: “{draft.review?.note ?? ''}”</span></span>
          </button>) : <EmptyState icon={<PenLine size={17} />} title="Nothing sent back" text="Posts you return to writers show here until they resubmit." />}
        </Card>
      </div>}

      {role === 'editor' && !isNew && <div className="grid-2">
        <Card title="Changes requested" subtitle={myChanges.length ? `${plural(myChanges.length, 'post')} to fix` : undefined}>
          {myChanges.length ? myChanges.slice(0, 2).map(draft => <div className="changes" key={draft.id}>
            <div className="changes-head"><NetworkDot provider="x" size={22} /><span className="tr strong">{title(draft.body)}</span><Pill tone="red">Changes requested</Pill></div>
            <div className="changes-note"><Avatar name={draft.review?.reviewer ?? ''} size={26} />
              <div><span className="note-by"><b>{draft.review?.reviewer}</b> · {relativeTime(draft.review!.createdAt)}{relativeTime(draft.review!.createdAt).match(/\d/) ? ' ago' : ''}</span><p>{draft.review?.note}</p></div></div>
            <div className="changes-foot"><button className="btn btn-dark btn-sm" onClick={() => edit(draft)}>Edit post</button></div>
          </div>) : <EmptyState icon={<Check size={17} />} title="Nothing to fix" text="When a Supervisor asks for changes, the note shows here." />}
        </Card>
        <Card title="Your posts in review">
          {myReview.length ? myReview.map(post => <button className="list-row" key={post.id} onClick={() => viewPost(post)}>
            <NetworkDot provider={post.targets[0]?.provider ?? 'x'} size={22} />
            <span className="review-text"><span className="tr strong">{title(post.body)}</span>
              <span className="tr muted">Submitted {relativeTime(post.submittedAt)}{/\d/.test(relativeTime(post.submittedAt)) ? ' ago' : ''} · publishes {clock(post.scheduledAt, zone, hour12)}</span></span>
            <PostStatus status={post.status} />
          </button>) : <EmptyState icon={<Send size={17} />} title="No posts in review" text="Posts you submit show here until a Supervisor approves them." />}
        </Card>
      </div>}

      {role === 'editor' && <div className={inbox ? 'grid-2' : undefined}>
        {inbox && <Card title="Assigned to you" subtitle={!isNew && mine.length ? plural(mine.length, 'conversation') : undefined}
          action={!isNew && mine.length ? <LinkAction onClick={() => go('inbox')}>Inbox</LinkAction> : undefined}>
          {mine.length ? mine.slice(0, 5).map(thread => <button className="list-row" key={thread.id} onClick={() => go('inbox')}>
            <span className="avatar-badge"><Avatar name={thread.author} size={32} /><NetworkDot provider={thread.provider} size={14} ring /></span>
            <span className="review-text"><span className="tr strong">{thread.author}</span><span className="tr muted">{thread.snippet}</span></span>
            <span className="activity-time">{relativeTime(thread.updatedAt)}</span>
          </button>) : <EmptyState icon={<Inbox size={17} />} title="No conversations yet" text="Messages assigned to you from the inbox will show here." />}
        </Card>}
        {isNew ? <Card title="Your posts in review"><EmptyState icon={<Send size={17} />} title="No posts in review" text="Posts you submit show here until a Supervisor approves them." /></Card>
          : goingOut(todayPosts.filter(post => post.author.id === me), 'Your posts today')}
      </div>}

      {role === 'viewer' && <div className="grid-2 wide-left">
        <div className="stack">
          {goingOut()}
          <Card title="This week"><div className="week-stats">
            <div><b>{posts.filter(post => post.status === 'published' && Date.now() - new Date(post.scheduledAt).getTime() < 7 * 86_400_000).length}</b><span>Posts published</span></div>
            <div><b>{posts.filter(post => ['scheduled', 'pending_approval'].includes(post.status) && new Date(post.scheduledAt).getTime() > Date.now()).length}</b><span>Scheduled next</span></div>
          </div></Card>
        </div>
        <TopPost workspaceId={workspace.id} go={go} />
      </div>}

      {isNew && role === 'admin' && <div className="grid-2">
        {goingOut()}
        <Pulse workspaceId={workspace.id} go={go} />
      </div>}
      {!isNew && (role === 'admin' || role === 'supervisor') && <Pulse workspaceId={workspace.id} go={go} />}
    </div>
  </>;
}

function TopPost({ workspaceId, go }: { workspaceId: string; go: Go }) {
  const pulse = usePulse(workspaceId);
  const top = pulse?.topPost;
  return <Card title="Top post this week" action={top ? <LinkAction onClick={() => go('analytics')}>Analytics</LinkAction> : undefined}>
    {top ? <div className="top-post">
      <span className="top-thumb" />
      <div><span className="top-meta"><NetworkDot provider={top.provider} size={20} />{top.account} · {new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(new Date(top.publishedAt))}</span>
        <strong>{title(top.body)}</strong>
        <span className="top-numbers"><span><b>{top.impressions}</b> impressions</span><span><b>{top.engagements}</b> engagements</span><span><b>{top.rate}</b> rate</span></span></div>
    </div> : <EmptyState icon={<Send size={17} />} title="No published posts yet" text="Your best post of the week shows here." />}
  </Card>;
}
