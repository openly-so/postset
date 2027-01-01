import { CalendarDays, ChevronDown, Sparkles } from 'lucide-react';
import { useEffect, useState } from 'react';
import { request, type Workspace } from '../client.ts';
import { AccountMark, NetworkDot, Segmented, Sparkline, networkColor, networkName } from '../ui.tsx';
import { useAccounts } from './social.tsx';
import { AccountFilter, RailSlot } from './calendar.tsx';
import { title } from './today.tsx';

type Kpi = { value: number | null; display: string; change: string | null; series: number[] };
type Report = {
  range: { from: string; to: string; days: number }; measured: boolean;
  kpis: { impressions: Kpi; engagementRate: Kpi; followers: Kpi; firstReply: Kpi };
  providers: string[]; perDay: Record<string, number | string>[];
  breakdown: { id: string; provider: string; label: string; engagements: number; change: string | null; followers: number | null; reconnect: boolean }[];
  byNetwork: { provider: string; engagements: number; change: string | null }[];
  topPosts: { id: string; body: string; provider: string; account: string; publishedAt: string; impressions: number; engagements: number; rate: number }[];
  bestTimes: number[][]; insight: string | null;
};
const short = (key: string) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(key + 'T00:00:00Z'));
const thumbs = ['linear-gradient(135deg,#ffe3d6,#ffd0e0)', 'linear-gradient(135deg,#dbe7ff,#e6dcff)', 'linear-gradient(135deg,#cdf5e6,#e0f2fe)', 'linear-gradient(135deg,#fde68a,#fed7aa)'];
const bad = (change: string | null, invert = false) => !!change && (change.startsWith('-') !== invert) && change !== 'New';

function niceMax(value: number) {
  if (value <= 0) return 4;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  return Math.ceil(value / magnitude * 1.1) * magnitude;
}
const tick = (value: number) => value >= 1000 ? `${+(value / 1000).toFixed(1)}k` : String(Math.round(value));

export function AnalyticsPage({ workspace }: { workspace: Workspace }) {
  const [days, setDays] = useState(30);
  const [report, setReport] = useState<Report>();
  const [problem, setProblem] = useState('');
  const [group, setGroup] = useState<'network' | 'account'>('account');
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const accounts = useAccounts(workspace.id)?.result?.accounts ?? [];
  useEffect(() => {
    let live = true;
    request<Report>(`/api/v1/workspaces/${workspace.id}/analytics?days=${days}`).then(value => { if (live) { setReport(value); setProblem(''); } })
      .catch(reason => { if (live) setProblem(reason.message); });
    return () => { live = false; };
  }, [workspace.id, days]);

  const kpis = report ? [
    ['Impressions', report.kpis.impressions, '#ff4d2e', false], ['Engagement rate', report.kpis.engagementRate, '#0f172a', false],
    ['Followers gained', report.kpis.followers, '#2563eb', false], ['Avg. first reply', report.kpis.firstReply, '#15803d', true],
  ] as const : [];
  const order = ['x', 'linkedin', 'instagram', 'threads', 'bluesky', 'facebook', 'youtube', 'tiktok', 'pinterest', 'google_business'];
  const shownProviders = [...(report?.providers ?? [])].sort((a, b) => (order.indexOf(a) + 99) % 99 - (order.indexOf(b) + 99) % 99);
  const totalsPerDay = report?.perDay.map(entry => shownProviders.reduce((sum, provider) => sum + Number(entry[provider] ?? 0), 0)) ?? [];
  const max = niceMax(Math.max(0, ...totalsPerDay));
  const ticks = [max, max * 2 / 3, max / 3, 0];
  const breakdownRows = group === 'account'
    ? (report?.breakdown ?? []).filter(row => !hidden.has(row.id)).map(row => ({ key: row.id, provider: row.provider, account: row.label, label: `${row.label} · ${networkName(row.provider)}`, value: row.engagements, change: row.change }))
    : (report?.byNetwork ?? []).map(row => ({ key: row.provider, provider: row.provider, account: '', label: networkName(row.provider), value: row.engagements, change: row.change }));
  const breakdownMax = Math.max(1, ...breakdownRows.map(row => row.value));
  const peak = Math.max(0, ...(report?.bestTimes.flat() ?? [0]));
  const followers = new Map(report?.breakdown.map(row => [row.id, row.followers]) ?? []);
  const labels = report ? [0, 0.25, 0.5, 0.75, 1].map(fraction => report.perDay[Math.min(report.perDay.length - 1, Math.round(fraction * (report.perDay.length - 1)))]?.day as string) : [];

  return <>
    <RailSlot>{accounts.length > 0 && <AccountFilter accounts={accounts.slice(0, 6)} total={accounts.length} hidden={hidden} counts={new Map()} label="Followers"
      workspace={workspace.name} workspaceId={workspace.id} toggle={id => setHidden(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; })}
      renderCount={account => { const value = followers.get(account.id); return <span className="gain">{value === null || value === undefined ? '—' : `${value >= 0 ? '+' : ''}${value}`}</span>; }} />}</RailSlot>
    <header className="card an-header">
      <h1>Analytics</h1><span className="page-spacer" />
      <label className="select-btn tall"><CalendarDays size={15} /><select value={days} onChange={event => setDays(Number(event.target.value))} aria-label="Date range">
        {[7, 30, 90].map(value => <option key={value} value={value}>Last {value} days{report && report.range.days === value ? ` · ${short(report.range.from)} – ${short(report.range.to)}` : ''}</option>)}
      </select><ChevronDown size={14} /></label>
      <span className="compare-chip">vs previous {days} days</span>
      <a className="btn btn-dark tall" href={`/api/v1/workspaces/${workspace.id}/analytics/export?days=${days}`} download>Export report</a>
    </header>
    {problem && <p className="error" role="alert">{problem}</p>}
    {report && !report.measured && <div className="notice-bar"><Sparkles size={16} /><span>Numbers fill in as your connected accounts publish. Postset collects reach and followers from each network once a day.</span></div>}
    <div className="kpi-grid">{kpis.map(([label, kpi, color, invert]) => <div className="card kpi" key={label}>
      <span className="kpi-label">{label}</span>
      <div className="kpi-value"><b className={kpi.value === null ? 'muted-value' : ''}>{kpi.value === null ? '—' : kpi.display}</b>
        {kpi.change && <span className={bad(kpi.change, invert) ? 'kpi-delta down' : 'kpi-delta'}>{kpi.change.replace('-', '−')}</span>}</div>
      {kpi.series.some(Boolean) ? <Sparkline values={kpi.series} color={color} height={30} /> : <span className="dash-line" />}
    </div>)}</div>
    <div className="an-row">
      <section className="card an-chart">
        <div className="an-chart-head"><h2>Engagements per day</h2><span className="page-spacer" />
          {shownProviders.map(provider => <span className="legend" key={provider}><i style={{ background: networkColor(provider) }} />{networkName(provider)}</span>)}</div>
        <div className="bars-wrap">
          <div className="y-ticks">{ticks.map(value => <span key={value}>{tick(value)}</span>)}</div>
          <div className="bars-col">
            <div className="bars">{report?.perDay.map((entry, index) => <div className="bar" key={String(entry.day)} title={`${short(String(entry.day))}: ${totalsPerDay[index]} engagements`}
              style={{ height: `${(totalsPerDay[index] / max) * 100}%` }}>
              {shownProviders.map(provider => Number(entry[provider] ?? 0) > 0 && <span key={provider} style={{ flex: Number(entry[provider]), background: networkColor(provider) }} />)}
            </div>)}</div>
            <div className="x-ticks">{labels.map((label, index) => <span key={index}>{label ? short(label) : ''}</span>)}</div>
          </div>
        </div>
      </section>
      <section className="card an-breakdown">
        <div className="an-chart-head"><h2>Breakdown</h2><span className="page-spacer" />
          <Segmented label="Group by" value={group} onChange={setGroup} options={[{ value: 'network', label: 'By network' }, { value: 'account', label: 'By account' }]} /></div>
        {breakdownRows.map(row => <div className="bd-row" key={row.key}>
          <div className="bd-line">{group === 'account' ? <span className="avatar-badge"><AccountMark workspaceId={workspace.id} accountId={row.key} name={row.account} size={26} /><NetworkDot provider={row.provider} size={12} ring /></span>
            : <NetworkDot provider={row.provider} size={26} />}
            <span className="tr">{row.label}</span><span className="page-spacer" /><b>{row.value.toLocaleString('en-US')}</b>
            {row.change && <span className={bad(row.change) ? 'kpi-delta down' : 'kpi-delta'}>{row.change.replace('-', '−')}</span>}</div>
          <span className="bd-track"><i style={{ width: `${(row.value / breakdownMax) * 100}%` }} /></span>
        </div>)}
        {!breakdownRows.length && <p className="muted">Connect an account to compare networks.</p>}
      </section>
    </div>
    <div className="an-row">
      <section className="card an-top">
        <div className="an-chart-head"><h2>Top posts</h2><span className="page-spacer" /></div>
        <table className="top-table"><thead><tr><th>Post</th><th>Impressions</th><th>Engagements</th><th>Rate</th></tr></thead>
          <tbody>{report?.topPosts.map((post, index) => <tr key={post.id}>
            <td><span className="top-cell"><span className="avatar-badge"><span className="top-thumb-sm" style={{ background: thumbs[index % thumbs.length] }} /><NetworkDot provider={post.provider} size={14} ring /></span>
              <span><b className="tr">{title(post.body)}</b><span className="muted">{networkName(post.provider)} · {short(post.publishedAt.slice(0, 10))}</span></span></span></td>
            <td>{post.impressions.toLocaleString('en-US')}</td><td>{post.engagements.toLocaleString('en-US')}</td><td className="rate">{(post.rate * 100).toFixed(1)}%</td>
          </tr>)}</tbody></table>
        {!report?.topPosts.length && <p className="muted center">Published posts with reach data show here.</p>}
      </section>
      <section className="card an-best">
        <h2>Best time to post</h2>
        <div className="heat">
          <span />{['6a', '9a', '12p', '3p', '6p', '9p'].map(label => <span key={label} className="heat-x">{label}</span>)}
          {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((day, row) => <div className="heat-row" key={day}>
            <span className="heat-y">{day}</span>
            {(report?.bestTimes[row] ?? Array(6).fill(0)).map((value, column) => <i key={column} title={`${day} ${['6a', '9a', '12p', '3p', '6p', '9p'][column]}: ${(value * 100).toFixed(1)}%`}
              style={{ background: peak ? `rgba(255, 77, 46, ${0.08 + (value / peak) * 0.92})` : '#f8fafc' }} />)}
          </div>)}
        </div>
        <div className="insight"><Sparkles size={14} /><p>{report?.insight ?? 'Postset learns your best slots after a few weeks of published posts.'}</p></div>
      </section>
    </div>
  </>;
}
