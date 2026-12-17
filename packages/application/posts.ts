import type { z } from 'zod';
import type { publicationPageInput } from '../contracts/publishing.ts';
import type { Capability } from '../contracts/capabilities.ts';
import type { Database } from '../database/index.ts';
import { publicationList } from '../publishing/schedule.ts';
import { listDrafts } from './drafts.ts';
import { AppError, type Human } from './identity.ts';
import type { SocialServices } from './social.ts';

export async function getPost(db: Database, human: Human, workspaceId: string, postId: string,
  availability: Capability, services: SocialServices) {
  const [draft] = await listDrafts(db, human, { workspaceId, postId, availability });
  if (draft) return { post: { ...draft, status: 'draft' as const } };
  const { posts: [post] } = await publicationList(db, human, services.vault, workspaceId, { limit: 1 }, { availability, services, postId });
  if (!post) throw new AppError(404, 'Post not found.', 'not_found');
  return { post };
}

export async function listPosts(db: Database, human: Human, workspaceId: string | undefined, range: z.infer<typeof publicationPageInput>,
  availability: Capability, services: SocialServices, draftPagination: 'shared' | 'separate') {
  if (draftPagination === 'shared') {
    return publicationList(db, human, services.vault, workspaceId, range, { availability, services, includeDrafts: true });
  }
  // Existing MCP clients page through publications and receive drafts separately.
  const [drafts, page] = await Promise.all([
    listDrafts(db, human, { workspaceId, availability }),
    publicationList(db, human, services.vault, workspaceId, range, { availability, services }),
  ]);
  return { ...page, drafts };
}
