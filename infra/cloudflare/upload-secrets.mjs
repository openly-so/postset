import { spawnSync } from 'node:child_process';
import { parseEnv } from 'node:util';
import { readFileSync } from 'node:fs';

const env = process.env;
const example = parseEnv(readFileSync('.env.example', 'utf8'));
const keys = Object.keys(example).filter(key => key !== 'APP_URL' && key !== 'DATABASE_URL' && !key.startsWith('POSTGRES_'));
keys.push('POSTSET_ENCRYPTION_KEY', 'POSTSET_EGRESS_SECRET');
if (env.POSTSET_MODE === 'cloud') {
  keys.push('POSTSET_CREDIT_POLICY', 'POSTSET_STRIPE_ENV', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_API_VERSION', 'STRIPE_PORTAL_CONFIGURATION_ID',
    'STRIPE_PRICE_STARTER_MONTH', 'STRIPE_PRICE_STARTER_YEAR', 'STRIPE_PRICE_PRO_MONTH', 'STRIPE_PRICE_PRO_YEAR',
    'STRIPE_PRICE_AGENCY_MONTH', 'STRIPE_PRICE_AGENCY_YEAR');
}
for (const name of ['AUTH_SECRET', 'POSTSET_ENCRYPTION_KEY', 'STORAGE_S3_ENDPOINT', 'STORAGE_S3_REGION',
  'STORAGE_S3_BUCKET', 'STORAGE_S3_ACCESS_KEY_ID', 'STORAGE_S3_SECRET_ACCESS_KEY']) {
  if (!env[name]) throw new Error(`Missing Worker setting ${name}`);
}
const values = Object.fromEntries(keys.filter(key => env[key]).map(key => [key, env[key]]));
const call = spawnSync(process.execPath, [
  'node_modules/wrangler/bin/wrangler.js', 'secret', 'bulk', '--config', '.wrangler/postset.json',
], { stdio: ['pipe', 'ignore', 'ignore'], input: JSON.stringify(values) });
if (call.status !== 0) throw new Error('Wrangler could not upload the Worker secrets. Check the Worker and account permissions.');
console.log(`Uploaded ${Object.keys(values).length} Worker secrets.`);
