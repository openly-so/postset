export const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'video/mp4']);
export const maximumFileSize = 25 * 1024 * 1024;
export const rejectedFileMessage = 'Choose a PNG, JPEG, WebP or MP4 file up to 25 MB.';

/** Whether a file is a supported type and has a size Postset can store. */
export const validFile = (file: Pick<File, 'size' | 'type'>) => file.size > 0 && file.size <= maximumFileSize && allowedTypes.has(file.type);

/** Splits files into those that can be attached now and those that cannot, given how many more attachments fit. */
export function acceptedFiles(files: File[], remaining: number) {
  const accepted: File[] = [];
  const rejected: File[] = [];
  for (const file of files) (validFile(file) && accepted.length < remaining ? accepted : rejected).push(file);
  return { accepted, rejected };
}
