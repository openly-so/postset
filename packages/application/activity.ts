import { and, count, desc, eq, gt, inArray, isNotNull, max, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { Database } from '../database/index.ts';
import { accessCredentials, auditLogs, inboxMessages, posts } from '../database/schema.ts';
import { workspaceAccess, type Human } from './identity.ts';

const verbs: Record<string, [string, string]> = {
  'draft.created': ['drafted', 'post'],
  'draft.updated': ['edited', 'draft'],
  'post.scheduled': ['scheduled', 'post'],
};

export type AgentActivity = { agent: string; text: string; at: string };

/** Summarizes what authorized agents did in a workspace since a point in time, newest first. */
export async function agentActivity(db: Database, human: Human, workspaceId: string, since: Date): Promise<AgentActivity[]> {
  const space = await workspaceAccess(db, human, workspaceId);
  const [logged, replies] = await Promise.all([
    db.select({ agent: accessCredentials.name, action: auditLogs.action, total: count(), at: max(auditLogs.createdAt) })
      .from(auditLogs)
      .innerJoin(accessCredentials, eq(auditLogs.credentialId, accessCredentials.id))
      .innerJoin(posts, eq(posts.id, subjectPost(auditLogs.subjectId)))
      .where(and(eq(auditLogs.organizationId, space.organizationId), eq(accessCredentials.kind, 'agent'),
        eq(posts.workspaceId, space.id), inArray(auditLogs.action, Object.keys(verbs)), gt(auditLogs.createdAt, since)))
      .groupBy(accessCredentials.name, auditLogs.action),
    db.select({ agent: accessCredentials.name, total: count(), at: max(inboxMessages.createdAt) })
      .from(inboxMessages)
      .innerJoin(accessCredentials, eq(inboxMessages.credentialId, accessCredentials.id))
      .where(and(eq(inboxMessages.workspaceId, space.id), eq(inboxMessages.direction, 'outbound'),
        isNotNull(inboxMessages.credentialId), gt(inboxMessages.createdAt, since)))
      .groupBy(accessCredentials.name)
      .orderBy(desc(max(inboxMessages.createdAt))),
  ]);
  const plural = (total: number, noun: string) => `${total} ${noun}${total === 1 ? '' : 's'}`;
  return [
    ...logged.map(row => {
      const [verb, noun] = verbs[row.action];
      return { agent: row.agent, text: `${verb} ${plural(row.total, noun)}`, at: new Date(row.at!).toISOString() };
    }),
    ...replies.map(row => ({ agent: row.agent, text: `replied to ${plural(row.total, 'message')}`, at: new Date(row.at!).toISOString() })),
  ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 6);
}

function subjectPost(column: AnyColumn): SQL {
  return sql`(case when ${column} ~ '^[0-9a-f-]{36}$' then ${column}::uuid end)`;
}
