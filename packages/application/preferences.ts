import { and, count, countDistinct, eq, gt, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../database/index.ts';
import {
  accessCredentials, accessWorkspaceGrants, oauthFamilies, organizationMemberships, socialAccounts, userPreferences, users, workspaceMemberships, workspaces,
  type NotificationPreferences,
} from '../database/schema.ts';
import { onlyHuman } from './access.ts';
import { AppError, mutableWorkspace, workspaceAccess, type Human } from './identity.ts';
import { workspaceImage } from '../contracts/identity.ts';

export const notificationEvents = ['approval_requested', 'publish_failed', 'inbox_assigned', 'account_reconnect', 'agent_action', 'weekly_summary'] as const;

const channelSet = z.object({ inApp: z.boolean(), email: z.boolean(), push: z.boolean() });
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const notificationInput = z.object({
  channels: z.object({ email: z.boolean(), push: z.boolean() }),
  events: z.object(Object.fromEntries(notificationEvents.map(event => [event, channelSet])) as Record<typeof notificationEvents[number], typeof channelSet>),
  quietHours: z.object({ enabled: z.boolean(), from: clock, to: clock, weekends: z.boolean() }),
});

const validZone = (zone: string) => { try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; } catch { return false; } };
export const preferencesInput = z.object({
  locale: z.enum(['en-US', 'en-GB', 'es-MX', 'es-ES', 'pt-BR', 'fr-FR', 'de-DE']).optional(),
  theme: z.enum(['light', 'dark', 'system']).optional(),
  timezone: z.string().max(64).refine(validZone, 'Choose a valid time zone').nullable().optional(),
  weekStartsSunday: z.boolean().optional(),
  hour12: z.boolean().optional(),
  notifications: notificationInput.optional(),
}).strict();

export const defaultNotifications: NotificationPreferences = {
  channels: { email: true, push: false },
  events: {
    approval_requested: { inApp: true, email: true, push: true },
    publish_failed: { inApp: true, email: true, push: true },
    inbox_assigned: { inApp: true, email: false, push: true },
    account_reconnect: { inApp: true, email: true, push: false },
    agent_action: { inApp: true, email: false, push: false },
    weekly_summary: { inApp: false, email: true, push: false },
  },
  quietHours: { enabled: false, from: '22:00', to: '08:00', weekends: true },
};

export async function getPreferences(db: Database, human: Human) {
  onlyHuman(human);
  const [row] = await db.select().from(userPreferences).where(eq(userPreferences.userId, human.id));
  const [user] = await db.select({ createdAt: users.createdAt }).from(users).where(eq(users.id, human.id));
  return {
    locale: row?.locale ?? 'en-US', theme: row?.theme ?? 'light', timezone: row?.timezone ?? null,
    weekStartsSunday: row?.weekStartsSunday ?? false, hour12: row?.hour12 ?? false,
    notifications: row?.notifications ?? defaultNotifications, memberSince: user?.createdAt ?? null,
  };
}

export async function savePreferences(db: Database, human: Human, input: z.infer<typeof preferencesInput>) {
  onlyHuman(human);
  const values = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
  await db.insert(userPreferences).values({ userId: human.id, ...values })
    .onConflictDoUpdate({ target: userPreferences.userId, set: { ...values, updatedAt: new Date() } });
  return getPreferences(db, human);
}

export const workspaceSettingsInput = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  timezone: z.string().max(64).refine(validZone, 'Choose a valid time zone').optional(),
  requiresApproval: z.boolean().optional(),
  image: workspaceImage.nullable().optional(),
}).strict();

export async function updateWorkspaceSettings(db: Database, human: Human, workspaceId: string, input: z.infer<typeof workspaceSettingsInput>) {
  onlyHuman(human);
  if (!Object.keys(input).length) throw new AppError(400, 'Nothing to update');
  return db.transaction(async tx => {
    const space = await mutableWorkspace(tx, human, workspaceId, 'manage');
    const [changed] = await tx.update(workspaces).set({ ...input, updatedAt: new Date() })
      .where(and(eq(workspaces.id, space.id), eq(workspaces.organizationId, space.organizationId))).returning();
    return changed;
  });
}

export async function workspaceSummary(db: Database, human: Human, workspaceId: string) {
  const space = await workspaceAccess(db, human, workspaceId);
  const [[accounts], [members], [admins], [agents], [owner]] = await Promise.all([
    db.select({ total: count() }).from(socialAccounts).where(and(eq(socialAccounts.workspaceId, space.id), eq(socialAccounts.organizationId, space.organizationId))),
    db.select({ total: count() }).from(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, space.id)),
    db.select({ total: count() }).from(organizationMemberships)
      .where(and(eq(organizationMemberships.organizationId, space.organizationId), eq(organizationMemberships.role, 'admin'))),
    db.select({ total: countDistinct(accessCredentials.id) }).from(accessWorkspaceGrants)
      .innerJoin(accessCredentials, eq(accessWorkspaceGrants.credentialId, accessCredentials.id))
      .innerJoin(oauthFamilies, eq(oauthFamilies.credentialId, accessCredentials.id))
      .where(and(eq(accessWorkspaceGrants.workspaceId, space.id), eq(accessCredentials.kind, 'agent'), isNull(accessCredentials.revokedAt),
        isNull(oauthFamilies.revokedAt), gt(oauthFamilies.expiresAt, new Date()))),
    db.select({ name: users.name }).from(users).where(eq(users.id, space.createdBy)),
  ]);
  return { accounts: accounts.total, members: members.total + admins.total, agents: agents.total, owner: owner?.name ?? '', createdAt: space.createdAt };
}
