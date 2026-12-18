import { and, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import { hashPassword } from 'better-auth/crypto';
import type { z } from 'zod';
import type { Scope } from '../contracts/access.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import * as schema from '../database/schema.ts';
import type { inviteInput, onboardingInput, workspaceInput } from '../contracts/identity.ts';
import { syncPostState } from '../publishing/state.ts';
import { randomToken, tokenHash } from '../auth/secrets.ts';
import { memoize } from '../database/request-cache.ts';

export class AppError extends Error {
  constructor(public status: 400 | 401 | 403 | 404 | 409 | 429 | 502 | 503, message: string, public code = 'request_failed') {
    super(message);
  }
}

export type Human = {
  id: string; email: string; name: string; emailVerified: boolean;
  delegation?: {
    id: string; kind: 'agent' | 'api_key'; organizationId: string; familyId?: string; scopes: Scope[];
    grants: { workspaceId: string; role: 'editor' | 'viewer' | 'supervisor'; accountScope: string[] | null; canSelfApprove: boolean }[];
  };
};

type WorkspaceRole = 'admin' | 'supervisor' | 'editor' | 'viewer';
type Operation = 'read' | 'compose' | 'approve' | 'manage';

export type Access = {
  organizationId: string;
  role: WorkspaceRole;
  accountScope: string[] | null;
  canSelfApprove: boolean;
};

const allowed: Record<Operation, WorkspaceRole[]> = {
  read: ['admin', 'supervisor', 'editor', 'viewer'],
  compose: ['admin', 'supervisor', 'editor'],
  approve: ['admin', 'supervisor'],
  manage: ['admin'],
};

const {
  organizationMemberships: memberships, workspaceMemberships: workspaceMembers, workspaces,
  maintenanceTokens, organizations, invitations, auditLogs, users, sessions, authAccounts, socialAccounts,
} = schema;

function slug(name: string) {
  const prefix = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return `${prefix || 'workspace'}-${crypto.randomUUID().slice(0, 12)}`;
}

export async function organizationFor(db: Database | DatabaseTransaction, human: Human, options?: { inTransaction?: boolean }) {
  return memoize(`organization:${human.id}`, async () => {
    const [member] = await db.select({
      organizationId: memberships.organizationId, role: memberships.role, name: organizations.name,
      status: organizations.status,
    }).from(memberships).innerJoin(organizations, eq(memberships.organizationId, organizations.id))
      .where(eq(memberships.userId, human.id));
    if (member && member.status !== 'active') throw new AppError(403, 'Organization access is suspended');
    return member;
  }, { db, inTransaction: options?.inTransaction });
}

export async function adminFor(db: Database | DatabaseTransaction, human: Human) {
  const member = await organizationFor(db, human);
  if (human.delegation || member?.role !== 'admin') throw new AppError(403, 'An organization admin is required');
  return member;
}

async function memberWorkspaces(db: Database | DatabaseTransaction, human: Human) {
  const rows = await db.select({
    workspace: workspaces, organizationRole: memberships.role, organizationStatus: organizations.status,
    memberRole: workspaceMembers.role, accountScope: workspaceMembers.accountScope, canSelfApprove: workspaceMembers.canSelfApprove,
  }).from(memberships)
    .innerJoin(organizations, eq(memberships.organizationId, organizations.id))
    .leftJoin(workspaces, and(eq(workspaces.organizationId, memberships.organizationId), ne(workspaces.status, 'trashed')))
    .leftJoin(workspaceMembers, and(
      eq(workspaces.id, workspaceMembers.workspaceId),
      eq(workspaces.organizationId, workspaceMembers.organizationId),
      eq(workspaceMembers.userId, human.id),
    ))
    .where(eq(memberships.userId, human.id))
    .orderBy(workspaces.name);
  if (!rows.length) return [];
  if (rows[0].organizationStatus !== 'active') throw new AppError(403, 'Organization access is suspended');
  if (rows[0].organizationRole === 'admin') {
    return rows.filter(row => row.workspace).map(row => ({ ...row.workspace!, role: 'admin' as const, accountScope: null, canSelfApprove: false }));
  }
  return rows.filter(row => row.workspace && row.memberRole).map(row => ({
    ...row.workspace!, role: row.memberRole!, accountScope: row.accountScope, canSelfApprove: row.canSelfApprove!,
  }));
}

export async function listWorkspaces(db: Database | DatabaseTransaction, human: Human, options?: { inTransaction?: boolean }) {
  const key = `workspaces:${human.id}:${human.delegation?.id ?? ''}:${human.delegation?.familyId ?? ''}:${human.delegation?.organizationId ?? ''}`;
  return memoize(key, async () => {
    const rows = await memberWorkspaces(db, human);
    const delegation = human.delegation;
    if (!delegation) return rows;
    return rows.flatMap(workspace => {
      const grant = delegation.grants.find(item => item.workspaceId === workspace.id);
      if (!grant || delegation.organizationId !== workspace.organizationId) return [];
      const role: WorkspaceRole = workspace.role === 'viewer' || grant.role === 'viewer' ? 'viewer'
        : workspace.role === 'editor' || grant.role === 'editor' ? 'editor' : 'supervisor';
      const accountScope = workspace.accountScope === null ? grant.accountScope
        : workspace.accountScope.filter(id => grant.accountScope === null || grant.accountScope.includes(id));
      const canSelfApprove = role === 'editor' && (workspace.role !== 'editor' || workspace.canSelfApprove) &&
        (grant.role !== 'editor' || grant.canSelfApprove);
      return [{ ...workspace, role, accountScope, canSelfApprove }];
    });
  }, { db, inTransaction: options?.inTransaction });
}

export async function workspaceAccess(db: Database | DatabaseTransaction, human: Human, workspaceId: string, operation: Operation = 'read',
  options?: { inTransaction?: boolean }) {
  const workspace = (await listWorkspaces(db, human, options)).find(entry => entry.id === workspaceId);
  if (!workspace) throw new AppError(404, 'Workspace not found', 'not_found');
  requireWorkspaceOperation(workspace, operation);
  return workspace;
}

export type WorkspaceAccess = Awaited<ReturnType<typeof listWorkspaces>>[number];

export function requireActiveWorkspace(workspace: Pick<WorkspaceAccess, 'status'>) {
  if (workspace.status !== 'active') throw new AppError(409, 'This workspace is archived', 'workspace_archived');
}

export function requireWorkspaceOperation(workspace: WorkspaceAccess, operation: Operation) {
  if (!allowed[operation].includes(workspace.role)) {
    throw new AppError(403, 'Permission denied. Your workspace role does not allow this action.', 'insufficient_role');
  }
  if (operation !== 'read' && operation !== 'manage') requireActiveWorkspace(workspace);
}

export async function mutableWorkspace(tx: DatabaseTransaction, human: Human, workspaceId: string, operation: 'compose' | 'manage' | 'approve') {
  const prior = await workspaceAccess(tx, human, workspaceId, operation);
  await tx.select({ id: workspaces.id }).from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), eq(workspaces.organizationId, prior.organizationId))).for('update');
  return workspaceAccess(tx, human, workspaceId, operation);
}

export async function issueMaintenanceToken(db: Database, purpose: 'bootstrap' | 'reset', email?: string) {
  const token = randomToken();
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(810015, 1)`);
    let userId: string | undefined;
    if (purpose === 'bootstrap') {
      if ((await tx.select({ id: organizations.id }).from(organizations).limit(1)).length) {
        throw new AppError(409, 'This installation already has an organization');
      }
    } else {
      const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email?.trim().toLowerCase() ?? ''));
      if (!user) throw new AppError(404, 'Account not found');
      userId = user.id;
    }
    await tx.update(maintenanceTokens).set({ consumedAt: new Date() })
      .where(and(eq(maintenanceTokens.purpose, purpose), isNull(maintenanceTokens.consumedAt),
        userId ? eq(maintenanceTokens.userId, userId) : isNull(maintenanceTokens.userId)));
    await tx.insert(maintenanceTokens).values({
      hash: await tokenHash(token), purpose, userId, expiresAt: new Date(Date.now() + 30 * 60_000),
    });
    await tx.insert(auditLogs).values({ action: `maintenance.${purpose}.issued`, subjectId: userId });
    return token;
  });
}

export async function createOrganization(db: Database, human: Human, input: z.infer<typeof onboardingInput>, mode: 'self-hosted' | 'cloud') {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(810015, 1)`);
    if ((await tx.select({ id: memberships.userId }).from(memberships).where(eq(memberships.userId, human.id))).length) {
      throw new AppError(409, 'Your account already belongs to an organization');
    }
    if (mode === 'self-hosted') {
      if (!input.bootstrapToken) throw new AppError(403, 'Open the setup link issued by your operator');
      if ((await tx.select({ id: organizations.id }).from(organizations).limit(1)).length) {
        throw new AppError(409, 'This installation is initialized. Ask the administrator for an invitation.');
      }
      const [used] = await tx.update(maintenanceTokens).set({ consumedAt: new Date() }).where(and(
        eq(maintenanceTokens.hash, await tokenHash(input.bootstrapToken)), eq(maintenanceTokens.purpose, 'bootstrap'),
        isNull(maintenanceTokens.consumedAt), gt(maintenanceTokens.expiresAt, new Date()),
      )).returning({ hash: maintenanceTokens.hash });
      if (!used) throw new AppError(403, 'The setup link is invalid or expired');
    } else if (!human.emailVerified) {
      throw new AppError(403, 'Verify your email first');
    }
    const name = input.organizationName ?? input.name;
    const [organization] = await tx.insert(organizations).values({ name, slug: slug(name), createdBy: human.id }).returning();
    await tx.insert(memberships).values({ organizationId: organization.id, role: 'admin', userId: human.id });
    const [workspace] = await tx.insert(workspaces).values({
      name: input.name, timezone: input.timezone, image: input.image, slug: slug(input.name), organizationId: organization.id, createdBy: human.id,
    }).returning();
    await tx.insert(auditLogs).values({ organizationId: organization.id, actorId: human.id, action: 'organization.created', subjectId: organization.id });
    return workspace;
  });
}

export async function addWorkspace(
  db: Database, human: Human, input: z.infer<typeof workspaceInput>,
  workspaceLimit?: (tx: DatabaseTransaction, organizationId: string) => Promise<number | null>,
) {
  return db.transaction(async tx => {
    const member = await adminFor(tx, human);
    if (workspaceLimit) {
      await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, member.organizationId)).for('update');
      const maximum = await workspaceLimit(tx, member.organizationId);
      if (maximum !== null) {
        const [usage] = await tx.select({ count: sql<number>`count(*)::integer` }).from(workspaces)
          .where(and(eq(workspaces.organizationId, member.organizationId), ne(workspaces.status, 'trashed')));
        if (usage.count >= maximum) throw new AppError(409, 'This organization reached its workspace limit.', 'workspace_limit');
      }
    }
    const [workspace] = await tx.insert(workspaces).values({
      ...input, organizationId: member.organizationId, createdBy: human.id, slug: slug(input.name),
    }).returning();
    await tx.insert(auditLogs).values({ organizationId: member.organizationId, actorId: human.id, action: 'workspace.created', subjectId: workspace.id });
    return workspace;
  });
}

export async function inviteMember(db: Database, human: Human, workspaceId: string, input: z.infer<typeof inviteInput>) {
  const token = randomToken();
  await db.transaction(async tx => {
    const workspace = await mutableWorkspace(tx, human, workspaceId, 'manage');
    if (workspace.status !== 'active') throw new AppError(409, 'This workspace is archived');
    if (input.accountScope?.length) {
      const owned = await tx.select({ id: socialAccounts.id }).from(socialAccounts)
        .where(and(eq(socialAccounts.workspaceId, workspaceId), inArray(socialAccounts.id, input.accountScope)));
      if (owned.length !== new Set(input.accountScope).size) throw new AppError(400, 'One or more selected social accounts are unavailable.');
    }
    await tx.update(invitations).set({ revokedAt: new Date() }).where(and(
      eq(invitations.workspaceId, workspaceId), eq(invitations.email, input.email),
      isNull(invitations.acceptedAt), isNull(invitations.revokedAt),
    ));
    const [invitation] = await tx.insert(invitations).values({
      ...input, organizationId: workspace.organizationId, workspaceId, createdBy: human.id,
      hash: await tokenHash(token), expiresAt: new Date(Date.now() + 7 * 86400_000),
    }).returning({ id: invitations.id });
    await tx.insert(auditLogs).values({ organizationId: workspace.organizationId, actorId: human.id, action: 'invitation.created', subjectId: invitation.id });
  });
  return token;
}

export async function acceptInvitation(db: Database, human: Human, token: string) {
  const hash = await tokenHash(token);
  return db.transaction(async tx => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, human.id)).for('update');
    const [invitation] = await tx.select().from(invitations).where(and(
      eq(invitations.hash, hash), eq(invitations.email, human.email.toLowerCase()),
      isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, new Date()),
    )).for('update');
    if (!invitation) throw new AppError(404, 'Invitation unavailable');
    const [workspace] = await tx.select().from(workspaces).where(and(
      eq(workspaces.id, invitation.workspaceId), eq(workspaces.organizationId, invitation.organizationId), eq(workspaces.status, 'active'),
    ));
    if (!workspace) throw new AppError(404, 'Workspace unavailable');
    const existing = await organizationFor(tx, human);
    if (existing && existing.organizationId !== invitation.organizationId) {
      throw new AppError(409, 'Your account already belongs to another organization');
    }
    if (!existing) await tx.insert(memberships).values({ organizationId: invitation.organizationId, role: 'member', userId: human.id });
    if (existing?.role !== 'admin') {
      await tx.insert(workspaceMembers).values({
        workspaceId: workspace.id, organizationId: invitation.organizationId, userId: human.id, role: invitation.role,
        accountScope: invitation.accountScope, canSelfApprove: invitation.role === 'editor' && invitation.canSelfApprove,
      }).onConflictDoNothing();
    }
    await tx.update(invitations).set({ acceptedAt: new Date() }).where(eq(invitations.id, invitation.id));
    await tx.insert(auditLogs).values({ organizationId: invitation.organizationId, actorId: human.id, action: 'invitation.accepted', subjectId: invitation.id });
    return workspace;
  });
}

/** What an invitation offers, for the person holding its link. Reveals nothing once it is used, revoked or expired. */
export async function invitationPreview(db: Database, human: Human, token: string) {
  const [row] = await db.select({
    email: invitations.email, name: invitations.name, role: invitations.role, expiresAt: invitations.expiresAt,
    workspace: workspaces.name, workspaceImage: workspaces.image, requiresApproval: workspaces.requiresApproval, inviter: users.name, inviterImage: users.image,
  }).from(invitations)
    .innerJoin(workspaces, and(eq(workspaces.id, invitations.workspaceId), eq(workspaces.status, 'active')))
    .innerJoin(users, eq(users.id, invitations.createdBy))
    .where(and(eq(invitations.hash, await tokenHash(token)), isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, new Date())));
  if (!row) throw new AppError(404, 'This invitation is no longer available. Ask for a new link.');
  return { ...row, expiresAt: row.expiresAt.toISOString(), matches: row.email.toLowerCase() === human.email.toLowerCase() };
}

export async function resetFromMaintenance(db: Database, token: string, password: string) {
  const hash = await tokenHash(token);
  const conditions = and(eq(maintenanceTokens.hash, hash), eq(maintenanceTokens.purpose, 'reset'),
    isNull(maintenanceTokens.consumedAt), gt(maintenanceTokens.expiresAt, new Date()));
  const [candidate] = await db.select({ userId: maintenanceTokens.userId }).from(maintenanceTokens).where(conditions);
  if (!candidate?.userId) throw new AppError(404, 'Reset link unavailable');
  const passwordHash = await hashPassword(password);
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(810015, 1)`);
    const [used] = await tx.update(maintenanceTokens).set({ consumedAt: new Date() }).where(conditions).returning();
    if (!used?.userId) throw new AppError(404, 'Reset link unavailable');
    const modified = await tx.update(authAccounts).set({ password: passwordHash, updatedAt: new Date() })
      .where(and(eq(authAccounts.userId, used.userId), eq(authAccounts.providerId, 'credential'))).returning({ id: authAccounts.id });
    if (!modified.length) throw new AppError(404, 'Password account unavailable');
    await tx.delete(sessions).where(eq(sessions.userId, used.userId));
    await tx.update(maintenanceTokens).set({ consumedAt: new Date() })
      .where(and(eq(maintenanceTokens.userId, used.userId), isNull(maintenanceTokens.consumedAt)));
    await tx.insert(auditLogs).values({ actorId: used.userId, action: 'maintenance.reset.completed', subjectId: used.userId });
  });
}

export async function listWorkspaceMembers(db: Database, human: Human, workspaceId: string) {
  const workspace = await workspaceAccess(db, human, workspaceId, 'manage');
  const lastActive = sql<Date | null>`(select max(${sessions.updatedAt}) from ${sessions} where ${sessions.userId} = ${users.id})`;
  const admins = await db.select({ id: users.id, name: users.name, email: users.email, image: users.image, lastActive })
    .from(memberships).innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.organizationId, workspace.organizationId), eq(memberships.role, 'admin')));
  const scoped = await db.select({ id: users.id, name: users.name, email: users.email, image: users.image, lastActive, role: workspaceMembers.role,
    accountScope: workspaceMembers.accountScope, canSelfApprove: workspaceMembers.canSelfApprove })
    .from(workspaceMembers).innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.organizationId, workspace.organizationId)));
  const adminIds = new Set(admins.map(admin => admin.id));
  const pending = await db.select({ id: invitations.id, email: invitations.email, name: invitations.name, role: invitations.role,
    expiresAt: invitations.expiresAt, createdAt: invitations.createdAt, invitedBy: users.name, accountScope: invitations.accountScope })
    .from(invitations).leftJoin(users, eq(users.id, invitations.createdBy))
    .where(and(eq(invitations.workspaceId, workspace.id), eq(invitations.organizationId, workspace.organizationId),
      isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, new Date())))
    .orderBy(invitations.createdAt);
  const accounts = await db.select({ id: socialAccounts.id, label: socialAccounts.label, provider: socialAccounts.provider, username: socialAccounts.username })
    .from(socialAccounts).where(and(eq(socialAccounts.workspaceId, workspace.id), ne(socialAccounts.status, 'disconnected')));
  return {
    members: [
      ...admins.map(admin => ({ ...admin, role: 'admin' as const, accountScope: null, canSelfApprove: false })),
      ...scoped.filter(member => !adminIds.has(member.id)),
    ],
    invitations: pending,
    accounts,
  };
}

export async function revokeInvitation(db: Database, human: Human, workspaceId: string, invitationId: string) {
  return db.transaction(async tx => {
    const workspace = await workspaceAccess(tx, human, workspaceId, 'manage');
    const [revoked] = await tx.update(invitations).set({ revokedAt: new Date() }).where(and(
      eq(invitations.id, invitationId), eq(invitations.workspaceId, workspaceId), eq(invitations.organizationId, workspace.organizationId),
      isNull(invitations.acceptedAt), isNull(invitations.revokedAt),
    )).returning({ id: invitations.id });
    if (!revoked) throw new AppError(404, 'Pending invitation not found');
    await tx.insert(auditLogs).values({ organizationId: workspace.organizationId, actorId: human.id, action: 'invitation.revoked', subjectId: invitationId });
  });
}

export async function setWorkspaceArchived(db: Database, human: Human, workspaceId: string, archived: boolean) {
  return db.transaction(async tx => {
    const workspace = await workspaceAccess(tx, human, workspaceId, 'manage');
    const status = archived ? 'archived' : 'active';
    const oldStatus = archived ? 'active' : 'archived';
    const [changed] = await tx.update(workspaces).set({ status, archivedAt: archived ? new Date() : null, updatedAt: new Date() })
      .where(and(eq(workspaces.id, workspaceId), eq(workspaces.organizationId, workspace.organizationId), eq(workspaces.status, oldStatus)))
      .returning();
    if (!changed) throw new AppError(409, 'Workspace already has that status');
    if (archived) {
      const jobs = await tx.update(schema.scheduledJobs).set({ status: 'complete' })
        .where(and(eq(schema.scheduledJobs.workspaceId, workspaceId), eq(schema.scheduledJobs.status, 'pending')))
        .returning({ targetId: schema.scheduledJobs.targetId });
      if (jobs.length) {
        const affected = await tx.update(schema.postTargets).set({
          status: 'failed', failure: 'workspace_inactive', updatedAt: new Date(),
        }).where(inArray(schema.postTargets.id, jobs.map(job => job.targetId))).returning({ postId: schema.postTargets.postId });
        const postIds = [...new Set(affected.map(item => item.postId))];
        for (const id of postIds) await syncPostState(tx, { id, workspaceId, organizationId: workspace.organizationId });
      }
    }

    await tx.insert(auditLogs).values({
      organizationId: workspace.organizationId, actorId: human.id, action: `workspace.${archived ? 'archived' : 'restored'}`, subjectId: workspaceId,
    });
    return changed;
  });
}
