const escape = (value: string) => value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
const font = `font-family:Manrope,'Segoe UI',Roboto,Helvetica,Arial,sans-serif`;

function layout(recipient: string, reason: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light"></head>
<body style="margin:0;padding:0;background:#eef0f4">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef0f4;${font};color:#0f172a"><tr><td align="center" style="padding:40px 20px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px">
<tr><td style="background:#ffffff;border:1px solid #e2e8f0;border-radius:24px;overflow:hidden">${body}</td></tr>
<tr><td align="center" style="padding:20px 6px 0;font-size:12px;line-height:1.7;color:#94a3b8">Sent to ${escape(recipient)} because ${reason}.<br>Postset · Open source social media management</td></tr>
</table></td></tr></table></body></html>`;
}

const wordmark = `<tr><td style="padding:28px 32px 4px;font-size:24px;font-weight:800;letter-spacing:-0.04em;color:#0f172a">p<span style="color:#ff4d2e">o</span>stset</td></tr>`;

function notice(title: string, text: string) {
  return `<tr><td style="padding:20px 32px 26px;border-top:1px solid #eef2f6;background:#fafbfc;font-size:13px;line-height:1.6;color:#475569"><b style="color:#0f172a">${title}</b> ${text}</td></tr>`;
}

export function codeEmail(recipient: string, code: string) {
  const digits = [...code].map((digit, index) => `${index === 3 ? '<td style="width:14px"></td>' : ''}<td style="padding:0 4px"><div style="width:52px;height:64px;line-height:64px;border-radius:14px;background:#f8fafc;border:1px solid #e2e8f0;text-align:center;font-size:30px;font-weight:800;color:#0f172a">${escape(digit)}</div></td>`).join('');
  const html = layout(recipient, 'a sign-in was requested for this address', `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${wordmark}
<tr><td style="padding:20px 32px 28px">
<div style="font-size:12px;font-weight:800;letter-spacing:0.08em;color:#ff4d2e">VERIFY YOUR EMAIL</div>
<h1 style="margin:10px 0 0;font-size:30px;font-weight:800;letter-spacing:-0.03em;line-height:1.15">Here’s your sign-in code</h1>
<p style="margin:10px 0 0;font-size:15px;line-height:1.6;color:#475569">Enter this code in Postset to verify <b style="color:#0f172a">${escape(recipient)}</b>.</p></td></tr>
<tr><td align="center" style="padding:28px 32px;border-top:1px solid #eef2f6">
<table role="presentation" cellpadding="0" cellspacing="0" aria-label="${escape(code)}"><tr>${digits}</tr></table>
<div style="margin-top:14px;font-size:13px;font-weight:700;color:#64748b">Expires in 10 minutes</div></td></tr>
${notice('Didn’t request this?', 'You can ignore this email. Someone may have typed your address by mistake. Postset will never ask you for this code by phone or chat.')}
</table>`);
  return {
    subject: `${code} is your Postset code`,
    text: `Here’s your sign-in code: ${code}\n\nEnter this code in Postset to verify ${recipient}. It expires in 10 minutes.\n\nDidn’t request this? You can ignore this email. Postset will never ask you for this code by phone or chat.`,
    html,
  };
}

export function resetEmail(recipient: string, url: string) {
  const html = layout(recipient, 'a password reset was requested for this address', `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${wordmark}
<tr><td style="padding:20px 32px 28px">
<div style="font-size:12px;font-weight:800;letter-spacing:0.08em;color:#ff4d2e">RESET YOUR PASSWORD</div>
<h1 style="margin:10px 0 0;font-size:30px;font-weight:800;letter-spacing:-0.03em;line-height:1.15">Choose a new password</h1>
<p style="margin:10px 0 0;font-size:15px;line-height:1.6;color:#475569">This link works once and expires in 30 minutes.</p>
<p style="margin:22px 0 0"><a href="${escape(url)}" style="display:inline-block;padding:14px 22px;border-radius:14px;background:#0f172a;color:#ffffff;font-size:14px;font-weight:800;text-decoration:none">Reset password</a></p></td></tr>
${notice('Didn’t request this?', 'You can ignore this email. Your password stays the same.')}
</table>`);
  return { subject: 'Reset your Postset password', text: `Reset your Postset password within 30 minutes: ${url}`, html };
}

export type InviteMail = { url: string; inviter: string; workspace: string; role: string; name?: string | null };
const roleCopy: Record<string, string> = {
  supervisor: 'approve posts, publish and manage the inbox',
  editor: 'write posts and reply in the inbox',
  viewer: 'see the calendar and analytics',
};

export function inviteEmail(recipient: string, invite: InviteMail) {
  const role = invite.role[0].toUpperCase() + invite.role.slice(1);
  const greeting = invite.name ? `Hi ${escape(invite.name.split(/\s+/)[0])}, ` : '';
  const html = layout(recipient, `${escape(invite.inviter)} invited you to Postset`, `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${wordmark}
<tr><td style="padding:20px 32px 28px">
<div style="font-size:12px;font-weight:800;letter-spacing:0.08em;color:#ff4d2e">YOU’RE INVITED</div>
<h1 style="margin:10px 0 0;font-size:30px;font-weight:800;letter-spacing:-0.03em;line-height:1.15">Join ${escape(invite.workspace)} on Postset</h1>
<p style="margin:10px 0 0;font-size:15px;line-height:1.6;color:#475569">${greeting}<b style="color:#0f172a">${escape(invite.inviter)}</b> invited you to plan and publish with the team. You’ll join as <b style="color:#0f172a">${escape(role)}</b>, so you can ${escape(roleCopy[invite.role] ?? 'work with the team')}.</p>
<p style="margin:22px 0 0"><a href="${escape(invite.url)}" style="display:inline-block;padding:14px 22px;border-radius:14px;background:#ff4d2e;color:#ffffff;font-size:14px;font-weight:800;text-decoration:none">Accept invitation</a></p>
<p style="margin:14px 0 0;font-size:13px;color:#64748b">The link works for ${escape(recipient)} and expires in 7 days.</p></td></tr>
${notice('Not expecting this?', 'You can ignore this email. Nothing happens unless you accept.')}
</table>`);
  return {
    subject: `${invite.inviter} invited you to ${invite.workspace} on Postset`,
    text: `${invite.inviter} invited you to join ${invite.workspace} on Postset as ${role}.\n\nAccept the invitation: ${invite.url}\n\nThe link works for ${recipient} and expires in 7 days.`,
    html,
  };
}

export type WeeklyMail = {
  name: string; workspace: string; range: string; headline: string; summary: string; url: string; preferences: string;
  stats: { label: string; value: string; change: string | null; up: boolean | null }[];
  top: { account: string; provider: string; date: string; text: string; detail: string } | null;
  networks: { provider: string; name: string; value: string; share: number; change: string | null; up: boolean | null }[];
  agents: { name: string; text: string }[];
  next: { scheduled: number; waiting: number };
};
const networkColor: Record<string, string> = { x: '#000000', linkedin: '#0a66c2', instagram: '#c13584', bluesky: '#1185fe', threads: '#111111', facebook: '#1877f2', tiktok: '#111111', youtube: '#ff0000', google_business: '#4285f4', pinterest: '#e60023' };
const networkMark: Record<string, string> = { x: 'X', linkedin: 'in', instagram: 'IG', bluesky: 'bs', threads: '@', facebook: 'f', tiktok: 'TT', youtube: 'YT', google_business: 'G', pinterest: 'P' };
const dot = (provider: string, size = 22) => `<span style="display:inline-block;width:${size}px;height:${size}px;line-height:${size}px;border-radius:99px;background:${networkColor[provider] ?? '#0f172a'};color:#fff;font-size:${Math.round(size * 0.42)}px;font-weight:800;text-align:center;vertical-align:middle">${escape(networkMark[provider] ?? '•')}</span>`;
const changeColor = (up: boolean | null) => up === null ? '#64748b' : up ? '#15803d' : '#b91c1c';
const section = (title: string, body: string, background = '#ffffff') => `<tr><td style="padding:24px 32px;border-top:1px solid #eef2f6;background:${background}">
<div style="font-size:12px;font-weight:800;letter-spacing:0.1em;color:#64748b;margin-bottom:14px">${title}</div>${body}</td></tr>`;

export function weeklyEmail(recipient: string, week: WeeklyMail) {
  const tiles = week.stats.map(stat => `<td width="50%" style="padding:5px"><div style="background:#f8fafc;border-radius:16px;padding:16px">
<div style="font-size:12.5px;font-weight:700;color:#475569">${escape(stat.label)}</div>
<div style="margin-top:6px;font-size:24px;font-weight:800;letter-spacing:-0.02em;color:#0f172a">${escape(stat.value)}</div>
<div style="margin-top:6px;font-size:12px;font-weight:800;color:${changeColor(stat.up)}">${escape(stat.change ?? 'First week')}</div></div></td>`);
  const grid = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:-5px">${[0, 2].map(start => `<tr>${tiles.slice(start, start + 2).join('')}</tr>`).join('')}</table>`;
  const top = week.top ? section('TOP POST', `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:16px"><tr>
<td style="padding:14px"><div style="font-size:12px;color:#64748b">${dot(week.top.provider, 18)}&nbsp; ${escape(week.top.account)} · ${escape(week.top.date)}</div>
<div style="margin-top:6px;font-size:15px;font-weight:800;color:#0f172a">${escape(week.top.text)}</div>
<div style="margin-top:6px;font-size:12.5px;color:#475569">${escape(week.top.detail)}</div></td></tr></table>`) : '';
  const networks = week.networks.length ? section('BY NETWORK · ENGAGEMENTS', `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${week.networks.map(network => `<tr>
<td style="padding:6px 0;width:24px">${dot(network.provider)}</td><td style="padding:6px 8px;font-size:13.5px;font-weight:800;color:#0f172a;width:90px">${escape(network.name)}</td>
<td style="padding:6px 8px"><div style="height:8px;border-radius:99px;background:#f1f5f9"><div style="height:8px;width:${Math.max(2, Math.round(network.share * 100))}%;border-radius:99px;background:${networkColor[network.provider] ?? '#0f172a'}"></div></div></td>
<td align="right" style="padding:6px 8px;font-size:13px;font-weight:800;color:#0f172a;width:56px">${escape(network.value)}</td>
<td align="right" style="padding:6px 0;font-size:12px;font-weight:800;color:${changeColor(network.up)};width:48px">${escape(network.change ?? '')}</td></tr>`).join('')}</table>`) : '';
  const agents = week.agents.length ? section('YOUR AGENTS THIS WEEK', week.agents.map((agent, index) => `<div style="padding:10px 0;${index ? 'border-top:1px solid #f1f5f9;' : 'border-top:1px solid #f1f5f9;'}font-size:14px;color:#334155">
<span style="display:inline-block;width:26px;height:26px;line-height:26px;border-radius:8px;background:#0f172a;color:#fff;text-align:center;font-size:12px;font-weight:800;vertical-align:middle">AI</span>&nbsp; <b style="color:#0f172a">${escape(agent.name)}</b> ${escape(agent.text)}</div>`).join('')) : '';
  const next = section('NEXT WEEK', `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:-5px"><tr>
<td width="50%" style="padding:5px"><div style="background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:16px"><div style="font-size:22px;font-weight:800;color:#0f172a">${week.next.scheduled}</div><div style="margin-top:4px;font-size:12.5px;font-weight:700;color:#475569">Posts scheduled</div></div></td>
<td width="50%" style="padding:5px"><div style="background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:16px"><div style="font-size:22px;font-weight:800;color:${week.next.waiting ? '#c2410c' : '#0f172a'}">${week.next.waiting}</div><div style="margin-top:4px;font-size:12.5px;font-weight:700;color:#475569">Waiting for approval</div></div></td></tr></table>
<a href="${escape(week.url)}" style="display:block;margin-top:16px;padding:15px;border-radius:14px;background:#0f172a;color:#fff;text-align:center;font-size:14px;font-weight:800;text-decoration:none">Open Postset</a>`, '#fafbfc');
  const body = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td style="padding:28px 32px 4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="font-size:24px;font-weight:800;letter-spacing:-0.04em;color:#0f172a">p<span style="color:#ff4d2e">o</span>stset</td>
<td align="right"><span style="display:inline-block;padding:5px 10px;border-radius:99px;background:#f1f5f9;font-size:12px;font-weight:800;color:#334155">${escape(week.workspace)}</span></td></tr></table></td></tr>
<tr><td style="padding:16px 32px 26px"><div style="font-size:12px;font-weight:800;letter-spacing:0.08em;color:#ff4d2e">WEEKLY SUMMARY · ${escape(week.range.toUpperCase())}</div>
<h1 style="margin:10px 0 0;font-size:28px;font-weight:800;letter-spacing:-0.03em;line-height:1.2">${escape(week.headline)}</h1>
<p style="margin:10px 0 0;font-size:15px;line-height:1.6;color:#475569">${escape(week.summary)}</p></td></tr>
<tr><td style="padding:24px 32px;border-top:1px solid #eef2f6">${grid}</td></tr>
${top}${networks}${agents}${next}</table>`;
  const html = layout(recipient, `you get this every Monday as a member of ${escape(week.workspace)}. <a href="${escape(week.preferences)}" style="color:#64748b">Email preferences</a>`, body);
  const impressions = week.stats[0];
  return {
    subject: `${week.workspace}: ${impressions.value} impressions this week${impressions.change ? ` (${impressions.change.split(' ')[0]})` : ''}`,
    text: `${week.headline}\n${week.summary}\n\n${week.stats.map(stat => `${stat.label}: ${stat.value}${stat.change ? ` (${stat.change})` : ''}`).join('\n')}\n\nNext week: ${week.next.scheduled} posts scheduled, ${week.next.waiting} waiting for approval.\n\nOpen Postset: ${week.url}\nEmail preferences: ${week.preferences}`,
    html,
  };
}

export type NoticeMail = { title: string; body: string; url: string; action: string; preferences: string };
/** A single notification, such as a post waiting for approval or a failed publish. */
export function noticeEmail(recipient: string, item: NoticeMail) {
  const html = layout(recipient, item.title, `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${wordmark}
<tr><td style="padding:20px 32px 28px">
<h1 style="margin:0;font-size:24px;font-weight:800;letter-spacing:-0.02em;line-height:1.25">${escape(item.title)}</h1>
<p style="margin:10px 0 0;font-size:15px;line-height:1.6;color:#475569">${escape(item.body)}</p>
<p style="margin:22px 0 0"><a href="${escape(item.url)}" style="display:inline-block;padding:13px 20px;border-radius:14px;background:#0f172a;color:#ffffff;font-size:14px;font-weight:800;text-decoration:none">${escape(item.action)}</a></p></td></tr>
${notice('Too many emails?', `Choose which notices reach your inbox in <a href="${escape(item.preferences)}" style="color:#0f172a">notification settings</a>.`)}
</table>`);
  return { subject: item.title, text: `${item.body}\n\n${item.action}: ${item.url}\n\nNotification settings: ${item.preferences}`, html };
}
