import { capabilityFor, requireCapability } from '../application/access.ts';
import { adminPage, type PageInput } from '../application/admin-pagination.ts';
import { writeOnce, type Idempotency } from '../application/idempotency.ts';
import { and, asc, desc, eq, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import { randomToken, type Vault } from '../auth/secrets.ts';
import { adminFor, AppError, workspaceAccess, type Human } from '../application/identity.ts';
import type { webhookUpdate } from '../contracts/admin-catalog.ts';
import { publicEvents, type webhookInput } from '../contracts/webhooks.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { auditLogs, organizations, outboxEvents, webhookAttempts, webhookDeliveries, webhookEndpoints, workspaces } from '../database/schema.ts';
import { DestinationError, endpointUrl, type Egress } from './network.ts';

const maxAttempts = 8;
const maxAge = 48 * 3600000;
const maxDelay = 6 * 3600000;
const events = new Set<string>(publicEvents);

const endpointMetadata = {
  id: webhookEndpoints.id, url: webhookEndpoints.url, workspaceId: webhookEndpoints.workspaceId,
  events: webhookEndpoints.events, disabledAt: webhookEndpoints.disabledAt, createdAt: webhookEndpoints.createdAt,
};

async function validatedUrl(value: string, egress: Egress) {
  try {
    const url = endpointUrl(value).href;
    await egress.validate(url);
    return url;
  } catch {
    throw new AppError(400, 'Enter a publicly reachable HTTPS webhook URL.', 'invalid_webhook_url');
  }
}

async function endpointFor(db: Database | DatabaseTransaction, organizationId: string, endpointId: string) {
  const [endpoint] = await db.select(endpointMetadata).from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.organizationId, organizationId), eq(webhookEndpoints.id, endpointId)));
  if (!endpoint) throw new AppError(404, 'Webhook endpoint not found.', 'not_found');
  return endpoint;
}

export async function registerWebhook(db: Database, human: Human, input: z.infer<typeof webhookInput>, vault: Vault, egress: Egress, idempotency?: Idempotency) {
  return db.transaction(async tx => {
    const organization = await adminFor(tx, human);
    if (input.workspaceId) await workspaceAccess(tx, human, input.workspaceId, 'manage');
    return writeOnce(tx, human, organization.organizationId, 'POST /api/v1/webhooks', idempotency, async () => {
      const url = await validatedUrl(input.url, egress);
      const secret = 'whsec_' + randomToken();
      const id = crypto.randomUUID();
      const [endpoint] = await tx.insert(webhookEndpoints).values({
        id, organizationId: organization.organizationId, workspaceId: input.workspaceId, events: input.events,
        url, encryptedSecret: await vault.seal(secret, `webhook:${id}`),
      }).returning(endpointMetadata);
      return { ...endpoint, secret };
    }, { vault });
  });
}

export async function listWebhooks(db: Database, human: Human) {
  const organization = await adminFor(db, human);
  return db.select(endpointMetadata).from(webhookEndpoints).where(eq(webhookEndpoints.organizationId, organization.organizationId))
    .orderBy(desc(webhookEndpoints.createdAt));
}

export async function listWebhookCatalog(db: Database, human: Human, vault: Vault, input: PageInput) {
  const { organizationId } = await adminFor(db, human);
  const page = await adminPage(vault, [human.id, organizationId, 'webhook-endpoints'], input, webhookEndpoints.createdAt, webhookEndpoints.id);
  const rows = await db.select({ ...endpointMetadata, cursorTime: page.cursorTime }).from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.organizationId, organizationId), page.where)).orderBy(...page.sort).limit(page.fetchLimit);
  const { items: endpoints, pagination } = await page.finish(rows);
  return { endpoints, pagination };
}

export async function readWebhook(db: Database, human: Human, endpointId: string) {
  const { organizationId } = await adminFor(db, human);
  return endpointFor(db, organizationId, endpointId);
}

export async function updateWebhook(db: Database, human: Human, endpointId: string, input: z.infer<typeof webhookUpdate>,
  egress: Egress, idempotency: Idempotency) {
  return db.transaction(async tx => {
    const { organizationId } = await adminFor(tx, human);
    return writeOnce(tx, human, organizationId, `PATCH /api/v1/webhook-endpoints/${endpointId.toLowerCase()}`, idempotency, async () => {
      const [current] = await tx.select(endpointMetadata).from(webhookEndpoints)
        .where(and(eq(webhookEndpoints.organizationId, organizationId), eq(webhookEndpoints.id, endpointId))).for('update');
      if (!current) throw new AppError(404, 'Webhook endpoint not found.', 'not_found');
      const url = input.url !== undefined ? await validatedUrl(input.url, egress) : undefined;
      if (input.enabled === true && !url) await validatedUrl(current.url, egress);
      const [endpoint] = await tx.update(webhookEndpoints).set({
        url, events: input.events, disabledAt: input.enabled === undefined ? undefined
          : input.enabled ? null : sql`coalesce(${webhookEndpoints.disabledAt}, now())`,
      }).where(and(eq(webhookEndpoints.organizationId, organizationId), eq(webhookEndpoints.id, current.id))).returning(endpointMetadata);
      if (!endpoint) throw new AppError(404, 'Webhook endpoint not found.', 'not_found');
      await tx.insert(auditLogs).values({ organizationId, actorId: human.id, action: 'webhook.updated', subjectId: endpoint.id });
      return endpoint;
    });
  });
}

const deliveryMetadata = {
  id: webhookDeliveries.id, endpointId: webhookDeliveries.endpointId, eventId: webhookDeliveries.eventId,
  type: outboxEvents.type, status: webhookDeliveries.status, attempts: webhookDeliveries.attempts,
  statusCode: webhookDeliveries.lastStatus, createdAt: webhookDeliveries.createdAt,
};

export async function webhookHistory(db: Database, human: Human, endpointId: string) {
  const { organizationId } = await adminFor(db, human);
  const endpoint = await endpointFor(db, organizationId, endpointId);
  const { endpointId: endpointColumn, ...historyMetadata } = deliveryMetadata;
  return db.select(historyMetadata).from(webhookDeliveries).innerJoin(outboxEvents, eq(webhookDeliveries.eventId, outboxEvents.id))
    .where(eq(endpointColumn, endpoint.id)).orderBy(desc(webhookDeliveries.createdAt)).limit(50);
}

function deliveryQuery(db: Database, organizationId: string, filter: SQL | undefined, cursorTime: SQL<string>) {
  return db.select({ ...deliveryMetadata, disabledAt: webhookEndpoints.disabledAt, cursorTime }).from(webhookDeliveries)
    .innerJoin(webhookEndpoints, eq(webhookDeliveries.endpointId, webhookEndpoints.id))
    .innerJoin(outboxEvents, eq(webhookDeliveries.eventId, outboxEvents.id))
    .where(and(eq(webhookEndpoints.organizationId, organizationId), filter));
}

function retryCapability(delivery: { status: string; createdAt: Date }, disabledAt: Date | null) {
  return capabilityFor(() => {
    if (disabledAt) throw new AppError(409, 'Enable the webhook before retrying.', 'webhook_disabled');
    if (Date.now() - delivery.createdAt.getTime() >= maxAge) {
      throw new AppError(409, 'The delivery retry window ended.', 'retry_window_expired');
    }
    if (delivery.status !== 'failed') throw new AppError(409, 'This delivery cannot be retried now.', 'retry_unavailable');
  });
}

function deliveryView<Row extends { disabledAt: Date | null; createdAt: Date; status: string }>({ disabledAt, ...delivery }: Row) {
  return { ...delivery, capabilities: { retry: retryCapability(delivery, disabledAt) } };
}

export async function listWebhookDeliveries(db: Database, human: Human, vault: Vault, input: PageInput & { endpointId?: string }) {
  const { organizationId } = await adminFor(db, human);
  const endpoint = input.endpointId ? await endpointFor(db, organizationId, input.endpointId) : undefined;
  const page = await adminPage(vault, [human.id, organizationId, 'webhook-deliveries', endpoint?.id ?? ''],
    input, webhookDeliveries.createdAt, webhookDeliveries.id);
  const filter = and(endpoint ? eq(webhookDeliveries.endpointId, endpoint.id) : undefined, page.where);
  const rows = await deliveryQuery(db, organizationId, filter, page.cursorTime).orderBy(...page.sort).limit(page.fetchLimit);
  const { items, pagination } = await page.finish(rows);
  return { deliveries: items.map(deliveryView), pagination };
}

export async function readWebhookDelivery(db: Database, human: Human, deliveryId: string, vault: Vault, input: PageInput) {
  const { organizationId } = await adminFor(db, human);
  const [result] = await deliveryQuery(db, organizationId, eq(webhookDeliveries.id, deliveryId), sql<string>`${webhookDeliveries.createdAt}::text`);
  if (!result) throw new AppError(404, 'Webhook delivery not found.', 'not_found');
  const { cursorTime, ...delivery } = result;
  void cursorTime;
  const page = await adminPage(vault, [human.id, organizationId, 'webhook-attempts', delivery.id], input, webhookAttempts.startedAt, webhookAttempts.id);
  const rows = await db.select({
    id: webhookAttempts.id, statusCode: webhookAttempts.statusCode, latency: webhookAttempts.latency,
    startedAt: webhookAttempts.startedAt, finishedAt: webhookAttempts.finishedAt, cursorTime: page.cursorTime,
  }).from(webhookAttempts).where(and(eq(webhookAttempts.deliveryId, delivery.id), page.where)).orderBy(...page.sort).limit(page.fetchLimit);
  const { items: attempts, pagination } = await page.finish(rows);
  return { delivery: deliveryView(delivery), attempts, pagination };
}

export async function disableWebhook(db: Database, human: Human, endpointId: string, idempotency?: Idempotency) {
  return db.transaction(async tx => {
    const organization = await adminFor(tx, human);
    return writeOnce(tx, human, organization.organizationId, `POST /api/v1/webhooks/${endpointId.toLowerCase()}/disable`, idempotency, async () => {
      const [disabled] = await tx.update(webhookEndpoints).set({ disabledAt: sql`coalesce(${webhookEndpoints.disabledAt}, now())` })
        .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.organizationId, organization.organizationId)))
        .returning({ id: webhookEndpoints.id });
      if (!disabled) throw new AppError(404, 'Webhook endpoint not found.');
    });
  });
}

export async function rotateWebhookSecret(db: Database, human: Human, endpointId: string, vault: Vault) {
  const organization = await adminFor(db, human);
  const secret = 'whsec_' + randomToken();
  const encryptedSecret = await vault.seal(secret, `webhook:${endpointId}`);
  return db.transaction(async tx => {
    const [endpoint] = await tx.update(webhookEndpoints).set({ encryptedSecret }).where(and(
      eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.organizationId, organization.organizationId),
      isNull(webhookEndpoints.disabledAt),
    )).returning({ id: webhookEndpoints.id });
    if (!endpoint) throw new AppError(404, 'Active webhook not found.');
    await tx.insert(auditLogs).values({ organizationId: organization.organizationId, actorId: human.id,
      action: 'webhook.secret_rotated', subjectId: endpoint.id });
    return { secret };
  });
}

export async function retryWebhook(db: Database, human: Human, deliveryId: string, idempotency?: Idempotency) {
  return db.transaction(async tx => {
    const organization = await adminFor(tx, human);
    return writeOnce(tx, human, organization.organizationId, `POST /api/v1/webhooks/deliveries/${deliveryId.toLowerCase()}/retry`, idempotency, async () => {
      const [row] = await tx.select({ delivery: webhookDeliveries }).from(webhookDeliveries)
        .innerJoin(webhookEndpoints, eq(webhookDeliveries.endpointId, webhookEndpoints.id))
        .where(and(eq(webhookDeliveries.id, deliveryId), eq(webhookEndpoints.organizationId, organization.organizationId),
          isNull(webhookEndpoints.disabledAt))).for('update', { of: webhookEndpoints });
      if (!row) throw new AppError(404, 'Webhook delivery not found.');
      requireCapability(retryCapability(row.delivery, null));
      const [changed] = await tx.update(webhookDeliveries).set({ status: 'pending', dueAt: new Date() })
        .where(and(eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.status, 'failed'))).returning({ id: webhookDeliveries.id });
      if (!changed) throw new AppError(409, 'This delivery cannot be retried now.');
    });
  });
}

export async function fanoutEvents(db: Database) {
  return db.transaction(async tx => {
    const rows = await tx.select().from(outboxEvents).where(isNull(outboxEvents.deliveredAt))
      .orderBy(asc(outboxEvents.createdAt)).limit(50).for('update', { skipLocked: true });
    if (!rows.length) return 0;
    for (const event of rows) {
      if (!events.has(event.type)) continue;
      const endpoints = (await tx.select().from(webhookEndpoints).where(and(
        eq(webhookEndpoints.organizationId, event.organizationId), isNull(webhookEndpoints.disabledAt),
        lte(webhookEndpoints.createdAt, event.createdAt),
        or(isNull(webhookEndpoints.workspaceId), eq(webhookEndpoints.workspaceId, event.workspaceId)),
      ))).filter(endpoint => endpoint.events.includes(event.type));
      if (endpoints.length) await tx.insert(webhookDeliveries).values(
        endpoints.map(endpoint => ({ endpointId: endpoint.id, eventId: event.id })),
      ).onConflictDoNothing();
    }
    await tx.update(outboxEvents).set({ deliveredAt: new Date() }).where(inArray(outboxEvents.id, rows.map(row => row.id)));
    return rows.length;
  });
}

export async function signature(secret: string, timestamp: number, body: string) {
  const utf8 = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Buffer.from(await crypto.subtle.sign('HMAC', key, utf8.encode(`${timestamp}.${body}`))).toString('hex');
}

export async function deliverWebhook(db: Database, vault: Vault, egress: Egress) {
  const now = new Date();
  const lease = crypto.randomUUID();
  const claim = await db.transaction(async tx => {
    const [claimed] = await tx.select({ delivery: webhookDeliveries, workspace: workspaces, organizationStatus: organizations.status })
      .from(webhookDeliveries).innerJoin(outboxEvents, eq(outboxEvents.id, webhookDeliveries.eventId))
      .innerJoin(workspaces, and(eq(workspaces.id, outboxEvents.workspaceId), eq(workspaces.organizationId, outboxEvents.organizationId)))
      .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
      .where(or(
      and(eq(webhookDeliveries.status, 'pending'), lte(webhookDeliveries.dueAt, now)),
      and(eq(webhookDeliveries.status, 'sending'), lte(webhookDeliveries.leaseUntil, now)),
    )).orderBy(asc(webhookDeliveries.dueAt)).limit(1).for('update', { of: [workspaces, webhookDeliveries], skipLocked: true });
    if (!claimed) return;
    const { delivery, workspace, organizationStatus } = claimed;
    if (delivery.lease) await tx.update(webhookAttempts).set({ finishedAt: now }).where(eq(webhookAttempts.id, delivery.lease));
    const [endpoint] = await tx.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, delivery.endpointId));
    const [event] = await tx.select().from(outboxEvents).where(eq(outboxEvents.id, delivery.eventId));
    if (!endpoint || !event || endpoint.organizationId !== workspace.organizationId || workspace.status !== 'active' || organizationStatus !== 'active'
      || endpoint.disabledAt || now.getTime() - delivery.createdAt.getTime() > maxAge) {
      await tx.update(webhookDeliveries).set({ status: 'failed', lease: null, leaseUntil: null }).where(eq(webhookDeliveries.id, delivery.id));
      return;
    }
    await tx.update(webhookDeliveries).set({
      status: 'sending', lease, leaseUntil: new Date(now.getTime() + 30000), attempts: delivery.attempts + 1,
    }).where(eq(webhookDeliveries.id, delivery.id));
    await tx.insert(webhookAttempts).values({ id: lease, deliveryId: delivery.id });
    return { delivery, endpoint, event };
  });
  if (!claim) return false;
  const { delivery, endpoint, event } = claim;
  let status: number | null = null;
  let permanent = false;
  try {
    const timestamp = Math.floor(Date.now() / 1000);
    const secret = await vault.open(endpoint.encryptedSecret, `webhook:${endpoint.id}`);
    const body = JSON.stringify({
      id: event.id, type: event.type, version: 1, occurred_at: event.createdAt.toISOString(),
      organization_id: event.organizationId, workspace_id: event.workspaceId,
      data: { id: event.subjectId, ...event.payload },
    });
    const hmac = await signature(secret, timestamp, body);
    status = await egress.send(endpoint.url, {
      'Content-Type': 'application/json', 'Postset-Event': event.type, 'Postset-Delivery': delivery.id,
      'Postset-Event-Id': event.id, 'Postset-Event-Version': '1', 'Postset-Timestamp': String(timestamp),
      'Postset-Signature': `t=${timestamp},v1=${hmac}`,
    }, body);
  } catch (error) { permanent = error instanceof DestinationError; }
  const delivered = status !== null && status >= 200 && status < 300;
  if (status !== null && status >= 300 && status < 500 && ![408, 425, 429].includes(status)) permanent = true;
  const retry = !permanent && !delivered && delivery.attempts + 1 < maxAttempts;
  await db.transaction(async tx => {
    const [settled] = await tx.update(webhookDeliveries).set({
      status: delivered ? 'delivered' : retry ? 'pending' : 'failed', lease: null, leaseUntil: null, lastStatus: status,
      dueAt: new Date(Date.now() + Math.min(maxDelay, 30000 * 2 ** delivery.attempts + Math.random() * 5000)),
    }).where(and(eq(webhookDeliveries.id, delivery.id), eq(webhookDeliveries.lease, lease))).returning({ id: webhookDeliveries.id });
    if (settled) await tx.update(webhookAttempts).set({
      statusCode: status, latency: Date.now() - now.getTime(), finishedAt: new Date(),
    }).where(eq(webhookAttempts.id, lease));
  });
  return true;
}
