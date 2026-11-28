/** Deterministic source/image matching. Never rely on AI, file order, or timestamps to pair assets. */
export interface GraphFile {
  id: string;
  name: string;
  eTag?: string;
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  size?: number;
  file?: { mimeType?: string };
  parentReference?: { id?: string };
}
export type Pairing =
  | { kind: 'missing' }
  | { kind: 'matched'; image: GraphFile }
  | { kind: 'ambiguous'; filenames: string[] };

const IMAGE_SUFFIX = /\.featured\.(jpg|jpeg|png|webp)$/i;
const ARTICLE_EXT = /\.(docx|rtf|txt|md)$/i;
export const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

export function isSupportedArticleFile(name: string): boolean {
  return ARTICLE_EXT.test(name);
}
export function isSupportedImageFile(name: string): boolean {
  return IMAGE_SUFFIX.test(name);
}
export function imagePairing(articleName: string, siblings: GraphFile[]): Pairing {
  const stem = articleName.replace(ARTICLE_EXT, '').toLocaleLowerCase('en');
  const matching = siblings.filter(file => file.file && IMAGE_SUFFIX.test(file.name) &&
    file.name.replace(IMAGE_SUFFIX, '').toLocaleLowerCase('en') === stem);
  if (matching.length === 0) return { kind: 'missing' };
  if (matching.length !== 1) return { kind: 'ambiguous', filenames: matching.map(f => f.name) };
  return { kind: 'matched', image: matching[0] };
}

/** Validate actual bytes, not just the SharePoint extension or declared content-type. */
export function detectImageMime(bytes: Uint8Array): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((b,i)=>bytes[i]===b)) return 'image/png';
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0,4)) === 'RIFF' &&
      String.fromCharCode(...bytes.slice(8,12)) === 'WEBP') return 'image/webp';
  return null;
}
export function expectedImageMime(name: string): string | null {
  if (/\.featured\.jpe?g$/i.test(name)) return 'image/jpeg';
  if (/\.featured\.png$/i.test(name)) return 'image/png';
  if (/\.featured\.webp$/i.test(name)) return 'image/webp';
  return null;
}

export class ImageValidationError extends Error {}

export function validateImage(bytes: Uint8Array, filename: string, reportedSize?: number): string {
  if (!expectedImageMime(filename)) throw new ImageValidationError('Unsupported featured image extension');
  if (reportedSize !== undefined && reportedSize > MAX_IMAGE_BYTES) throw new ImageValidationError('Image exceeds 3 MiB limit');
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new ImageValidationError('Image empty or exceeds 3 MiB limit');
  const actual = detectImageMime(bytes);
  if (!actual || actual !== expectedImageMime(filename)) throw new ImageValidationError('Image magic bytes do not match filename');
  return actual;
}
/** Only accept metadata links returned from the intended Graph API host. */
export function graphNextLink(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'graph.microsoft.com' ||
      !parsed.pathname.startsWith('/v1.0/drives/')) throw new Error('Unsafe Graph pagination URL');
  return parsed.toString();
}
export function isOldEnoughForScan(file: GraphFile, nowMs: number, minimumAgeMs = 120_000): boolean {
  const time = file.lastModifiedDateTime || file.createdDateTime;
  return typeof time === 'string' && Number.isFinite(Date.parse(time)) &&
    nowMs - Date.parse(time) >= minimumAgeMs;
}
export function isValidJobFileIdentity(item: GraphFile): boolean {
  return !!item.id && !!item.eTag && !!item.name && !!item.createdDateTime &&
    Number.isFinite(Date.parse(item.createdDateTime));
}
