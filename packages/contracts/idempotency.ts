import { z } from 'zod';

export const idempotencyKey = z.string().regex(/^[!-~]{1,128}$/)
  .describe('A client-generated key reused for retries of the same request.');
