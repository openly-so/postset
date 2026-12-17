import { z } from 'zod';
import { createAccessInput } from './access.ts';
import { id } from './identity.ts';
import { pageQuery } from './publishing.ts';
import { webhookInput } from './webhooks.ts';

const [apiKeyCredential, agentCredential] = createAccessInput.options;
export const apiKeyInput = apiKeyCredential.omit({ kind: true });
export const agentInput = agentCredential.omit({ kind: true });
export const agentUpdate = apiKeyInput.pick({ scopes: true, workspaces: true }).partial()
  .refine(input => input.scopes !== undefined || input.workspaces !== undefined, 'Choose scopes or workspaces to update.');

export const agentAuthorization = z.object({ nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
export const webhookUpdate = webhookInput.pick({ url: true, events: true }).partial().extend({ enabled: z.boolean().optional() })
  .refine(input => input.url !== undefined || input.events !== undefined || input.enabled !== undefined, 'Choose a webhook setting to update.');
export const webhookDeliveryQuery = pageQuery.extend({ endpointId: id.optional() });
