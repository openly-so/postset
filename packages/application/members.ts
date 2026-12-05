import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { invitesInput, memberUpdate } from '../contracts/identity.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { auditLogs, organizationMemberships, socialAccounts, users, workspaceMemberships, workspaces } from '../database/schema.ts';
import { AppError, inviteMember, mutableWorkspace, type Human } from './identity.ts';

async function checkAccounts(tx: DatabaseTransaction, workspaceId: string, accountScope: string[] | null) {
  if (!accountScope?.length) return;
  const owned = await tx.select({ id: socialAccounts.id }).from(socialAccounts)
    .where(and(eq(socialAccounts.workspaceId, workspaceId), inArray(socialAccounts.id, accountScope)));
  if (owned.length !== new Set(accountScope).size) throw new AppError(400, 'One or more selected social accounts are unavailable.');
}

async function otherAdmins(tx: DatabaseTransaction, organizationId: string, userId: string) {
  const [row] = await tx.select({ total: sql<number>`count(*)::int` }).from(organizationMemberships)
    .where(and(eq(organizationMemberships.organizationId, organizationId), eq(organizationMemberships.role, 'admin'), ne(organizationMemberships.userId, userId)));
  return row?.total ?? 0;
}

/**
 * Changes a teammate's role, account access and auto-approve in one workspace.
 * Admin is an organization role: promoting gives access to every workspace, demoting keeps only this one.
 */
export async function updateMember(db: Database, human: Human, workspaceId: string, userId: string, input: z.infer<typeof memberUpdate>) {
  await db.transaction(async tx => {
    const workspace = await mutableWorkspace(tx, human, workspaceId, 'manage');
    const [organizationRole] = await tx.select({ role: organizationMemberships.role }).from(organizationMemberships)
      .where(and(eq(organizationMemberships.organizationId, workspace.organizationId), eq(organizationMemberships.userId, userId))).for('update');
    if (!organizationRole) throw new AppError(404, 'Member not found');
    const [membership] = await tx.select().from(workspaceMemberships)
      .where(and(eq(workspaceMemberships.workspaceId, workspaceId), eq(workspaceMemberships.userId, userId)));
    const isAdmin = organizationRole.role === 'admin';
    if (!isAdmin && !membership) throw new AppError(404, 'Member not found');
    if (input.role === 'admin') {
      if (!isAdmin) {
        await tx.update(organizationMemberships).set({ role: 'admin' })
          .where(and(eq(organizationMemberships.organizationId, workspace.organizationId), eq(organizationMemberships.userId, userId)));
        await tx.delete(workspaceMemberships).where(and(eq(workspaceMemberships.organizationId, workspace.organizationId), eq(workspaceMemberships.userId, userId)));
      }
    } else {
      await checkAccounts(tx, workspaceId, input.accountScope);
      if (isAdmin) {
        if (userId === human.id) throw new AppError(409, 'You can’t change your own Admin role. Ask another Admin.');
        if (!(await otherAdmins(tx, workspace.organizationId, userId))) throw new AppError(409, 'Every organization needs at least one Admin.');
        await tx.update(organizationMemberships).set({ role: 'member' })
          .where(and(eq(organizationMemberships.organizationId, workspace.organizationId), eq(organizationMemberships.userId, userId)));
      }
      await tx.insert(workspaceMemberships).values({
        workspaceId, organizationId: workspace.organizationId, userId, role: input.role, accountScope: input.accountScope,
        canSelfApprove: input.role === 'editor' && input.canSelfApprove,
      }).onConflictDoUpdate({
        target: [workspaceMemberships.workspaceId, workspaceMemberships.userId],
        set: { role: input.role, accountScope: input.accountScope, canSelfApprove: input.role === 'editor' && input.canSelfApprove },
      });
    }
    await tx.insert(auditLogs).values({
      organizationId: workspace.organizationId, actorId: human.id, action: 'member.updated', subjectId: userId,
      data: { workspaceId, role: input.role, accounts: input.accountScope?.length ?? null, autoApprove: input.canSelfApprove },
    });
  });
}

/** Removes a teammate from one workspace. They keep their account and any other workspaces. */
export async function removeMember(db: Database, human: Human, workspaceId: string, userId: string) {
  await db.transaction(async tx => {
    const workspace = await mutableWorkspace(tx, human, workspaceId, 'manage');
    const [organizationRole] = await tx.select({ role: organizationMemberships.role }).from(organizationMemberships)
      .where(and(eq(organizationMemberships.organizationId, workspace.organizationId), eq(organizationMemberships.userId, userId)));
    if (organizationRole?.role === 'admin') throw new AppError(409, 'Admins have access to every workspace. Change their role first.');
    const [removed] = await tx.delete(workspaceMemberships)
      .where(and(eq(workspaceMemberships.workspaceId, workspaceId), eq(workspaceMemberships.userId, userId))).returning({ userId: workspaceMemberships.userId });
    if (!removed) throw new AppError(404, 'Member not found');
    await tx.insert(auditLogs).values({ organizationId: workspace.organizationId, actorId: human.id, action: 'member.removed', subjectId: userId, data: { workspaceId } });
  });
}

/** Invites several people with the same access and returns one link per person. */
export async function invitePeople(db: Database, human: Human, workspaceId: string, input: z.infer<typeof invitesInput>) {
  const invited: { email: string; name: string | null; token: string }[] = [];
  for (const person of input.people) {
    const token = await inviteMember(db, human, workspaceId, {
      email: person.email, name: person.name || undefined, role: input.role, accountScope: input.accountScope, canSelfApprove: input.canSelfApprove,
    });
    invited.push({ email: person.email, name: person.name || null, token });
  }
  const [context] = await db.select({ workspace: workspaces.name, inviter: users.name }).from(workspaces)
    .innerJoin(users, eq(users.id, human.id)).where(eq(workspaces.id, workspaceId));
  return { invited, workspace: context?.workspace ?? '', inviter: context?.inviter ?? human.name };
}
