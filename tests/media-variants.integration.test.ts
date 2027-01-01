import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { objectKey } from '../packages/application/media.ts';
import { connect } from '../packages/database/index.ts';
import { mediaAssets, mediaVariants, organizations, users, workspaces } from '../packages/database/schema.ts';
import { mediaForDestination, variantObjectKey, warmMediaVariants, type MediaEngine } from '../packages/media/normalize.ts';
import type { Storage } from '../packages/storage/index.ts';
import { testJpeg } from './fixtures/jpeg.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;

async function fixture() {
  const name = `postset_variants_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  await migrate(db, { migrationsFolder: 'packages/database/migrations' });
  const [user] = await db.insert(users).values({ id: 'owner', name: 'Owner', email: 'owner@variants.fixture.invalid', emailVerified: true }).returning();
  const [org] = await db.insert(organizations).values({ name: 'Studio', slug: 'studio', createdBy: user.id }).returning();
  const [workspace] = await db.insert(workspaces).values({ name: 'Desk', slug: 'desk', timezone: 'UTC', createdBy: user.id, organizationId: org.id }).returning();
  const bytes = testJpeg(7);
  const [asset] = await db.insert(mediaAssets).values({ workspaceId: workspace.id, organizationId: org.id, createdBy: user.id,
    filename: 'photo.jpg', mimeType: 'image/jpeg', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    status: 'ready', expiresAt: new Date(Date.now() + 86400000) }).returning();
  const files = new Map<string, Uint8Array<ArrayBuffer>>([[objectKey(asset), bytes.slice()]]);
  const storage: Storage = {
    async get(key) { const data = files.get(key); return data ? { size: data.byteLength, stream: new Response(data).body! } : null; },
    async put(key, value) { files.set(key, value.slice()); },
    async delete(key) { files.delete(key); },
  };
  return {
    db, asset, files, storage,
    async cleanup() {
      await close();
      await admin.unsafe(`drop database "${name}"`).catch(() => undefined);
      await admin.end();
    },
  };
}

test('concurrent warm-up and publish run one variant conversion', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const output = testJpeg(9);
    let conversions = 0;
    const engine: MediaEngine = { async fetch() {
      conversions++;
      await new Promise(resolve => setTimeout(resolve, 100));
      return new Response(output, { headers: { 'content-type': 'image/jpeg' } });
    } };
    const [, [source]] = await Promise.all([
      warmMediaVariants(f.db, f.storage, engine, f.asset.id, { waitMs: 5000, pollMs: 20 }),
      mediaForDestination(f.db, f.storage, 'bluesky', [f.asset], engine, { waitMs: 5000, pollMs: 20 }),
    ]);
    assert.equal(conversions, 1);
    assert.deepEqual(new Uint8Array(await source.read()), output);
    const rows = await f.db.select().from(mediaVariants);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].size, output.length);
    assert.ok(f.files.has(variantObjectKey(f.asset, rows[0].key)));
  } finally { await f.cleanup(); }
});

test('a failed variant conversion clears its placeholder and can be retried', { skip: !database }, async () => {
  const f = await fixture();
  try {
    let conversions = 0;
    const failing: MediaEngine = { async fetch() { conversions++; throw new Error('converter failed'); } };
    await assert.rejects(mediaForDestination(f.db, f.storage, 'bluesky', [f.asset], failing, { waitMs: 1000, pollMs: 20 }), /converter failed/);
    assert.equal(conversions, 1);
    assert.deepEqual(await f.db.select().from(mediaVariants), []);
    const output = testJpeg(10);
    const engine: MediaEngine = { async fetch() { conversions++; return new Response(output, { headers: { 'content-type': 'image/jpeg' } }); } };
    const [source] = await mediaForDestination(f.db, f.storage, 'bluesky', [f.asset], engine, { waitMs: 1000, pollMs: 20 });
    assert.equal(conversions, 2);
    assert.deepEqual(new Uint8Array(await source.read()), output);
    assert.equal((await f.db.select().from(mediaVariants))[0]?.size, output.length);
  } finally { await f.cleanup(); }
});

test('a stale placeholder is taken over after the wait timeout', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const key = createHash('sha256').update(`${f.asset.sha256}:jpeg-bluesky-v1`).digest('hex');
    await f.db.insert(mediaVariants).values({ assetId: f.asset.id, specification: 'jpeg-bluesky-v1', key, mimeType: 'image/jpeg', size: null });
    let conversions = 0;
    const output = testJpeg(11);
    const engine: MediaEngine = { async fetch() { conversions++; return new Response(output, { headers: { 'content-type': 'image/jpeg' } }); } };
    const [source] = await mediaForDestination(f.db, f.storage, 'bluesky', [f.asset], engine, { waitMs: 50, pollMs: 10 });
    assert.equal(conversions, 1);
    assert.deepEqual(new Uint8Array(await source.read()), output);
    assert.equal((await f.db.select().from(mediaVariants))[0]?.size, output.length);
  } finally { await f.cleanup(); }
});

test('migration 0038 applies, rolls back and reapplies on a disposable database', { skip: !database }, async () => {
  const name = `postset_alt_migration_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  const local = postgres(url.href, { max: 1 });
  const migrationsFolder = 'packages/database/migrations';
  const column = () => local`select column_name from information_schema.columns
    where table_schema = 'public' and table_name = 'post_media' and column_name = 'alt_text'`;
  const constraint = () => local`select conname from pg_constraint where conname = 'post_media_alt_text_length'`;
  const applied = () => local`select count(*)::int as count from drizzle.__drizzle_migrations where created_at = 1798818928064`;
  try {
    await migrate(db, { migrationsFolder });
    assert.equal((await column()).length, 1);
    assert.equal((await constraint()).length, 1);
    assert.equal((await applied())[0].count, 1);
    for (const migration of ['0039_account_avatars', '0038_post_media_alt_text']) {
      await local.unsafe(await readFile(`${migrationsFolder}/rollback/${migration}.sql`, 'utf8'));
    }
    assert.equal((await column()).length, 0);
    assert.equal((await constraint()).length, 0);
    assert.equal((await applied())[0].count, 0);
    await migrate(db, { migrationsFolder });
    assert.equal((await column()).length, 1);
    assert.equal((await constraint()).length, 1);
    assert.equal((await applied())[0].count, 1);
  } finally {
    await local.end();
    await close();
    await admin.unsafe(`drop database "${name}"`).catch(() => undefined);
    await admin.end();
  }
});
