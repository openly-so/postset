import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const env = process.env;
const hyperdriveId = env.POSTSET_HYPERDRIVE_ID;
const workerName = env.POSTSET_WORKER_NAME ?? 'postset-self-hosted';
const appUrl = new URL(env.APP_URL ?? '');
if (!/^[a-f0-9]{32}$/i.test(hyperdriveId ?? '')) throw new Error('POSTSET_HYPERDRIVE_ID must be a Hyperdrive configuration ID');
if (!/^[a-z][a-z0-9-]{0,62}$/.test(workerName)) throw new Error('Invalid Worker name');
if (appUrl.protocol !== 'https:' || appUrl.href !== appUrl.origin + '/') throw new Error('Use an HTTPS application origin');

const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
config.$schema = '../node_modules/wrangler/config-schema.json';
config.main = '../' + config.main;
config.build.cwd = '..';
config.alias['@xdevplatform/chat-xdk-server'] = './x-chat-sdk.js';
config.assets.directory = '../' + config.assets.directory;
config.name = workerName;
config.hyperdrive = [{ binding: 'HYPERDRIVE', id: hyperdriveId }];
config.vars = { APP_URL: appUrl.origin };
const queue = `${workerName}-publish`;
config.queues = {
  producers: [{ binding: 'PUBLISH_QUEUE', queue }],
  consumers: [{ queue, max_batch_size: 1, max_batch_timeout: 2, max_retries: 3 }],
};
config.workers_dev = false;
config.preview_urls = false;
if (env.POSTSET_EGRESS_VPC_SERVICE_ID) {
  config.vpc_services = [{ binding: 'WEBHOOK_EGRESS', service_id: env.POSTSET_EGRESS_VPC_SERVICE_ID }];
}
if (env.POSTSET_MAIL_VIA_RELAY === 'true') {
  if (!env.POSTSET_EGRESS_VPC_SERVICE_ID) throw new Error('The SMTP relay needs a private VPC service ID');
  config.vars.POSTSET_MAIL_VIA_RELAY = 'true';
}
if (env.POSTSET_MEDIA_CONTAINERS === 'true') {
  config.durable_objects.bindings.push({ name: 'MEDIA_ENGINE', class_name: 'MediaContainer' });
  config.migrations.push({ tag: 'v2-media', new_sqlite_classes: ['MediaContainer'] });
  config.containers = [{
    class_name: 'MediaContainer', scheduling_policy: 'durable_object',
    images: { base: { dockerfile: '../apps/media/Dockerfile', build_context: '../apps/media' } },
  }];
}
if (env.POSTSET_MODE === 'cloud') config.vars.POSTSET_MODE = 'cloud';
if (env.POSTSET_PLACEMENT_REGION) {
  if (!/^[a-z0-9]+:[a-z0-9-]+$/i.test(env.POSTSET_PLACEMENT_REGION)) {
    throw new Error('POSTSET_PLACEMENT_REGION must use the provider:region format');
  }
  config.placement = { mode: 'targeted', region: env.POSTSET_PLACEMENT_REGION };
} else {
  delete config.placement;
}
config.routes = [{ pattern: appUrl.hostname, custom_domain: true }];
mkdirSync('.wrangler', { mode: 0o700, recursive: true });
const destination = resolve('.wrangler/postset.json');
writeFileSync(destination, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
console.log('Worker configuration created at .wrangler/postset.json');
