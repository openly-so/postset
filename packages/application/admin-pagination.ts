import { desc, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { Vault } from '../auth/secrets.ts';
import type { pageInput } from '../contracts/publishing.ts';
import { AppError } from './identity.ts';

export type PageInput = z.infer<typeof pageInput>;

const cursorAnchor = z.tuple([z.string(), z.uuid()]);

export async function adminPage(vault: Vault, scope: string[], { cursor, limit }: PageInput, time: AnyPgColumn, id: AnyPgColumn) {
  const context = JSON.stringify(['admin-page', ...scope]);
  let after: z.infer<typeof cursorAnchor> | undefined;
  if (cursor) {
    try { after = cursorAnchor.parse(JSON.parse(await vault.open(cursor, context))); }
    catch { throw new AppError(400, 'Use a cursor from the same listing.', 'invalid_cursor'); }
  }
  return {
    where: after ? sql`(${time}, ${id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : undefined,
    sort: [desc(time), desc(id)],
    cursorTime: sql<string>`${time}::text`,
    fetchLimit: limit + 1,
    async finish<Row extends { id: string; cursorTime: string }>(rows: Row[]) {
      const hasMore = rows.length > limit;
      const last = rows[limit - 1];
      return {
        items: rows.slice(0, limit).map(({ cursorTime, ...row }) => {
          void cursorTime;
          return row;
        }),
        pagination: {
          has_more: hasMore, next_cursor: hasMore ? await vault.seal(JSON.stringify([last.cursorTime, last.id]), context) : null,
        },
      };
    },
  };
}
