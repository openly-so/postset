import { and, eq, gt, inArray, isNull, lt } from 'drizzle-orm';
import { z } from 'zod';
import { randomToken, tokenHash } from '../auth/secrets.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { accessCredentials, accessWorkspaceGrants, auditLogs, oauthCodes, oauthFamilies, oauthInteractions, oauthTokens, socialAccounts, workspaces } from '../database/schema.ts';
import { AppError, adminFor, type Human } from './identity.ts';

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

export async function verifyClientDocument(clientId: string, callback: string, read?: ClientDocumentReader) {
  if (!read) throw new AppError(503, 'Client metadata is unavailable in this deployment.', 'invalid_client');
  const raw = await read(clientId).catch(() => undefined);
  const document = clientDocument.safeParse(raw);
  if (!document.success || document.data.client_id !== clientId || !document.data.redirect_uris.includes(callback)) {
    throw new AppError(400, 'The client metadata must publish the same client ID and authorized callback.', 'invalid_client');
  }
}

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
  if (!client || client.redirectUri !== input.redirect_uri) throw new AppError(400, 'This OAuth client and callback must be authorized in Settings.', 'invalid_client');
  if (input.client_id.startsWith('https://')) await verifyClientDocument(input.client_id, input.redirect_uri, read);
  const scopes = input.scope ? [...new Set(input.scope.split(' ').filter(Boolean))] : client.scopes;
  if (!scopes.length || scopes.some(scope => !client.scopes.includes(scope))) throw new AppError(400, 'This agent cannot receive the requested scopes.', 'invalid_scope');
  const grants = await db.select({
    workspaceId: workspaces.id, workspace: workspaces.name, status: workspaces.status, role: accessWorkspaceGrants.role,
    accountScope: accessWorkspaceGrants.accountScope, canSelfApprove: accessWorkspaceGrants.canSelfApprove,
  }).from(accessWorkspaceGrants).innerJoin(workspaces, eq(accessWorkspaceGrants.workspaceId, workspaces.id))
    .where(eq(accessWorkspaceGrants.credentialId, client.id));
  const scopedIds = [...new Set(grants.flatMap(grant => grant.accountScope ?? []))];
  const accounts = scopedIds.length ? await db.select({ id: socialAccounts.id, label: socialAccounts.label })
    .from(socialAccounts).where(and(eq(socialAccounts.organizationId, admin.organizationId), inArray(socialAccounts.id, scopedIds))) : [];
  const view = grants.map(({ accountScope, ...grant }) => ({
    ...grant, accounts: accountScope ? accountScope.map(id => accounts.find(account => account.id === id)?.label ?? 'Unavailable account') : null,
  }));
  const nonce = randomToken();
  await db.transaction(async tx => {
    await tx.delete(oauthInteractions).where(and(eq(oauthInteractions.userId, human.id), lt(oauthInteractions.expiresAt, new Date())));
    await tx.insert(oauthInteractions).values({
      credentialId: client.id, userId: human.id, digest: await tokenHash(nonce), redirectUri: input.redirect_uri,
      challenge: input.code_challenge, resource, scopes, state: input.state, expiresAt: new Date(Date.now() + 300000),
    });
  });
  return { nonce, name: client.name, clientId: client.clientId, redirectUri: client.redirectUri, scopes, workspaces: view };
}

export async function oauthAuthorize(db: Database, human: Human, nonce: string, approved: boolean) {
  const admin = await adminFor(db, human);
  const digest = await tokenHash(nonce);
  const code = approved ? 'poc_' + randomToken() : null;
  const redirect = await db.transaction(async tx => {
    const [consent] = await tx.delete(oauthInteractions).where(and(eq(oauthInteractions.digest, digest),
      eq(oauthInteractions.userId, human.id), gt(oauthInteractions.expiresAt, new Date()))).returning();
    if (!consent) throw new AppError(400, 'This consent request expired. Start authorization again.', 'invalid_request');
    const [client] = await tx.select().from(accessCredentials).where(and(
      eq(accessCredentials.id, consent.credentialId), eq(accessCredentials.organizationId, admin.organizationId),
      isNull(accessCredentials.revokedAt),
    )).for('update');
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
  });
  return redirect;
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
