import { and, eq, sql } from 'drizzle-orm';
import { idempotencyResponseContext } from '../application/idempotency.ts';
import type { Database } from '../database/index.ts';
import {
  blueskyAuthorizations, blueskySessions, emailDeliveries, idempotencyRequests, socialAccounts, socialDiscovery, socialOAuthAttempts, webhookEndpoints,
  xChatItems, xSubscriptions, xOperations,
} from '../database/schema.ts';
import { rotateVaultMarker, validateVault, type Vault } from './secrets.ts';

// Each encryption context matches the one used by the corresponding writer.
const columns = [
  { table: xOperations, key: xOperations.id, value: xOperations.requestDigest,
    context: sql`'x-request:' || ${xOperations.organizationId} || ':' || ${xOperations.id}` },
  { table: xChatItems, key: xChatItems.id, value: xChatItems.encrypted,
    context: sql`'x-chat:' || ${xChatItems.organizationId} || ':' || ${xChatItems.workspaceId} || ':' || ${xChatItems.accountId} || ':' || ${xChatItems.id}` },
  { table: xSubscriptions, key: xSubscriptions.id, value: xSubscriptions.cleanup,
    context: sql`'x-cleanup:' || ${xSubscriptions.id}` },
  { table: socialAccounts, key: socialAccounts.id, value: socialAccounts.credentials,
    context: sql`'social:' || ${socialAccounts.workspaceId} || ':' || ${socialAccounts.provider} || ':' || ${socialAccounts.externalId}` },
  { table: webhookEndpoints, key: webhookEndpoints.id, value: webhookEndpoints.encryptedSecret,
    context: sql`'webhook:' || ${webhookEndpoints.id}` },
  { table: emailDeliveries, key: emailDeliveries.id, value: emailDeliveries.encrypted,
    context: sql`'email:' || ${emailDeliveries.template} || ':' || ${emailDeliveries.recipient}` },
  { table: socialOAuthAttempts, key: socialOAuthAttempts.digest, value: socialOAuthAttempts.verifier,
    context: sql`'oauth:' || ${socialOAuthAttempts.digest}` },
  { table: socialDiscovery, key: socialDiscovery.id, value: socialDiscovery.encrypted,
    context: sql`'discovery:' || ${socialDiscovery.id}` },
  { table: blueskyAuthorizations, key: blueskyAuthorizations.digest, value: blueskyAuthorizations.secretState,
    context: sql`'bluesky:state:' || ${blueskyAuthorizations.digest}` },
  { table: blueskySessions, key: blueskySessions.id, value: blueskySessions.encrypted,
    context: sql`'bluesky:session:' || ${blueskySessions.id}` },
];

async function rotateIdempotencyResponses(db: Database, vault: Vault) {
  const requests = idempotencyRequests;
  const { organizationId, userId, operation, key, response } = requests;
  const sealed = sql<string>`${response} ->> 'sealed'`;
  const order = [organizationId, userId, operation, key] as const;
  type Cursor = Pick<typeof requests.$inferSelect, 'organizationId' | 'userId' | 'operation' | 'key'>;
  let cursor: Cursor | undefined;
  let rotated = 0;
  for (;;) {
    const batch = await db.transaction(async tx => {
      const rows = await tx.select({ organizationId, userId, operation, key, sealed })
        .from(requests).where(and(
          sql`${sealed} not like ${vault.prefix + '%'}`,
          cursor && sql`(${organizationId}, ${userId}, ${operation}, ${key}) >
            (${cursor.organizationId}::uuid, ${cursor.userId}, ${cursor.operation}, ${cursor.key})`,
        )).orderBy(...order).limit(100).for('update');
      for (const row of rows) {
        const context = idempotencyResponseContext(row.organizationId, row.userId, row.operation, row.key);
        const replacement = await vault.seal(await vault.open(row.sealed, context), context);
        await tx.update(requests).set({ response: sql`jsonb_set(${response}, '{sealed}', to_jsonb(${replacement}::text))` })
          .where(and(eq(organizationId, row.organizationId), eq(userId, row.userId), eq(operation, row.operation), eq(key, row.key)));
      }
      return rows;
    });
    if (!batch.length) return rotated;
    cursor = batch.at(-1);
    rotated += batch.length;
  }
}

export async function rotateStoredSecrets(db: Database, vault: Vault) {
  await validateVault(db, vault);
  let rotated = 0;
  for (const { table, key, value, context } of columns) {
    let cursor: string | undefined;
    for (;;) {
      const rows = await db.transaction(async tx => {
        const batch = await tx.execute<{ id: string; value: string; context: string }>(sql`
          select ${key} as id, ${value} as value, ${context} as context
          from ${table}
          where ${value} not like ${vault.prefix + '%'}
            ${cursor ? sql`and ${key} > ${cursor}` : sql.empty()}
          order by ${key} limit 100 for update
        `);
        for (const row of batch) {
          const sealed = await vault.seal(await vault.open(row.value, row.context), row.context);
          await tx.execute(sql`update ${table} set ${sql.identifier(value.name)} = ${sealed} where ${key} = ${row.id}`);
        }
        return batch.length ? { count: batch.length, lastId: batch[batch.length - 1].id } : undefined;
      });
      if (!rows) break;
      cursor = rows.lastId;
      rotated += rows.count;
    }
  }
  rotated += await rotateIdempotencyResponses(db, vault);
  await rotateVaultMarker(db, vault);
  return rotated;
}
