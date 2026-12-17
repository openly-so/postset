import { z } from 'zod';
import { id } from './identity.ts';

export const mediaTypes = ['image/png', 'image/jpeg', 'image/webp', 'video/mp4'] as const;
export const maximumMediaBytes = 25 * 1024 * 1024;
export const mediaIntent = z.object({
  workspaceId: id,
  filename: z.string().trim().min(1).max(255),
  mimeType: z.enum(mediaTypes),
  size: z.number().int().positive().max(maximumMediaBytes),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export const workspaceMediaIntent = mediaIntent.omit({ workspaceId: true });
