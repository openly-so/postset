export const maximumDraftAttachments = 10;

export const attachmentFormats = {
  blueskyImages: { minimum: 1, maximum: 4, size: 2_000_000, types: ['image/jpeg', 'image/png', 'image/webp'],
    hint: 'Bluesky supports up to 4 JPG, PNG or WebP images, up to 2 MB each.' },
  instagramCarousel: { minimum: 2, maximum: maximumDraftAttachments, size: 8_000_000, types: ['image/jpeg'],
    hint: 'An Instagram carousel needs 2 to 10 JPG images, up to 8 MB each.' },
} as const;

export type AttachmentFormat = keyof typeof attachmentFormats;

export function attachmentFormatFor(provider: string) {
  if (provider === 'bluesky') return 'blueskyImages' as const;
  if (provider === 'instagram') return 'instagramCarousel' as const;
}

export function attachmentIssue(format: AttachmentFormat, items: { mimeType: string; size: number }[]) {
  const { minimum, maximum, types, size, hint } = attachmentFormats[format];
  if (items.length < minimum || items.length > maximum ||
      items.some(item => item.size < 1 || item.size > size || !types.some(type => type === item.mimeType))) return hint;
  return null;
}

export const publicationMediaDescription = 'Attach uploaded media to the draft in display order. Bluesky accepts up to four JPG, PNG or WebP images (2 MB each). Instagram accepts a single JPG or a carousel of two to ten JPG images (8 MB each). Check the destination account’s publishingFormats before publishing.';
