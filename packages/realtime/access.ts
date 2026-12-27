import { and, eq, gt } from 'drizzle-orm';
import { AppError, listWorkspaces, organizationFor } from '../application/identity.ts';
import { makeAuth } from '../auth/index.ts';
import type { Vault } from '../auth/secrets.ts';
import type { Config } from '../config/index.ts';
import type { Database } from '../database/index.ts';
import { sessions, users } from '../database/schema.ts';

export type Subscription = { userId: string; sessionId: string; organizationId: string };
export type Signal = { workspaceId: string; accountId?: string; inbox: boolean };

export async function subscribe(db: Database, config: Config, vault: Vault, headers: Headers): Promise<Subscription | undefined> {
  if (headers.get('origin') !== config.appUrl || headers.get('upgrade')?.toLowerCase() !== 'websocket') return;
  // A WebSocket handshake can't hand the renewed cookie to the browser, so it must not use up the renewal.
  const session = await makeAuth(db, config, vault).api.getSession({ headers, query: { disableRefresh: true } });
  if (!session || (config.smtp && !session.user.emailVerified)) return;
  try {
    const member = await organizationFor(db, session.user);
    if (member) return { userId: session.user.id, sessionId: session.session.id, organizationId: member.organizationId };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
  }
}

export async function visibleSignals(db: Database, subscription: Subscription, signals: Signal[], verifyEmail: boolean) {
  const [principal] = await db.select({ user: users }).from(sessions).innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, subscription.sessionId), eq(sessions.userId, subscription.userId), gt(sessions.expiresAt, new Date())));
  if (!principal || (verifyEmail && !principal.user.emailVerified)) return 'expired';
  try {
    const spaces = await listWorkspaces(db, principal.user);
    const visible = new Map(spaces.filter(space => space.organizationId === subscription.organizationId).map(space => [space.id, space]));
    return signals.some(signal => {
      const workspace = visible.get(signal.workspaceId);
      if (!workspace || (signal.inbox && workspace.role === 'viewer')) return false;
      return workspace.accountScope === null || (signal.accountId !== undefined && workspace.accountScope.includes(signal.accountId));
    }) ? 'visible' : 'hidden';
  } catch (error) {
    if (error instanceof AppError) return 'expired';
    throw error;
  }
}
