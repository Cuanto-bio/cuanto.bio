// The occurrences a surveyor records against one survey target. A target's
// count is the sum of disjoint occurrences: individuals documented with photos,
// plus a remainder of undocumented individuals. Nothing in the lexicon marks the
// remainder; on a published survey it is the occurrence without media, and in a
// draft it is local state.
// https://tangled.org/cuanto.bio/cuanto.bio/issues/110

import type { OccurrenceMedia } from '$lib/offline/db';
import type { PhotoMetadata } from '$lib/photoMetadata';

/** The most media refs bio.lexicons.temp.v0-1.occurrence allows. */
export const MAX_PHOTOS_PER_OCCURRENCE = 10;

export interface DocumentPhoto {
  // Key into the pending-photos store for a photo not yet published. Published
  // photos use their media record's AT-URI, and also carry `ref`.
  localId: string;
  mimeType: string;
  alt?: string;
  aspectRatio?: { width: number; height: number };
  // The media record, for a photo already published.
  ref?: { uri: string; cid: string };
  // Where to load a published photo from.
  url?: string;
}

export interface DocumentedOccurrence {
  localId: string;
  // Set once the occurrence exists on the PDS (survey editing only).
  atUri?: string;
  organismQuantity: string;
  photos: DocumentPhoto[];
  // The date and position read from the photo that documented it, if the
  // surveyor chose to use them. Only sent on the save that documents it.
  photoMetadata?: PhotoMetadata;
}

export interface TargetOccurrences {
  remainder: number;
  // The existing occurrence holding the remainder (survey editing only).
  remainderUri?: string;
  documented: DocumentedOccurrence[];
}

/**
 * An organismQuantity as a number, or 0 if it isn't one. Not parseInt: another
 * client can record a fraction, as with percent cover, and a count truncated
 * here would be written back over the real one on the next edit.
 */
export function parseQuantity(value: string | undefined): number {
  const n = Number(value ?? 0);
  return Number.isNaN(n) ? 0 : n;
}

export function targetTotal(state: TargetOccurrences): number {
  return state.documented.reduce(
    (sum, d) => sum + parseQuantity(d.organismQuantity),
    state.remainder,
  );
}

/**
 * A published occurrence's photos, for the form. Built from its strong refs
 * rather than from the hydrated records, which can lag behind them: a ref with
 * no record indexed yet is still a photo of this occurrence, and it has to stay
 * in the list or saving the list would delete it. A record named twice is
 * listed once, since the form keys photos by it.
 */
export function occurrencePhotos(
  refs: { uri: string; cid: string }[] | undefined,
  hydrated: OccurrenceMedia[] | undefined,
): DocumentPhoto[] {
  const unique = new Map((refs ?? []).map((ref) => [ref.uri, ref]));
  return [...unique.values()].map(({ uri, cid }) => {
    const media = hydrated?.find((m) => m.atUri === uri);
    return {
      localId: uri,
      mimeType: media?.mimeType ?? '',
      alt: media?.alt,
      aspectRatio: media?.aspectRatio,
      ref: { uri, cid },
      url: media?.url,
    };
  });
}

/**
 * The number of individuals a photo can document: at least one, at most what is
 * left undocumented, so a photo redistributes the count rather than raising
 * it. With nothing left undocumented the photo shows individuals not counted
 * yet, so it is not capped.
 */
export function clampDocumentCount(k: number, remainder: number) {
  const whole = Math.max(Number.isNaN(k) ? 1 : Math.trunc(k), 1);
  return remainder < 1 ? whole : Math.min(whole, remainder);
}

/**
 * Documents K individuals of a target with a photo. K below the remainder
 * splits off a new occurrence. K equal to it means the remainder occurrence
 * itself gains the photo, so there is no zero-quantity record left behind; that
 * covers photographing the only individual of a target. With no remainder the
 * new occurrence adds to the total. `photoMetadata` goes on the occurrence
 * either way.
 */
export function documentIndividuals(
  state: TargetOccurrences,
  k: number,
  photo: DocumentPhoto,
  localId: string,
  photoMetadata?: PhotoMetadata,
): TargetOccurrences {
  const count = clampDocumentCount(k, state.remainder);
  const absorbs = count === state.remainder;
  const occurrence: DocumentedOccurrence = {
    localId,
    ...(absorbs && state.remainderUri ? { atUri: state.remainderUri } : {}),
    organismQuantity: String(count),
    photos: [photo],
    ...(photoMetadata ? { photoMetadata } : {}),
  };
  return {
    // Individuals not counted yet come from outside the remainder.
    remainder: Math.max(state.remainder - count, 0),
    remainderUri: absorbs ? undefined : state.remainderUri,
    documented: [...state.documented, occurrence],
  };
}

/**
 * Undoes documenting: the individuals go back to the remainder. When there is
 * no remainder occurrence the published one simply becomes it. Otherwise the
 * published one has to be deleted, which `deletedUri` reports.
 */
export function removeDocumented(
  state: TargetOccurrences,
  localId: string,
): { state: TargetOccurrences; deletedUri?: string } {
  const removed = state.documented.find((d) => d.localId === localId);
  if (!removed) return { state };
  const takesOver = !state.remainderUri && !!removed.atUri;
  return {
    state: {
      remainder: state.remainder + parseQuantity(removed.organismQuantity),
      remainderUri: takesOver ? removed.atUri : state.remainderUri,
      documented: state.documented.filter((d) => d.localId !== localId),
    },
    deletedUri: takesOver ? undefined : removed.atUri,
  };
}

/**
 * Derives a target's state from its published occurrences: the first without
 * media is the remainder. Another client could have written more than one of
 * those, so any others stay listed as documented rather than being dropped.
 */
export function splitTargetOccurrences(
  occurrences: {
    atUri: string;
    organismQuantity: string;
    photos: DocumentPhoto[];
  }[],
): TargetOccurrences {
  const remainderOcc = occurrences.find((o) => o.photos.length === 0);
  return {
    remainder: parseQuantity(remainderOcc?.organismQuantity),
    remainderUri: remainderOcc?.atUri,
    documented: occurrences
      .filter((o) => o !== remainderOcc)
      .map((o) => ({ ...o, localId: o.atUri })),
  };
}

/** What a survey found: each target once, plus each incidental. */
export function countFound(occurrences: { protocolTargetUri?: string }[]) {
  const targets = occurrences.flatMap((o) => o.protocolTargetUri ?? []);
  return new Set(targets).size + (occurrences.length - targets.length);
}

/** Individuals can be set aside and photographed; percent cover cannot. */
export function canDocument(organismQuantityType: string | undefined): boolean {
  return !organismQuantityType || organismQuantityType === 'individuals';
}
