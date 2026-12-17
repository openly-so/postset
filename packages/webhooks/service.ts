import { writeOnce, type Idempotency } from '../application/idempotency.ts';
import { and, asc, desc, eq, inArray, isNull, lte, or } from 'drizzle-orm';
import type { z } from 'zod';
import { randomToken, type Vault } from '../auth/secrets.ts';
import { adminFor, AppError, workspaceAccess, type Human } from '../application/identity.ts';
import { publicEvents, type webhookInput } from '../contracts/webhooks.ts';
import type { Database } from '../database/index.ts';
import { auditLogs, organizations, outboxEvents, webhookAttempts, webhookDeliveries, webhookEndpoints, workspaces } from '../database/schema.ts';
import { DestinationError, endpointUrl, type Egress } from './network.ts';

const maxAttempts = 8;
const maxAge = 48 * 3600000;
const maxDelay = 6 * 3600000;
const events = new Set<string>(publicEvents);

function publicResponse(endpoint: typeof webhookEndpoints.$inferSelect) {
  const { id, url, workspaceId, events, disabledAt, createdAt } = endpoint;
  return { id, url, workspaceId, events, disabledAt, createdAt };
}

export async function registerWebhook(db: Database, human: Human, input: z.infer<typeof webhookInput>, vault: Vault, egress: Egress, idempotency?: Idempotency) {
  return db.transaction(async tx => {
    const organization = await adminFor(tx, human);
    if (input.workspaceId) await workspaceAccess(tx, human, input.workspaceId, 'manage');
    return writeOnce(tx, human, organization.organizationId, 'POST /api/v1/webhooks', idempotency, async () => {
      let url: string;
      try { url = endpointUrl(input.url).href; await egress.validate(url); }
      catch { throw new AppError(400, 'Enter a publicly reachable HTTPS webhook URL.', 'invalid_webhook_url'); }
      const secret = 'whsec_' + randomToken();
      const id = crypto.randomUUID();
      const [endpoint] = await tx.insert(webhookEndpoints).values({
        id, organizationId: organization.organizationId, workspaceId: input.workspaceId, events: input.events,
        url, encryptedSecret: await vault.seal(secret, `webhook:${id}`),
      }).returning();
      return { ...publicResponse(endpoint), secret };
    }, { vault });
  });
}

export async function listWebhooks(db: Database, human: Human) {
  const organization = await adminFor(db, human);
  return (await db.select().from(webhookEndpoints).where(eq(webhookEndpoints.organizationId, organization.organizationId))
    .orderBy(desc(webhookEndpoints.createdAt))).map(publicResponse);
}

export async function webhookHistory(db: Database, human: Human, endpointId: string) {
  const organization = await adminFor(db, human);
  const [endpoint] = await db.select({ id: webhookEndpoints.id }).from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.organizationId, organization.organizationId), eq(webhookEndpoints.id, endpointId)));
  if (!endpoint) throw new AppError(404, 'Webhook endpoint not found.');
  return db.select({
    id: webhookDeliveries.id, eventId: webhookDeliveries.eventId, type: outboxEvents.type, status: webhookDeliveries.status,
    attempts: webhookDeliveries.attempts, statusCode: webhookDeliveries.lastStatus, createdAt: webhookDeliveries.createdAt,
  }).from(webhookDeliveries).innerJoin(outboxEvents, eq(webhookDeliveries.eventId, outboxEvents.id))
    .where(eq(webhookDeliveries.endpointId, endpoint.id)).orderBy(desc(webhookDeliveries.createdAt)).limit(50);
}

export async function disableWebhook(db: Database, human: Human, endpointId: string, idempotency?: Idempotency) {
  return db.transaction(async tx => {
    const organization = await adminFor(tx, human);
    return writeOnce(tx, human, organization.organizationId, `POST /api/v1/webhooks/${endpointId.toLowerCase()}/disable`, idempotency, async () => {
      const [disabled] = await tx.update(webhookEndpoints).set({ disabledAt: new Date() })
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
          isNull(webhookEndpoints.disabledAt)));
      if (!row) throw new AppError(404, 'Webhook delivery not found.');
      if (Date.now() - row.delivery.createdAt.getTime() >= maxAge) throw new AppError(409, 'The delivery retry window ended.');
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
