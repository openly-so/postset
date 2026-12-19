import type { Vault } from '../auth/secrets.ts';
import { adminPage, type PageInput } from './admin-pagination.ts';
import { writeOnce, type Idempotency } from './idempotency.ts';
import { and, desc, eq, exists, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { randomToken, tokenHash } from '../auth/secrets.ts';
import { scopes, type Scope, type createAccessInput } from '../contracts/access.ts';
import type { agentUpdate } from '../contracts/admin-catalog.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import {
  accessCredentials, accessWorkspaceGrants, auditLogs, inboxMessages, inboxThreads, oauthCodes, oauthFamilies, oauthInteractions, oauthTokens, organizationMemberships,
  socialAccounts, users, workspaces,
} from '../database/schema.ts';
import type { Capability } from '../contracts/capabilities.ts';
import { AppError, adminFor, type Access, type Human } from './identity.ts';

export type AccessPrincipal = NonNullable<Human['delegation']>;
type Store = Database | DatabaseTransaction;
type Credential = typeof accessCredentials.$inferSelect;
type Family = typeof oauthFamilies.$inferSelect;

export function requireScope(subject: Human, scope: Scope) {
  if (subject.delegation && !subject.delegation.scopes.includes(scope)) {
    throw new AppError(403, 'The credential does not have the scope required for this request.', 'insufficient_scope');
  }
}

export function capabilityFor(check: () => void): Capability {
  try {
    check();
    return { allowed: true, code: null, reason: null };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { allowed: false, code: error.code, reason: error.message };
  }
}

export function requireCapability(capability: Capability) {
  if (!capability.allowed) throw new AppError(409, capability.reason, capability.code);
}

export function needsReview(access: Access & { requiresApproval: boolean }) {
  return access.role === 'editor' && access.requiresApproval && !access.canSelfApprove;
}

export function requireDirectPublication(access: Access & { requiresApproval: boolean }) {
  if (needsReview(access)) throw new AppError(403, 'A reviewer must approve this post before it can go out.', 'approval_required');
}

export function requireScheduleScope(subject: Human, immediate: boolean) {
  requireScope(subject, immediate ? 'posts:publish' : 'posts:schedule');
}

export function onlyHuman(subject: Human) {
  if (subject.delegation) throw new AppError(403, 'This action requires an interactive account session.', 'human_session_required');
}

async function validateWorkspaceGrants(tx: DatabaseTransaction, organizationId: string,
  grants: z.infer<typeof createAccessInput>['workspaces']) {
  const ids = grants.map(grant => grant.workspaceId);
  const permitted = await tx.select({ id: workspaces.id }).from(workspaces)
    .where(and(eq(workspaces.organizationId, organizationId), eq(workspaces.status, 'active'), inArray(workspaces.id, ids)));
  if (permitted.length !== ids.length) throw new AppError(400, 'One or more selected workspaces are unavailable.');
  for (const grant of grants) {
    if (!grant.accountScope?.length) continue;
    const accounts = await tx.select({ id: socialAccounts.id }).from(socialAccounts)
      .where(and(eq(socialAccounts.organizationId, organizationId), eq(socialAccounts.workspaceId, grant.workspaceId),
        inArray(socialAccounts.id, grant.accountScope)));
    if (accounts.length !== new Set(grant.accountScope).size) throw new AppError(400, 'One or more selected social accounts are unavailable.');
  }
}

/** Checks the grants against the organization and stores a credential with them. */
export async function insertCredential(tx: DatabaseTransaction, organizationId: string, human: Human, input: z.infer<typeof createAccessInput>,
  key: string | null, clientId: string | null) {
  await validateWorkspaceGrants(tx, organizationId, input.workspaces);
  const [credential] = await tx.insert(accessCredentials).values({
    organizationId, ownerId: human.id, kind: input.kind, name: input.name,
    scopes: input.scopes, digest: key ? await tokenHash(key) : null, hint: key ? key.slice(-4) : null, clientId,
    redirectUri: input.kind === 'agent' ? input.redirectUri : null,
  }).onConflictDoNothing().returning();
  if (!credential) throw new AppError(409, 'This OAuth client already has a grant for this organization.');
  await tx.insert(accessWorkspaceGrants).values(input.workspaces.map(grant => ({ ...grant, organizationId, credentialId: credential.id })));
  await tx.insert(auditLogs).values({ organizationId, actorId: human.id, action: 'access.created', subjectId: credential.id, credentialId: credential.id });
  return credential;
}

export async function makeCredential(db: Database, human: Human, input: z.infer<typeof createAccessInput>,
  idempotency?: { request: Idempotency; vault: Vault; route?: string }, verify?: () => Promise<unknown>) {
  onlyHuman(human);
  return db.transaction(async tx => {
    const admin = await adminFor(tx, human);
    return writeOnce(tx, human, admin.organizationId, idempotency?.route ?? 'POST /api/v1/access', idempotency?.request, async () => {
      await verify?.();
      const key = input.kind === 'api_key' ? `psk_${randomToken()}` : null;
      const clientId = input.kind === 'agent' ? input.clientId ?? `postset_${randomToken()}` : null;
      const credential = await insertCredential(tx, admin.organizationId, human, input, key, clientId);
      return { id: credential.id, name: credential.name, clientId, key };
    }, { vault: idempotency?.vault });
  });
}

const activityVerbs: Record<string, [string, string]> = {
  'draft.created': ['Drafted', 'post'], 'draft.updated': ['Edited', 'draft'], 'draft.deleted': ['Deleted', 'draft'],
  'post.scheduled': ['Scheduled', 'post'], 'post.rescheduled': ['Rescheduled', 'post'], 'post.target.reconciled': ['Checked', 'post'],
  'inbox.reply.reconciled': ['Checked', 'reply'],
};

const credentialMetadata = {
  id: accessCredentials.id, name: accessCredentials.name, clientId: accessCredentials.clientId,
  kind: accessCredentials.kind, scopes: accessCredentials.scopes, redirectUri: accessCredentials.redirectUri,
  revokedAt: accessCredentials.revokedAt, createdAt: accessCredentials.createdAt, hint: accessCredentials.hint,
  lastUsedAt: accessCredentials.lastUsedAt, createdBy: users.name,
};

/** Credentials in the admin's organization with their workspace grants, creator, last use and latest action. */
export async function listCredentials(db: Database, human: Human) {
  onlyHuman(human);
  const admin = await adminFor(db, human);
  const credentials = await db.select(credentialMetadata).from(accessCredentials).leftJoin(users, eq(users.id, accessCredentials.ownerId))
    .where(eq(accessCredentials.organizationId, admin.organizationId)).orderBy(desc(accessCredentials.createdAt));
  const ids = credentials.map(credential => credential.id);
  if (!ids.length) return [];
  const since = new Date(Date.now() - 30 * 86400_000);
  const [grants, actions, replies] = await Promise.all([
    db.select({
      credentialId: accessWorkspaceGrants.credentialId, workspaceId: workspaces.id, workspace: workspaces.name, image: workspaces.image,
      role: accessWorkspaceGrants.role, canSelfApprove: accessWorkspaceGrants.canSelfApprove, accounts: accessWorkspaceGrants.accountScope,
    }).from(accessWorkspaceGrants).innerJoin(workspaces, eq(workspaces.id, accessWorkspaceGrants.workspaceId))
      .where(inArray(accessWorkspaceGrants.credentialId, ids)).orderBy(workspaces.name),
    db.select({ credentialId: auditLogs.credentialId, action: auditLogs.action, total: sql<number>`count(*)::int`, at: sql<Date>`max(${auditLogs.createdAt})` })
      .from(auditLogs).where(and(inArray(auditLogs.credentialId, ids), inArray(auditLogs.action, Object.keys(activityVerbs)), gt(auditLogs.createdAt, since)))
      .groupBy(auditLogs.credentialId, auditLogs.action),
    db.select({ credentialId: inboxMessages.credentialId, total: sql<number>`count(*)::int`, at: sql<Date>`max(${inboxMessages.createdAt})` })
      .from(inboxMessages).where(and(inArray(inboxMessages.credentialId, ids), eq(inboxMessages.direction, 'outbound'), gt(inboxMessages.createdAt, since)))
      .groupBy(inboxMessages.credentialId),
  ]);
  const plural = (total: number, noun: string) => `${total} ${noun}${total === 1 ? '' : 's'}`;
  const latest = new Map<string, { text: string; at: Date }>();
  const offer = (id: string | null, text: string, at: Date) => {
    if (!id) return;
    const current = latest.get(id);
    if (!current || new Date(at) > current.at) latest.set(id, { text, at: new Date(at) });
  };
  for (const row of actions) { const [verb, noun] = activityVerbs[row.action]; offer(row.credentialId, `${verb} ${plural(row.total, noun)}`, row.at); }
  for (const row of replies) offer(row.credentialId, `Replied to ${plural(row.total, 'message')}`, row.at);
  return credentials.map(credential => ({
    ...credential,
    workspaces: grants.filter(grant => grant.credentialId === credential.id).map(({ accounts, ...grant }) => ({ ...grant, credentialId: undefined, accounts: accounts?.length ?? null })),
    lastActivity: latest.get(credential.id) ?? null,
  }));
}

// Touch at most once a minute, so busy integrations don't write on every request.
export async function recordCredentialUse(db: Store, id: string) {
  const now = new Date();
  await db.update(accessCredentials).set({ lastUsedAt: now }).where(and(eq(accessCredentials.id, id),
    or(isNull(accessCredentials.lastUsedAt), lt(accessCredentials.lastUsedAt, new Date(now.getTime() - 60_000)))));
}

async function workspaceGrants(db: Database, ids: string[]) {
  if (!ids.length) return [];
  return db.select({ credentialId: accessWorkspaceGrants.credentialId, workspaceId: accessWorkspaceGrants.workspaceId,
    role: accessWorkspaceGrants.role, accountScope: accessWorkspaceGrants.accountScope, canSelfApprove: accessWorkspaceGrants.canSelfApprove })
    .from(accessWorkspaceGrants).where(inArray(accessWorkspaceGrants.credentialId, ids)).orderBy(accessWorkspaceGrants.workspaceId);
}

export async function listCredentialCatalog(db: Database, human: Human, kind: Credential['kind'], vault: Vault, input: PageInput) {
  const admin = await adminFor(db, human);
  const page = await adminPage(vault, [human.id, admin.organizationId, kind], input, accessCredentials.createdAt, accessCredentials.id);
  const rows = await db.select({ ...credentialMetadata, cursorTime: page.cursorTime }).from(accessCredentials)
    .leftJoin(users, eq(users.id, accessCredentials.ownerId))
    .where(and(eq(accessCredentials.organizationId, admin.organizationId), eq(accessCredentials.kind, kind), page.where))
    .orderBy(...page.sort).limit(page.fetchLimit);
  const { items, pagination } = await page.finish(rows);
  const grants = await workspaceGrants(db, items.map(item => item.id));
  return {
    items: items.map(item => ({
      ...item, workspaces: grants.filter(grant => grant.credentialId === item.id)
        .map(({ workspaceId, role, accountScope, canSelfApprove }) => ({ workspaceId, role, accountScope, canSelfApprove })),
    })),
    pagination,
  };
}

export async function readAgent(db: Database, human: Human, agentId: string, vault: Vault, input: PageInput) {
  const admin = await adminFor(db, human);
  const [agent] = await db.select(credentialMetadata).from(accessCredentials).leftJoin(users, eq(users.id, accessCredentials.ownerId))
    .where(and(eq(accessCredentials.organizationId, admin.organizationId), eq(accessCredentials.kind, 'agent'), eq(accessCredentials.id, agentId)));
  if (!agent) throw new AppError(404, 'Agent not found.', 'not_found');
  const page = await adminPage(vault, [human.id, admin.organizationId, 'agent-authorizations', agent.id],
    input, oauthFamilies.expiresAt, oauthFamilies.id);
  const [grants, authorizations] = await Promise.all([
    workspaceGrants(db, [agent.id]),
    db.select({ id: oauthFamilies.id, scopes: oauthFamilies.scopes, expiresAt: oauthFamilies.expiresAt,
      revokedAt: oauthFamilies.revokedAt, cursorTime: page.cursorTime })
      .from(oauthFamilies).where(and(eq(oauthFamilies.credentialId, agent.id), page.where))
      .orderBy(...page.sort).limit(page.fetchLimit),
  ]);
  const { items, pagination } = await page.finish(authorizations);
  return {
    agent: { ...agent, workspaces: grants.map(({ workspaceId, role, accountScope, canSelfApprove }) =>
      ({ workspaceId, role, accountScope, canSelfApprove })) },
    authorizations: items, pagination,
  };
}

async function invalidateAgentAuthorization(tx: DatabaseTransaction, agentId: string, now: Date) {
  await tx.delete(oauthInteractions).where(eq(oauthInteractions.credentialId, agentId));
  await tx.delete(oauthCodes).where(eq(oauthCodes.credentialId, agentId));
  await tx.update(oauthFamilies).set({ revokedAt: now })
    .where(and(eq(oauthFamilies.credentialId, agentId), isNull(oauthFamilies.revokedAt)));
}

export async function updateAgent(db: Database, human: Human, agentId: string, input: z.infer<typeof agentUpdate>, idempotency: Idempotency) {
  return db.transaction(async tx => {
    const { organizationId } = await adminFor(tx, human);
    return writeOnce(tx, human, organizationId, `PATCH /api/v1/agents/${agentId.toLowerCase()}`, idempotency, async () => {
      const [agent] = await tx.select({ id: accessCredentials.id }).from(accessCredentials)
        .where(and(eq(accessCredentials.id, agentId), eq(accessCredentials.organizationId, organizationId),
          eq(accessCredentials.kind, 'agent'), isNull(accessCredentials.revokedAt))).for('update');
      if (!agent) throw new AppError(404, 'Active agent not found.', 'not_found');
      if (input.scopes) await tx.update(accessCredentials).set({ scopes: input.scopes }).where(eq(accessCredentials.id, agent.id));
      if (input.workspaces) {
        await validateWorkspaceGrants(tx, organizationId, input.workspaces);
        await tx.delete(accessWorkspaceGrants).where(eq(accessWorkspaceGrants.credentialId, agent.id));
        await tx.insert(accessWorkspaceGrants).values(input.workspaces.map(grant => ({ ...grant, organizationId, credentialId: agent.id })));
      }
      // A prior consent did not cover the new grants. Require a fresh OAuth flow.
      await invalidateAgentAuthorization(tx, agent.id, new Date());
      await tx.insert(auditLogs).values({ organizationId, actorId: human.id, action: 'access.updated', subjectId: agent.id, credentialId: agent.id });
    });
  });
}

export async function revokeCredential(db: Database, human: Human, id: string, idempotency?: Idempotency, kind?: Credential['kind']) {
  onlyHuman(human);
  await db.transaction(async tx => {
    const admin = await adminFor(tx, human);
    if (kind) {
      const [target] = await tx.select({ id: accessCredentials.id }).from(accessCredentials).where(and(
        eq(accessCredentials.id, id), eq(accessCredentials.organizationId, admin.organizationId), eq(accessCredentials.kind, kind),
      ));
      if (!target) throw new AppError(404, 'Credential not found.', 'not_found');
    }
    return writeOnce(tx, human, admin.organizationId, `POST /api/v1/access/${id.toLowerCase()}/revoke`, idempotency, async () => {
      const now = new Date();
      const [credential] = await tx.update(accessCredentials).set({ revokedAt: now }).where(and(
        eq(accessCredentials.id, id), eq(accessCredentials.organizationId, admin.organizationId), isNull(accessCredentials.revokedAt),
      )).returning({ id: accessCredentials.id, kind: accessCredentials.kind });
      if (!credential) throw new AppError(404, 'Active credential not found.', 'not_found');
      if (credential.kind === 'agent') {
        await invalidateAgentAuthorization(tx, credential.id, now);
        await tx.update(inboxThreads).set({ assignedAgentId: null }).where(eq(inboxThreads.assignedAgentId, credential.id));
      }
      await tx.insert(auditLogs).values({ organizationId: admin.organizationId, actorId: human.id, action: 'access.revoked',
        subjectId: credential.id, credentialId: credential.id });
    });
  });
}

export async function revokeAgentAuthorization(db: Database, human: Human, agentId: string, authorizationId: string, idempotency: Idempotency) {
  await db.transaction(async tx => {
    const { organizationId } = await adminFor(tx, human);
    const operation = `DELETE /api/v1/agents/${agentId.toLowerCase()}/credentials/${authorizationId.toLowerCase()}`;
    return writeOnce(tx, human, organizationId, operation, idempotency, async () => {
      const [agent] = await tx.select({ id: accessCredentials.id }).from(accessCredentials).where(and(
        eq(accessCredentials.organizationId, organizationId), eq(accessCredentials.id, agentId), eq(accessCredentials.kind, 'agent'),
      )).for('update');
      if (!agent) throw new AppError(404, 'Agent not found.', 'not_found');
      const [authorization] = await tx.update(oauthFamilies).set({ revokedAt: new Date() }).where(and(
        eq(oauthFamilies.id, authorizationId), eq(oauthFamilies.credentialId, agent.id), isNull(oauthFamilies.revokedAt),
      )).returning({ id: oauthFamilies.id });
      if (!authorization) throw new AppError(404, 'Active authorization not found.', 'not_found');
      await tx.insert(auditLogs).values({ organizationId, actorId: human.id, action: 'agent.authorization_revoked',
        subjectId: authorization.id, credentialId: agent.id });
    });
  });
}

async function principal(db: Store, credential: Credential, family?: Family): Promise<(Human & { delegation: AccessPrincipal }) | null> {
  if (credential.revokedAt || (credential.kind === 'agent' && !family) || (credential.kind === 'api_key' && family)) return null;
  if (family && (family.revokedAt || family.expiresAt <= new Date() || family.credentialId !== credential.id)) return null;
  const [owner] = await db.select({ id: users.id, email: users.email, name: users.name, emailVerified: users.emailVerified })
    .from(users).innerJoin(organizationMemberships, eq(users.id, organizationMemberships.userId))
    .where(and(eq(users.id, credential.ownerId), eq(organizationMemberships.organizationId, credential.organizationId)));
  if (!owner) return null;
  // Workspace access is capped by the owner's live membership. A separate authorizer must still be an admin.
  if (family && family.authorizerId !== owner.id) {
    const [authorizer] = await db.select().from(organizationMemberships).where(and(
      eq(organizationMemberships.userId, family.authorizerId), eq(organizationMemberships.organizationId, credential.organizationId)));
    if (authorizer?.role !== 'admin') return null;
  }
  const liveFamily = family ? db.select({ id: oauthFamilies.id }).from(oauthFamilies).where(and(
    eq(oauthFamilies.id, family.id), eq(oauthFamilies.credentialId, credential.id), isNull(oauthFamilies.revokedAt),
    gt(oauthFamilies.expiresAt, new Date()),
  )) : undefined;
  // Read grants and verify the prior authorization in a single snapshot.
  const grants = await db.select({ workspaceId: accessWorkspaceGrants.workspaceId, role: accessWorkspaceGrants.role,
    accountScope: accessWorkspaceGrants.accountScope, canSelfApprove: accessWorkspaceGrants.canSelfApprove })
    .from(accessWorkspaceGrants).innerJoin(accessCredentials, eq(accessCredentials.id, accessWorkspaceGrants.credentialId))
    .where(and(eq(accessWorkspaceGrants.credentialId, credential.id), isNull(accessCredentials.revokedAt),
      liveFamily ? exists(liveFamily) : undefined));
  const allowed = scopes.filter(scope => credential.scopes.includes(scope) && (!family || family.scopes.includes(scope)));
  if (!allowed.length || !grants.length) return null;
  return {
    ...owner, delegation: {
      id: credential.id, kind: credential.kind, organizationId: credential.organizationId,
      familyId: family?.id, scopes: allowed, grants,
    },
  };
}

export async function principalForKey(db: Store, key: string) {
  if (!/^psk_[\w-]{43}$/.test(key)) return null;
  const [credential] = await db.select().from(accessCredentials).where(and(
    eq(accessCredentials.digest, await tokenHash(key)), eq(accessCredentials.kind, 'api_key')));
  return credential ? principal(db, credential) : null;
}

export async function principalForAgentToken(db: Store, token: string, resource: string) {
  if (!/^pat_[\w-]{43}$/.test(token)) return null;
  const [record] = await db.select({ family: oauthFamilies, credential: accessCredentials })
    .from(oauthTokens).innerJoin(oauthFamilies, eq(oauthTokens.familyId, oauthFamilies.id))
    .innerJoin(accessCredentials, eq(oauthFamilies.credentialId, accessCredentials.id))
    .where(and(eq(oauthTokens.digest, await tokenHash(token)), eq(oauthTokens.kind, 'access'),
      gt(oauthTokens.expiresAt, new Date()), eq(oauthFamilies.resource, resource)));
  return record ? principal(db, record.credential, record.family) : null;
}

export async function principalForJob(db: Store, id: string, familyId: string | null) {
  const [credential] = await db.select().from(accessCredentials).where(eq(accessCredentials.id, id));
  if (!credential) return null;
  const family = familyId ? (await db.select().from(oauthFamilies).where(eq(oauthFamilies.id, familyId)))[0] : undefined;
  return principal(db, credential, family);
}
