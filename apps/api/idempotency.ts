import type { Context } from 'hono';
import { fingerprintRequest, type Idempotency } from '../../packages/application/idempotency.ts';
import { AppError } from '../../packages/application/identity.ts';
import { idempotencyKey } from '../../packages/contracts/idempotency.ts';

export function restIdempotency(context: Context, required: true, workspaceId?: string): Promise<Idempotency>;
export function restIdempotency(context: Context): Promise<Idempotency | undefined>;
export async function restIdempotency(context: Context, required = false, workspaceId?: string) {
  const header = context.req.header('Idempotency-Key');
  if (header === undefined && !required) return;
  const key = idempotencyKey.safeParse(header);
  if (!key.success) throw new AppError(400, 'Send an Idempotency-Key of 1 to 128 visible ASCII characters.', 'invalid_idempotency_key');
  const raw = await context.req.text();
  let body: unknown;
  if (raw) {
    try { body = { json: JSON.parse(raw) }; }
    catch { body = { raw }; }
  }
  return fingerprintRequest(key.data, workspaceId ? { workspaceId, body } : body);
}
