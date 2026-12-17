import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, chmodSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { parseEnv } from 'node:util';

const destination = '.env';
let source = readFileSync(existsSync(destination) ? destination : '.env.example', 'utf8');
const env = parseEnv(source);
const backup = existsSync('.env.local') ? readFileSync('.env.local', 'utf8') : undefined;
const prior = backup ? parseEnv(backup) : {};
const setup = {
  AUTH_SECRET: () => randomBytes(48).toString('base64url'),
  POSTSET_ENCRYPTION_KEY: () => randomBytes(32).toString('base64url'),
};
if (env.APP_URL?.startsWith('https://')) {
  setup.BLUESKY_PRIVATE_JWK = () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return JSON.stringify({ ...privateKey.export({ format: 'jwk' }), alg: 'ES256', kid: randomBytes(12).toString('base64url') });
  };
}
if (!env.DATABASE_URL) {
  setup.POSTGRES_PASSWORD = () => randomBytes(32).toString('base64url');
  setup.POSTSET_POSTGRES_ADMIN_PASSWORD = () => randomBytes(32).toString('base64url');
}
const generated = {};
for (const [key, create] of Object.entries(setup)) {
  if (!env[key]) generated[key] = prior[`DOCKER_${key}`] ?? create();
}
function update(content, values) {
  for (const [key, value] of Object.entries(values)) {
    const pattern = new RegExp(`^${key}[ \\t]*=.*$`, 'm');
    const line = `${key}='${value}'`;
    content = pattern.test(content) ? content.replace(pattern, () => line) : content.trimEnd() + '\n' + line + '\n';
  }
  return content;
}
source = update(source, generated);

function replace(path, contents) {
  writeFileSync(path + '.tmp', contents, { flag: 'wx', mode: 0o600 });
  try {
    renameSync(path + '.tmp', path);
  } catch (error) {
    unlinkSync(path + '.tmp');
    throw error;
  }
}

if (Object.keys(generated).length) {
  const prefixed = Object.fromEntries(Object.entries(generated).map(([name, value]) => [`DOCKER_${name}`, value]));
  replace('.env.local', update(backup ?? '', prefixed));
}
replace(destination, source);
chmodSync(destination, 0o600);
console.log(env.DATABASE_URL
  ? 'Run docker compose up -d --build'
  : 'Run docker compose --profile bundled up -d --build');
