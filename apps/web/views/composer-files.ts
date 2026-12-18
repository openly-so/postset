export const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'video/mp4']);
export const maximumFileSize = 25 * 1024 * 1024;
export const rejectedFileMessage = 'Choose a PNG, JPEG, WebP or MP4 file up to 25 MB.';

/** Whether a file is a supported type and has a size Postset can store. */
export const validFile = (file: Pick<File, 'size' | 'type'>) => file.size > 0 && file.size <= maximumFileSize && allowedTypes.has(file.type);

/** Splits files into those that can be attached now, those that are not supported, and valid ones that no longer fit. */
export function acceptedFiles(files: File[], remaining: number) {
  const accepted: File[] = [];
  const invalid: File[] = [];
  const overflow: File[] = [];
  for (const file of files) (!validFile(file) ? invalid : accepted.length < remaining ? accepted : overflow).push(file);
  return { accepted, invalid, overflow };
}
