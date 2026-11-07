import { didFromAtUri } from '$lib/atUri';
import { remarkByteLength } from '$lib/remarks';
import { MAX_PHOTOS_PER_OCCURRENCE } from '$lib/targetOccurrences';

// Mirror the image blob constraints in the bio.lexicons.temp.v0-1.media lexicon.
export const MEDIA_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const MEDIA_MAX_BYTES = 10_000_000;
// The lexicon's maxLength counts UTF-8 bytes, not characters, as with a remark.
export const ALT_MAX_BYTES = 1000;

// Fixed for now; a per-user default license is a follow-up to
// https://tangled.org/cuanto.bio/cuanto.bio/issues/110
export const DEFAULT_MEDIA_LICENSE =
  'https://creativecommons.org/licenses/by/4.0/';

export interface AspectRatio {
  width: number;
  height: number;
}

export interface BlobRefInput {
  $type: 'blob';
  ref: { $link: string };
  mimeType: string;
  size: number;
}

/** A photo uploaded as a blob, whose media record the server is to write. */
export interface NewMediaInput {
  // Stable across retries, so the record's rkey is too.
  localId: string;
  image: BlobRefInput;
  alt?: string;
  aspectRatio?: AspectRatio;
}

/** An existing media record to keep, on an edit. */
export interface MediaRefInput {
  uri: string;
  cid: string;
}

export type MediaInput = NewMediaInput | MediaRefInput;

export function isMediaRef(input: MediaInput): input is MediaRefInput {
  return 'uri' in input;
}

/** Proxied through us so a signed-out visitor needs no PDS access of their own. */
export function mediaImageUrl(did: string, blobCid: string): string {
  const params = new URLSearchParams({ did, cid: blobCid });
  return `/api/blobs/image?${params}`;
}

// Identifies an image from its leading bytes. The declared type can't be
// trusted in either direction: anyone can publish any blob, and we serve these
// from our own origin, so an HTML or SVG blob labelled as an image must never
// go out as one. A browser's file.type is no better, coming from the extension.
export function sniffImageType(bytes: Uint8Array): string | null {
  const ascii = (start: number, end: number) =>
    String.fromCharCode(...bytes.subarray(start, end));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * An occurrence's media refs, each record once. Occurrence records are indexed
 * unvalidated, from any repo, so anything that isn't a ref is dropped rather
 * than throwing on every read of the survey.
 */
export function mediaRefs(media: unknown): MediaRefInput[] {
  if (!Array.isArray(media)) return [];
  const byUri = new Map<string, MediaRefInput>();
  for (const m of media) {
    if (typeof m?.uri === 'string' && !byUri.has(m.uri)) {
      byUri.set(m.uri, { uri: m.uri, cid: m.cid });
    }
  }
  return [...byUri.values()];
}

// An occurrence's media refs that are in the surveyor's own repo. A ref can name
// any AT-URI, and deleteRecord signs in as the DID in the URI, so only these are
// ours to delete.
export function ownMediaUris(
  did: string,
  media: { uri: string }[] | undefined,
): string[] {
  return mediaRefs(media)
    .map((m) => m.uri)
    .filter((uri) => didFromAtUri(uri) === did);
}

function positiveInteger(n: unknown): boolean {
  return Number.isInteger(n) && (n as number) >= 1;
}

function newMediaError(input: NewMediaInput, path: string): string | null {
  if (typeof input.localId !== 'string' || !input.localId) {
    return `${path}.localId is required`;
  }
  if (!input.image?.ref?.$link) return `${path}.image must be a blob ref`;
  if (!MEDIA_MIME_TYPES.includes(input.image.mimeType)) {
    return `${path}.image must be a JPEG, PNG or WebP`;
  }
  if (input.image.size > MEDIA_MAX_BYTES) {
    return `${path}.image must be at most ${MEDIA_MAX_BYTES} bytes`;
  }
  if (input.alt != null) {
    if (
      typeof input.alt !== 'string' ||
      remarkByteLength(input.alt) > ALT_MAX_BYTES
    ) {
      return `${path}.alt must be at most ${ALT_MAX_BYTES} bytes`;
    }
  }
  if (input.aspectRatio != null) {
    const { width, height } = input.aspectRatio;
    if (!positiveInteger(width) || !positiveInteger(height)) {
      return `${path}.aspectRatio must be positive integers`;
    }
  }
  return null;
}

/**
 * Checks an occurrence's media list. A ref is only valid on an edit, and only
 * for a record the occurrence already names (`existingUris`, undefined when
 * creating), so a payload can't point an occurrence at someone else's photo.
 */
export function validateOccurrenceMedia(
  media: MediaInput[],
  path: string,
  existingUris?: Set<string>,
): string | null {
  if (!Array.isArray(media)) return `${path} must be an array`;
  if (media.length > MAX_PHOTOS_PER_OCCURRENCE) {
    return `${path} can have at most ${MAX_PHOTOS_PER_OCCURRENCE} photos`;
  }
  for (const [i, item] of media.entries()) {
    // `in` throws on anything but an object, and this is request JSON.
    if (typeof item !== 'object' || item === null) {
      return `${path}[${i}] must be a photo`;
    }
    if (isMediaRef(item)) {
      if (!existingUris?.has(item.uri)) {
        return `${path}[${i}] is not a photo of this occurrence`;
      }
      continue;
    }
    const mediaError = newMediaError(item, `${path}[${i}]`);
    if (mediaError) return mediaError;
  }
  return null;
}
