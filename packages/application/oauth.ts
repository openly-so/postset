import { and, eq, gt, inArray, isNull, lt, ne } from 'drizzle-orm';
import { z } from 'zod';
import { randomToken, tokenHash } from '../auth/secrets.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { accessCredentials, accessWorkspaceGrants, auditLogs, oauthCodes, oauthFamilies, oauthInteractions, oauthTokens, socialAccounts, workspaces } from '../database/schema.ts';
import { AppError, adminFor, type Human } from './identity.ts';
import type { Vault } from '../auth/secrets.ts';
import { writeOnce, type Idempotency } from './idempotency.ts';
import { insertCredential } from './access.ts';
import { grantWorkspace, scopes as allScopes } from '../contracts/access.ts';
import { users } from '../database/schema.ts';

const challenge = /^[A-Za-z0-9_-]{43}$/;
const verifier = /^[A-Za-z0-9._~-]{43,128}$/;
const accessTtl = 900;
const refreshDays = 30;
export type ClientDocumentReader = (url: string) => Promise<unknown>;
const clientDocument = z.object({
  client_id: z.string().max(2048), client_name: z.string().trim().min(1).max(100),
  redirect_uris: z.array(z.string().max(2048)).min(1).max(20),
  token_endpoint_auth_method: z.literal('none').optional(),
});

export async function verifyClientDocument(clientId: string, callback: string, read?: ClientDocumentReader): Promise<z.infer<typeof clientDocument>> {
  if (!read) throw new AppError(503, 'Client metadata is unavailable in this deployment.', 'invalid_client');
  const raw = await read(clientId).catch(() => undefined);
  const document = clientDocument.safeParse(raw);
  if (!document.success || document.data.client_id !== clientId || !document.data.redirect_uris.includes(callback)) {
    throw new AppError(400, 'The client metadata must publish the same client ID and authorized callback.', 'invalid_client');
  }
  return document.data;
}

/** What an admin chooses for an agent the first time it asks to join. */
export const agentRegistration = z.object({
  name: z.string().trim().min(1).max(100),
  workspaces: z.array(grantWorkspace).min(1).max(25).refine(items => new Set(items.map(item => item.workspaceId)).size === items.length),
});

export const authorizationQuery = z.object({
  response_type: z.literal('code'), client_id: z.string().min(1).max(2048),
  redirect_uri: z.string().min(1).max(2048), code_challenge_method: z.literal('S256'),
  code_challenge: z.string().regex(challenge), resource: z.string().min(1).max(2048),
  state: z.string().max(512).optional(), scope: z.string().max(2048).optional(),
});

export const tokenInput = z.discriminatedUnion('grant_type', [
  z.object({
    grant_type: z.literal('authorization_code'), client_id: z.string().max(2048), resource: z.string().max(2048),
    redirect_uri: z.string().max(2048), code: z.string().regex(/^poc_[A-Za-z0-9_-]{43}$/),
    code_verifier: z.string().regex(verifier),
  }),
  z.object({
    grant_type: z.literal('refresh_token'), client_id: z.string().max(2048), resource: z.string().max(2048),
    refresh_token: z.string().regex(/^prt_[A-Za-z0-9_-]{43}$/),
  }),
]);

export async function authorizationConsent(db: Database, human: Human, input: z.infer<typeof authorizationQuery>, resource: string, read?: ClientDocumentReader) {
  if (input.resource !== resource) throw new AppError(400, 'Invalid OAuth resource.', 'invalid_target');
  const admin = await adminFor(db, human);
  const [client] = await db.select().from(accessCredentials).where(and(
    eq(accessCredentials.clientId, input.client_id), eq(accessCredentials.organizationId, admin.organizationId),
    eq(accessCredentials.kind, 'agent'), isNull(accessCredentials.revokedAt),
  ));
  const [authorizer] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, human.id));
  const requested = input.scope ? [...new Set(input.scope.split(' ').filter(Boolean))] : null;

  // A client that publishes its own metadata can join without being set up first: the admin picks its access here.
  if (!client) {
    if (!input.client_id.startsWith('https://')) throw new AppError(400, 'This OAuth client and callback must be authorized in Settings.', 'invalid_client');
    const document = await verifyClientDocument(input.client_id, input.redirect_uri, read);
    const scopes = requested ?? allScopes.filter(scope => scope !== 'inbox:x_manage');
    if (!scopes.length || scopes.some(scope => !(allScopes as readonly string[]).includes(scope))) throw new AppError(400, 'This agent asked for unknown scopes.', 'invalid_scope');
    const spaces = await db.select({ id: workspaces.id, name: workspaces.name, image: workspaces.image }).from(workspaces)
      .where(and(eq(workspaces.organizationId, admin.organizationId), eq(workspaces.status, 'active'))).orderBy(workspaces.name);
    const accounts = spaces.length ? await db.select({ id: socialAccounts.id, label: socialAccounts.label, provider: socialAccounts.provider,
      username: socialAccounts.username, workspaceId: socialAccounts.workspaceId }).from(socialAccounts)
      .where(and(inArray(socialAccounts.workspaceId, spaces.map(space => space.id)), ne(socialAccounts.status, 'disconnected'))) : [];
    const nonce = await db.transaction(tx =>
      interaction(tx, human, input, resource, scopes, null, { id: input.client_id, name: document.client_name }));
    return {
      registration: true as const, nonce, name: document.client_name, clientId: input.client_id, redirectUri: input.redirect_uri, scopes, authorizer,
      available: spaces.map(space => ({ ...space, accounts: accounts.filter(account => account.workspaceId === space.id).map(account => ({ id: account.id, label: account.label, provider: account.provider, username: account.username })) })),
      workspaces: [],
    };
  }
  if (client.redirectUri !== input.redirect_uri) throw new AppError(400, 'This OAuth client and callback must be authorized in Settings.', 'invalid_client');
  if (input.client_id.startsWith('https://')) await verifyClientDocument(input.client_id, input.redirect_uri, read);
  return db.transaction(async tx => {
    const [current] = await tx.select().from(accessCredentials).where(and(eq(accessCredentials.id, client.id),
      eq(accessCredentials.organizationId, admin.organizationId), isNull(accessCredentials.revokedAt))).for('update');
    if (!current || current.redirectUri !== input.redirect_uri) {
      throw new AppError(400, 'The agent grant changed. Start authorization again.', 'invalid_client');
    }
    const scopes = requested ?? current.scopes;
    if (!scopes.length || scopes.some(scope => !current.scopes.includes(scope))) throw new AppError(400, 'This agent cannot receive the requested scopes.', 'invalid_scope');
    const grants = await tx.select({
      workspaceId: workspaces.id, workspace: workspaces.name, image: workspaces.image, status: workspaces.status, role: accessWorkspaceGrants.role,
      accountScope: accessWorkspaceGrants.accountScope, canSelfApprove: accessWorkspaceGrants.canSelfApprove,
    }).from(accessWorkspaceGrants).innerJoin(workspaces, eq(accessWorkspaceGrants.workspaceId, workspaces.id))
      .where(eq(accessWorkspaceGrants.credentialId, current.id));
    const scopedIds = [...new Set(grants.flatMap(grant => grant.accountScope ?? []))];
    const accounts = scopedIds.length ? await tx.select({ id: socialAccounts.id, label: socialAccounts.label })
      .from(socialAccounts).where(and(eq(socialAccounts.organizationId, admin.organizationId), inArray(socialAccounts.id, scopedIds))) : [];
    const view = grants.map(({ accountScope, ...grant }) => ({
      ...grant, accounts: accountScope ? accountScope.map(id => accounts.find(account => account.id === id)?.label ?? 'Unavailable account') : null,
    }));
    const nonce = await interaction(tx, human, input, resource, scopes, current.id, null);
    return { registration: false as const, nonce, name: current.name, clientId: current.clientId, redirectUri: current.redirectUri, scopes, authorizer, workspaces: view };
  });
}

async function interaction(tx: DatabaseTransaction, human: Human, input: z.infer<typeof authorizationQuery>, resource: string, scopes: string[],
  credentialId: string | null, pending: { id: string; name: string } | null) {
  const nonce = randomToken();
  await tx.delete(oauthInteractions).where(and(eq(oauthInteractions.userId, human.id), lt(oauthInteractions.expiresAt, new Date())));
  await tx.insert(oauthInteractions).values({
    credentialId, clientId: pending?.id ?? null, clientName: pending?.name ?? null, userId: human.id, digest: await tokenHash(nonce),
    redirectUri: input.redirect_uri, challenge: input.code_challenge, resource, scopes, state: input.state, expiresAt: new Date(Date.now() + 300000),
  });
  return nonce;
}

export async function oauthAuthorize(db: Database, human: Human, nonce: string, approved: boolean,
  registration?: z.infer<typeof agentRegistration>, request?: { agentId: string; idempotency: Idempotency; vault: Vault }) {
  const digest = await tokenHash(nonce);
  const code = approved ? 'poc_' + randomToken() : null;
  return db.transaction(async tx => {
    const admin = await adminFor(tx, human);
    const operation = request ? `POST /api/v1/agents/${request.agentId.toLowerCase()}/authorize` : 'POST /api/v1/agents/consent/decision';
    return writeOnce(tx, human, admin.organizationId, operation, request?.idempotency, async () => {
      const activeConsent = and(eq(oauthInteractions.digest, digest), eq(oauthInteractions.userId, human.id),
        gt(oauthInteractions.expiresAt, new Date()), request ? eq(oauthInteractions.credentialId, request.agentId) : undefined);
      const [pending] = await tx.select({ credentialId: oauthInteractions.credentialId }).from(oauthInteractions).where(activeConsent);
      if (!pending) throw new AppError(400, 'This consent request expired. Start authorization again.', 'invalid_request');
      // Match permission updates and token exchange by locking the agent before consuming consent.
      const [locked] = pending.credentialId ? await tx.select().from(accessCredentials).where(and(
        eq(accessCredentials.id, pending.credentialId), eq(accessCredentials.organizationId, admin.organizationId),
        eq(accessCredentials.kind, 'agent'), isNull(accessCredentials.revokedAt),
      )).for('update') : [];
      const [consent] = await tx.delete(oauthInteractions).where(activeConsent).returning();
      if (!consent) throw new AppError(400, 'This consent request expired. Start authorization again.', 'invalid_request');
      let client = locked;
      if (!consent.credentialId && approved) {
        if (!registration || !consent.clientId) throw new AppError(400, 'Choose at least one workspace for this agent.', 'invalid_request');
        client = await insertCredential(tx, admin.organizationId, human, {
          kind: 'agent', name: registration.name, scopes: consent.scopes as (typeof allScopes)[number][], workspaces: registration.workspaces,
          redirectUri: consent.redirectUri, clientId: consent.clientId,
        }, null, consent.clientId);
      }
      if (!consent.credentialId && !approved) {
        const callback = new URL(consent.redirectUri);
        if (consent.state !== null) callback.searchParams.set('state', consent.state);
        callback.searchParams.set('error', 'access_denied');
        return callback.href;
      }
      if (!client || consent.scopes.some(scope => !client.scopes.includes(scope))) {
        throw new AppError(400, 'The agent grant changed. Start authorization again.', 'invalid_client');
      }
      const callback = new URL(consent.redirectUri);
      if (consent.state !== null) callback.searchParams.set('state', consent.state);
      if (!code) {
        callback.searchParams.set('error', 'access_denied');
        return callback.href;
      }
      await tx.insert(oauthCodes).values({
        digest: await tokenHash(code), credentialId: client.id, authorizerId: human.id, scopes: consent.scopes,
        redirectUri: consent.redirectUri, resource: consent.resource, challenge: consent.challenge,
        expiresAt: new Date(Date.now() + 90000),
      });
      await tx.insert(auditLogs).values({
        organizationId: admin.organizationId, actorId: human.id, credentialId: client.id, action: 'agent.authorized', subjectId: client.id,
      });
      callback.searchParams.set('code', code);
      return callback.href;
    }, { vault: request?.vault });
  });
}

async function pair(tx: DatabaseTransaction, family: typeof oauthFamilies.$inferSelect) {
  const accessToken = 'pat_' + randomToken();
  const refreshToken = 'prt_' + randomToken();
  await tx.insert(oauthTokens).values([
    { digest: await tokenHash(accessToken), kind: 'access', familyId: family.id, expiresAt: new Date(Date.now() + accessTtl * 1000) },
    { digest: await tokenHash(refreshToken), kind: 'refresh', familyId: family.id, expiresAt: family.expiresAt },
  ]);
  return { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: accessTtl, scope: family.scopes.join(' ') };
}

export async function getOAuthTokens(db: Database, input: z.infer<typeof tokenInput>, audience: string) {
  if (input.resource !== audience) throw new AppError(400, 'Invalid OAuth resource.', 'invalid_target');
  const codeFlow = input.grant_type === 'authorization_code';
  const presented = await tokenHash(codeFlow ? input.code : input.refresh_token);
  const result = await db.transaction(async tx => {
    if (codeFlow) {
      const [code] = await tx.select().from(oauthCodes).where(eq(oauthCodes.digest, presented));
      if (!code) return;
      const [client] = await tx.select().from(accessCredentials).where(and(
        eq(accessCredentials.id, code.credentialId), eq(accessCredentials.clientId, input.client_id), isNull(accessCredentials.revokedAt),
      )).for('update');
      if (!client || code.expiresAt <= new Date() || code.redirectUri !== input.redirect_uri || code.resource !== audience) return;
      const hashed = Buffer.from(await tokenHash(input.code_verifier), 'hex').toString('base64url');
      if (hashed !== code.challenge) return;
      const [used] = await tx.delete(oauthCodes).where(eq(oauthCodes.digest, presented)).returning({ digest: oauthCodes.digest });
      if (!used) return;
      const [family] = await tx.insert(oauthFamilies).values({
        authorizerId: code.authorizerId, credentialId: client.id, scopes: code.scopes, resource: audience,
        expiresAt: new Date(Date.now() + refreshDays * 86400000),
      }).returning();
      return pair(tx, family);
    }

    const [record] = await tx.select({ token: oauthTokens, family: oauthFamilies }).from(oauthTokens)
      .innerJoin(oauthFamilies, eq(oauthTokens.familyId, oauthFamilies.id))
      .where(and(eq(oauthTokens.digest, presented), eq(oauthTokens.kind, 'refresh')));
    if (!record || record.family.resource !== audience) return;
    const [client] = await tx.select().from(accessCredentials).where(and(
      eq(accessCredentials.id, record.family.credentialId), eq(accessCredentials.clientId, input.client_id),
      isNull(accessCredentials.revokedAt),
    )).for('update');
    if (!client) return;
    const [family] = await tx.select().from(oauthFamilies).where(eq(oauthFamilies.id, record.family.id)).for('update');
    if (!family || family.revokedAt || family.expiresAt <= new Date()) return;
    const [token] = await tx.select().from(oauthTokens).where(eq(oauthTokens.digest, presented)).for('update');
    if (!token || token.expiresAt <= new Date()) return;
    if (token.consumedAt) {
      await tx.update(oauthFamilies).set({ revokedAt: new Date() }).where(eq(oauthFamilies.id, family.id));
      return;
    }
    await tx.update(oauthTokens).set({ consumedAt: new Date() }).where(eq(oauthTokens.digest, presented));
    return pair(tx, family);
  });
  if (!result) throw new AppError(400, 'The OAuth grant is invalid, expired or already used.', 'invalid_grant');
  return result;
}
