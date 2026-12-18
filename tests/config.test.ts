import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../packages/config/index.ts';
import { createVault, randomToken } from '../packages/auth/secrets.ts';

const base = {
  APP_URL: 'http://localhost:3000',
  AUTH_SECRET: 'test-secret-of-more-than-32-characters',
  DATABASE_URL: 'postgresql://test:test@localhost/postset',
};

test('Node accepts empty optional groups and fails on partial configuration', () => {
  const local = loadConfig({ ...base, STORAGE_S3_FORCE_PATH_STYLE: 'false' }, 'node');
  assert.equal(local.storage, undefined);
  assert.throws(() => loadConfig({ ...base, STORAGE_S3_BUCKET: 'test' }, 'node'), /Invalid S3/);
  assert.throws(() => loadConfig({ ...base, META_APP_ID: 'test' }, 'node'), /Invalid META_APP_SECRET/);
  assert.throws(() => loadConfig({ ...base, APP_URL: 'https://example.com/something' }, 'node'), /public origin/);
});

test('Workers use Hyperdrive exclusively and Cloud drops Treg', () => {
  assert.throws(() => loadConfig(base, 'worker'), /Invalid HYPERDRIVE/);
  const worker = loadConfig({
    ...base, POSTSET_MODE: 'cloud', TREG_TOKEN: 'disabled', HYPERDRIVE: { connectionString: 'postgres://test@localhost/workerd' },
    STORAGE_S3_ENDPOINT: 'https://s3.example.test', STORAGE_S3_BUCKET: 'test', STORAGE_S3_REGION: 'auto',
    STORAGE_S3_ACCESS_KEY_ID: 'test', STORAGE_S3_SECRET_ACCESS_KEY: 'test',
    SMTP_HOST: 'mail.example.test', SMTP_PORT: '587', SMTP_SECURE: 'false', EMAIL_FROM: 'postset@example.test',
  }, 'worker');
  assert.equal(worker.databaseUrl, 'postgres://test@localhost/workerd');
  assert.equal(worker.tregToken, undefined);
  assert.equal(worker.storage?.STORAGE_S3_FORCE_PATH_STYLE, true);
});

test('ciphertext authenticates its context and deployment key', async () => {
  const vault = await createVault(randomToken());
  const other = await createVault(randomToken());
  const data = await vault.seal('stored secret', 'connection:abcdef');
  assert.equal(await vault.open(data, 'connection:abcdef'), 'stored secret');
  await assert.rejects(vault.open(data, 'connection:other'));
  await assert.rejects(other.open(data, 'connection:abcdef'));
  assert.notEqual(await vault.seal('stored secret', 'connection:abcdef'), data);
});

test('Google Tag Manager is optional and strictly validated', () => {
  assert.equal(loadConfig(base, 'node').gtm, undefined);
  assert.equal(loadConfig({ ...base, POSTSET_GTM_ID: '' }, 'node').gtm, undefined);
  assert.equal(loadConfig({ ...base, POSTSET_GTM_ID: 'GTM-ABC1234' }, 'node').gtm, 'GTM-ABC1234');
  for (const value of ['GTM-abc', 'UA-123', 'GTM-AB"><script>']) {
    assert.throws(() => loadConfig({ ...base, POSTSET_GTM_ID: value }, 'node'), /Invalid POSTSET_GTM_ID/);
  }
});
