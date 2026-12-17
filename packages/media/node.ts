import type { MediaEngine } from './normalize.ts';

export function nodeMediaEngine(url?: string): MediaEngine | undefined {
  if (!url) return;
  const origin = new URL(url);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.href !== origin.origin + '/') {
    throw new Error('POSTSET_MEDIA_ENGINE_URL must be an HTTP origin.');
  }
  return {
    fetch(request) {
      return fetch(new Request(new URL(new URL(request.url).pathname, origin), request), { redirect: 'error' });
    },
  };
}
