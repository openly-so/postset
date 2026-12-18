import assert from 'node:assert/strict';
import test from 'node:test';
import { eq, inArray, sql } from 'drizzle-orm';
import { bigint, boolean, integer, jsonb, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { connect } from '../packages/database/index.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const rows = pgTable('worker_type_roundtrip', {
  id: uuid('id').primaryKey(),
  ts: timestamp('ts', { withTimezone: false }).notNull(),
  tz: timestamp('tz', { withTimezone: true }).notNull(),
  txt: text('txt'),
  tags: text('tags').array().notNull(),
  uuids: uuid('uuids').array().notNull(),
  metaObj: jsonb('meta_obj').notNull(),
  metaArr: jsonb('meta_arr').notNull(),
  flag: boolean('flag').notNull(),
  num: integer('num').notNull(),
  big: bigint('big', { mode: 'number' }).notNull(),
  amount: numeric('amount').notNull(),
  status: text('status', { enum: ['draft', 'active'] }).notNull(),
});

test('worker driver round-trips typed Drizzle and sql parameters through PostgreSQL', { skip: !database }, async () => {
  const name = `postset_driver_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5, 'worker');
  try {
    await migrate(db, { migrationsFolder: 'packages/database/migrations' });
    await db.execute(sql`create table worker_type_roundtrip (
      id uuid primary key, ts timestamp not null, tz timestamptz not null, txt text,
      tags text[] not null, uuids uuid[] not null, meta_obj jsonb not null, meta_arr jsonb not null,
      flag boolean not null, num integer not null, big bigint not null,
      amount numeric(10,2) not null, status text not null check (status in ('draft','active'))
    )`);
    const id = crypto.randomUUID();
    const other = crypto.randomUUID();
    const ts = new Date('2025-01-02T03:04:05.000Z');
    const tz = new Date('2025-02-03T04:05:06.000Z');
    await db.insert(rows).values({ id, ts, tz, txt: null, tags: ['a', 'b'], uuids: [id, other], metaObj: { a: 1, nested: [true] },
      metaArr: [1, 'x', { y: false }], flag: true, num: 42, big: 1234567890123, amount: '12.34', status: 'active' });
    await db.insert(rows).values({ id: other, ts, tz, txt: 'hello', tags: [], uuids: [], metaObj: {}, metaArr: [], flag: false, num: -7, big: 0, amount: '0.00', status: 'draft' });

    const selected = await db.select().from(rows).where(inArray(rows.id, [id, other]));
    assert.equal(selected.length, 2);
    const first = selected.find(row => row.id === id)!;
    const second = selected.find(row => row.id === other)!;
    assert.equal(first.ts.getTime(), ts.getTime());
    assert.equal(first.tz.getTime(), tz.getTime());
    assert.equal(first.txt, null);
    assert.deepEqual(first.tags, ['a', 'b']);
    assert.deepEqual(first.uuids, [id, other]);
    assert.deepEqual(first.metaObj, { a: 1, nested: [true] });
    assert.deepEqual(first.metaArr, [1, 'x', { y: false }]);
    assert.equal(first.flag, true);
    assert.equal(first.num, 42);
    assert.equal(first.big, 1234567890123);
    assert.equal(first.amount, '12.34');
    assert.equal(first.status, 'active');
    assert.equal(second.txt, 'hello');
    assert.deepEqual(second.tags, []);
    assert.deepEqual(second.uuids, []);
    assert.deepEqual(second.metaArr, []);
    assert.equal(second.flag, false);
    assert.equal(second.amount, '0.00');
    assert.equal(second.status, 'draft');

    const [updated] = await db.update(rows).set({ tags: ['z'], uuids: [other], metaObj: { updated: true }, metaArr: [{ z: 1 }], txt: 'changed', flag: true,
      amount: '99.95', status: 'draft' })
      .where(eq(rows.id, id)).returning();
    assert.deepEqual(updated.tags, ['z']);
    assert.deepEqual(updated.uuids, [other]);
    assert.deepEqual(updated.metaArr, [{ z: 1 }]);
    assert.equal(updated.txt, 'changed');
    assert.equal(updated.amount, '99.95');
    assert.equal(updated.status, 'draft');

    const [raw] = await db.execute<{
      ts: string; tz: Date; n: string | null; tags: string[]; uuids: string[]; meta_obj: { a: number }; meta_arr: number[];
      flag: boolean; num: number; big: string; amount: string; status: string;
    }>(sql`select ${ts}::timestamp as ts, ${tz}::timestamptz as tz, ${null}::text as n,
      ${sql.param(['x', 'y'])}::text[] as tags, ${sql.param([id, other])}::uuid[] as uuids,
      ${JSON.stringify({ a: 1 })}::jsonb as meta_obj, ${JSON.stringify([1, 2])}::jsonb as meta_arr,
      ${true}::boolean as flag, ${7}::integer as num, ${1234567890123}::bigint as big,
      ${'12.34'}::numeric as amount, ${'active'}::text as status`);
    assert.match(String(raw.ts).replace(' ', 'T'), /^2025-01-02T03:04:05/);
    assert.equal(new Date(raw.tz).getTime(), tz.getTime());
    assert.equal(raw.n, null);
    assert.deepEqual(raw.tags, ['x', 'y']);
    assert.deepEqual(raw.uuids, [id, other]);
    assert.deepEqual(raw.meta_obj, { a: 1 });
    assert.deepEqual(raw.meta_arr, [1, 2]);
    assert.equal(raw.flag, true);
    assert.equal(Number(raw.num), 7);
    assert.equal(Number(raw.big), 1234567890123);
    assert.equal(raw.amount, '12.34');
    assert.equal(raw.status, 'active');

    const [empty] = await db.execute<{ tags: string[]; uuids: string[]; meta_arr: unknown[]; n: string | null }>(sql`select
      ${sql.param([])}::text[] as tags, ${sql.param([])}::uuid[] as uuids, ${JSON.stringify([])}::jsonb as meta_arr, ${null}::text as n`);
    assert.deepEqual(empty.tags, []);
    assert.deepEqual(empty.uuids, []);
    assert.deepEqual(empty.meta_arr, []);
    assert.equal(empty.n, null);

    const [textRaw] = await db.execute<{ value: string }>(sql`select ${'social:'} || ${'ws'} || ':' || ${'bluesky'} || ':' || ${'did'} as value`);
    assert.equal(textRaw.value, 'social:ws:bluesky:did');
    await db.execute(sql`select pg_notify('postset_events', ${JSON.stringify({ workspaceId: 'ws' })})`);
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'flow:lock'}, 0))`);

    await db.transaction(async tx => {
      const txId = crypto.randomUUID();
      await tx.insert(rows).values({ id: txId, ts, tz, txt: null, tags: ['tx'], uuids: [txId], metaObj: { tx: true },
        metaArr: [{ a: 1 }], flag: true, num: 11, big: 9876543210, amount: '45.67', status: 'active' });
      const [txRow] = await tx.select().from(rows).where(eq(rows.id, txId));
      assert.equal(txRow.ts.getTime(), ts.getTime());
      assert.equal(txRow.tz.getTime(), tz.getTime());
      assert.equal(txRow.txt, null);
      assert.deepEqual(txRow.tags, ['tx']);
      assert.deepEqual(txRow.uuids, [txId]);
      assert.deepEqual(txRow.metaObj, { tx: true });
      assert.deepEqual(txRow.metaArr, [{ a: 1 }]);
      assert.equal(txRow.flag, true);
      assert.equal(txRow.num, 11);
      assert.equal(txRow.big, 9876543210);
      assert.equal(txRow.amount, '45.67');
      assert.equal(txRow.status, 'active');
      const [rawTx] = await tx.execute<{
        ts: string; tz: Date; tags: string[]; uuids: string[]; meta: { tx: boolean }; flag: boolean;
        num: number; big: string; amount: string; status: string; n: string | null;
      }>(sql`select ${ts}::timestamp as ts, ${tz}::timestamptz as tz, ${sql.param(['tx'])}::text[] as tags,
        ${sql.param([txId])}::uuid[] as uuids, ${JSON.stringify({ tx: true })}::jsonb as meta,
        ${true}::boolean as flag, ${11}::integer as num, ${9876543210}::bigint as big,
        ${'45.67'}::numeric as amount, ${'active'}::text as status, ${null}::text as n`);
      assert.match(String(rawTx.ts).replace(' ', 'T'), /^2025-01-02T03:04:05/);
      assert.equal(new Date(rawTx.tz).getTime(), tz.getTime());
      assert.deepEqual(rawTx.tags, ['tx']);
      assert.deepEqual(rawTx.uuids, [txId]);
      assert.deepEqual(rawTx.meta, { tx: true });
      assert.equal(rawTx.flag, true);
      assert.equal(Number(rawTx.num), 11);
      assert.equal(Number(rawTx.big), 9876543210);
      assert.equal(rawTx.amount, '45.67');
      assert.equal(rawTx.status, 'active');
      assert.equal(rawTx.n, null);

      await tx.transaction(async sp => {
        const spId = crypto.randomUUID();
        await sp.insert(rows).values({ id: spId, ts, tz, txt: 'savepoint', tags: ['sp'], uuids: [spId], metaObj: { sp: true },
          metaArr: [1, 2], flag: false, num: 12, big: 123, amount: '0.01', status: 'draft' });
        const [spRow] = await sp.select().from(rows).where(eq(rows.id, spId));
        assert.equal(spRow.ts.getTime(), ts.getTime());
        assert.equal(spRow.tz.getTime(), tz.getTime());
        assert.equal(spRow.txt, 'savepoint');
        assert.deepEqual(spRow.tags, ['sp']);
        assert.deepEqual(spRow.uuids, [spId]);
        assert.deepEqual(spRow.metaObj, { sp: true });
        assert.deepEqual(spRow.metaArr, [1, 2]);
        assert.equal(spRow.flag, false);
        assert.equal(spRow.num, 12);
        assert.equal(spRow.big, 123);
        assert.equal(spRow.amount, '0.01');
        assert.equal(spRow.status, 'draft');
        const [rawSp] = await sp.execute<{ tz: Date; tags: string[]; status: string; amount: string }>(
          sql`select ${tz}::timestamptz as tz, ${sql.param(['sp'])}::text[] as tags, ${'active'}::text as status, ${'12.34'}::numeric as amount`);
        assert.equal(new Date(rawSp.tz).getTime(), tz.getTime());
        assert.deepEqual(rawSp.tags, ['sp']);
        assert.equal(rawSp.status, 'active');
        assert.equal(rawSp.amount, '12.34');
      });
    });
  } finally {
    await close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});
