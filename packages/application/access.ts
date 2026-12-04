import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import type { z } from 'zod';
import { randomToken, tokenHash } from '../auth/secrets.ts';
import { scopes, type Scope, type createAccessInput } from '../contracts/access.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import {
  accessCredentials, accessWorkspaceGrants, auditLogs, oauthFamilies, oauthTokens, organizationMemberships,
  socialAccounts, users, workspaces,
} from '../database/schema.ts';
import { AppError, adminFor, type Human } from './identity.ts';

export type AccessPrincipal = NonNullable<Human['delegation']>;
type Store = Database | DatabaseTransaction;
type Credential = typeof accessCredentials.$inferSelect;
type Family = typeof oauthFamilies.$inferSelect;

export function requireScope(subject: Human, scope: Scope) {
  if (subject.delegation && !subject.delegation.scopes.includes(scope)) {
    throw new AppError(403, 'The credential does not have the scope required for this request.', 'insufficient_scope');
  }
}

export function onlyHuman(subject: Human) {
  if (subject.delegation) throw new AppError(403, 'This action requires an interactive account session.');
}

export async function makeCredential(db: Database, human: Human, input: z.infer<typeof createAccessInput>) {
  onlyHuman(human);
  const admin = await adminFor(db, human);
  const key = input.kind === 'api_key' ? `psk_${randomToken()}` : null;
  const clientId = input.kind === 'agent' ? input.clientId ?? `postset_${randomToken()}` : null;
  return db.transaction(async tx => {
    const ids = input.workspaces.map(grant => grant.workspaceId);
    const permitted = await tx.select({ id: workspaces.id }).from(workspaces)
      .where(and(eq(workspaces.organizationId, admin.organizationId), eq(workspaces.status, 'active'), inArray(workspaces.id, ids)));
    if (permitted.length !== ids.length) throw new AppError(400, 'One or more selected workspaces are unavailable.');
    for (const grant of input.workspaces) {
      if (!grant.accountScope?.length) continue;
      const accounts = await tx.select({ id: socialAccounts.id }).from(socialAccounts)
        .where(and(eq(socialAccounts.workspaceId, grant.workspaceId), inArray(socialAccounts.id, grant.accountScope)));
      if (accounts.length !== new Set(grant.accountScope).size) throw new AppError(400, 'One or more selected social accounts are unavailable.');
    }
    const [credential] = await tx.insert(accessCredentials).values({
      organizationId: admin.organizationId, ownerId: human.id, kind: input.kind, name: input.name,
      scopes: input.scopes, digest: key ? await tokenHash(key) : null, clientId,
      redirectUri: input.kind === 'agent' ? input.redirectUri : null,
    }).onConflictDoNothing().returning();
    if (!credential) throw new AppError(409, 'This OAuth client already has a grant for this organization.');
    await tx.insert(accessWorkspaceGrants).values(input.workspaces.map(grant => ({ ...grant, organizationId: admin.organizationId, credentialId: credential.id })));
    await tx.insert(auditLogs).values({ organizationId: admin.organizationId, actorId: human.id, action: 'access.created', subjectId: credential.id, credentialId: credential.id });
    return { id: credential.id, name: credential.name, clientId, key };
  });
}

export async function listCredentials(db: Database, human: Human) {
  onlyHuman(human);
  const admin = await adminFor(db, human);
  return db.select({
    id: accessCredentials.id, name: accessCredentials.name, clientId: accessCredentials.clientId,
    kind: accessCredentials.kind, scopes: accessCredentials.scopes, redirectUri: accessCredentials.redirectUri,
    revokedAt: accessCredentials.revokedAt, createdAt: accessCredentials.createdAt,
  }).from(accessCredentials).where(eq(accessCredentials.organizationId, admin.organizationId));
}

export async function revokeCredential(db: Database, human: Human, id: string) {
  onlyHuman(human);
  const admin = await adminFor(db, human);
  await db.transaction(async tx => {
    const [credential] = await tx.update(accessCredentials).set({ revokedAt: new Date() })
      .where(and(eq(accessCredentials.id, id), eq(accessCredentials.organizationId, admin.organizationId), isNull(accessCredentials.revokedAt))).returning();
    if (!credential) throw new AppError(404, 'Active credential not found.');
    await tx.insert(auditLogs).values({ organizationId: admin.organizationId, actorId: human.id, action: 'access.revoked', subjectId: credential.id, credentialId: credential.id });
  });
}

async function principal(db: Store, credential: Credential, family?: Family): Promise<Human | null> {
  if (credential.revokedAt || (credential.kind === 'agent' && !family) || (credential.kind === 'api_key' && family)) return null;
  if (family && (family.revokedAt || family.expiresAt <= new Date() || family.credentialId !== credential.id)) return null;
  const [owner] = await db.select({ user: users, role: organizationMemberships.role })
    .from(users).innerJoin(organizationMemberships, eq(users.id, organizationMemberships.userId))
    .where(and(eq(users.id, credential.ownerId), eq(organizationMemberships.organizationId, credential.organizationId)));
  if (!owner || owner.role !== 'admin') return null;
  if (family) {
    const [authorizer] = await db.select().from(organizationMemberships).where(and(
      eq(organizationMemberships.userId, family.authorizerId), eq(organizationMemberships.organizationId, credential.organizationId)));
    if (authorizer?.role !== 'admin') return null;
  }
  const grants = await db.select().from(accessWorkspaceGrants).where(eq(accessWorkspaceGrants.credentialId, credential.id));
  const allowed = scopes.filter(scope => credential.scopes.includes(scope) && (!family || family.scopes.includes(scope)));
  if (!allowed.length || !grants.length) return null;
  return {
    ...owner.user, delegation: {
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
