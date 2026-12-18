import type { z } from 'zod';
import type { workspaceCapabilities } from '../../packages/contracts/capabilities.ts';

export type Workspace = {
  id: string;
  name: string;
  timezone: string;
  image?: string | null;
  status: 'active' | 'archived' | 'trashed';
  role: 'admin' | 'supervisor' | 'editor' | 'viewer';
  requiresApproval: boolean;
  canSelfApprove: boolean;
  capabilities: z.infer<typeof workspaceCapabilities>;
};

export type Identity = {
  user: { id: string; email: string; name: string; emailVerified: boolean; image?: string };
  organization: { organizationId: string; role: 'admin' | 'member'; name: string } | null;
  plan: { id: 'starter' | 'pro' | 'agency' | null; interval: 'month' | 'year' | null; inbox: boolean } | null;
};

export class RequestError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

export async function request<T>(path: string, body?: unknown): Promise<T> {
  const headers = body === undefined ? undefined : {
    'Content-Type': 'application/json',
    'Idempotency-Key': Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''),
  };
  const response = await fetch(path, headers ? { method: 'POST', headers, body: JSON.stringify(body) } : undefined);
  const result = response.status === 204 ? undefined : await response.json().catch(() => undefined);
  if (!response.ok) {
    throw new RequestError(response.status, result?.error?.message ?? result?.message ?? 'Could not complete the request.', result?.error?.code);
  }
  return result as T;
}

export type PublicConfig = { mode: 'cloud' | 'self-hosted'; emailVerification: boolean; google: boolean; legal: { terms: string; privacy: string } | null; gtm?: string | null; rewrite: boolean; webhookDelivery: boolean; pushKey?: string | null };
