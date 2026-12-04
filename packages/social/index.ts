import { linkedinAdapter } from './linkedin.ts';
import { xAdapter } from './x.ts';
import { threadsAdapter } from './threads.ts';
import { metaAdapter } from './meta.ts';
import { pinterestAdapter } from './pinterest.ts';
import { youtubeAdapter } from './youtube.ts';
import { googleBusinessAdapter } from './google-business.ts';
import { tiktokAdapter } from './tiktok.ts';

export const adapters = { x: xAdapter(), linkedin: linkedinAdapter(), threads: threadsAdapter(),
  facebook: metaAdapter('facebook'), instagram: metaAdapter('instagram'), pinterest: pinterestAdapter(),
  youtube: youtubeAdapter(), google_business: googleBusinessAdapter(), tiktok: tiktokAdapter() };
