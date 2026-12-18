import { request, type Identity, type Workspace } from '../client.ts';
import type { Go } from './today.tsx';
import { BillingView } from './billing.tsx';
import { WebhookSettings } from './webhooks.tsx';
import { SecuritySettings } from './security.tsx';
import { ApiSettings, McpSettings } from './access.tsx';
import { Members } from './members.tsx';
import { AccountsSettings } from './accounts.tsx';
import { WorkspaceRecovery } from './workspace-lifecycle.tsx';
import { ProfileSettings } from './profile.tsx';
import { NotificationSettings } from './notifications.tsx';
import { WorkspaceGeneral } from './workspace-general.tsx';
import { PageHeader } from '../ui.tsx';

export const settingsSections = [
  { label: 'Account', items: ['Profile', 'Notifications', 'Security', 'API', 'MCP', 'Billing'] },
  { label: 'Workspace', items: ['General', 'Members', 'Accounts'] },
] as const;
export type Section = typeof settingsSections[number]['items'][number];

export function Settings({ section, identity, workspace, workspaces, cloud, webhookDelivery, organizationAdmin, revision, changed, counts,
  select, go, params, profile, calendar, invite, lifecycle }: {
  section: Section; identity: Identity; workspace: Workspace; workspaces: Workspace[]; cloud: boolean; webhookDelivery: boolean;
  organizationAdmin: boolean; revision: number; changed: () => void; counts: Record<string, { total: number; reconnect: number }>;
  select: (id: string) => void; go: Go; params: URLSearchParams;
  profile: { name: string; rename: (name: string) => void };
  calendar: { sunday: boolean; hour12: boolean; setSunday: (value: boolean) => void; setHour12: (value: boolean) => void };
  invite: () => void; lifecycle: (action: 'trash' | 'transfer') => void;
}) {
  const admin = workspace.capabilities.manage.allowed;
  switch (section) {
    case 'Profile': return <ProfileSettings identity={identity} workspaces={workspaces} profile={profile} calendar={calendar}
      openWorkspace={id => { select(id); go('settings', 'General'); }} cloud={cloud} openMembers={() => go('settings', 'Members')} />;
    case 'Notifications': return <NotificationSettings workspace={workspace} email={identity.user.email} />;
    case 'Security': return <SecuritySettings />;
    case 'API': return <ApiSettings workspaces={workspaces} admin={organizationAdmin}
      webhooks={organizationAdmin && webhookDelivery ? <section className="panel"><div className="panel-head"><div><h3>Webhooks</h3>
        <span>Postset calls your URL when posts publish or fail.</span></div></div><WebhookSettings workspaces={workspaces} /></section> : null} />;
    case 'MCP': return <McpSettings workspaces={workspaces} admin={organizationAdmin} />;
    case 'Billing': return cloud && organizationAdmin ? <BillingView /> : <Plain title="Billing"><p>Billing is managed by an organization admin.</p></Plain>;
    case 'General': return <WorkspaceGeneral workspace={workspace} admin={admin} lifecycle={lifecycle} changed={changed}
      recovery={organizationAdmin && identity.organization ? <WorkspaceRecovery organizationId={identity.organization.organizationId}
        revision={revision} changed={changed} /> : null} accounts={counts[workspace.id]?.total ?? 0} />;
    case 'Members': return admin ? <Members key={workspace.id} cloud={cloud} workspace={workspace} identity={identity} revision={revision} onInvite={invite} />
      : <Plain title="Members"><p>Ask an organization admin to manage invitations and members.</p></Plain>;
    case 'Accounts': return <AccountsSettings key={workspace.id} workspace={workspace} params={params} finishDiscovery={changed} />;
  }
}

function Plain({ title, children }: { title: string; children: React.ReactNode }) {
  return <>
    <PageHeader title={title} />
    <div className="page-body"><section className="card settings-content">{children}</section></div>
  </>;
}

export async function saveName(name: string) {
  await request('/api/auth/update-user', { name });
}
