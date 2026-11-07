import { generateGpx } from '$lib/gpx';
import logger from '$lib/logger';
import type { BlobRefInput, MediaInput } from '$lib/media';
import { hasUnresolvedIncidentals } from '$lib/surveys';
import type { DocumentPhoto } from '$lib/targetOccurrences';
import type { PendingPhoto, PendingSurvey } from './db';
import { deletePendingSurvey, getPendingPhoto, getPendingSurveys } from './db';

export class PdsSessionExpiredError extends Error {
  constructor() {
    super('AT Protocol session expired. Please sign in again.');
  }
}

// Live session, but missing (or only partially granted) a scope the write needs.
// Mirrors the server class of the same name. Extends PdsSessionExpiredError so
// existing `instanceof PdsSessionExpiredError` catches still route it through the
// re-auth flow; callers that want the sharper "grant one more permission" copy
// narrow with `instanceof PdsScopeInsufficientError`.
export class PdsScopeInsufficientError extends PdsSessionExpiredError {
  constructor() {
    super();
    this.message =
      'Cuanto needs an additional permission. Please sign in again to grant it.';
  }
}

// The two auth failures a survey upload can hit need different alert copy:
// 'expired' -> "sign in again", 'permission' -> "grant one more permission".
// Returns null for anything else (a real upload failure, offline, ...).
export function authIssueFromError(
  err: unknown,
): 'permission' | 'expired' | null {
  // PdsScopeInsufficientError extends PdsSessionExpiredError, so check it first.
  if (err instanceof PdsScopeInsufficientError) return 'permission';
  if (err instanceof PdsSessionExpiredError) return 'expired';
  return null;
}

// Turns a failed /api response into the right error class: 403
// pds_permission_required -> PdsScopeInsufficientError, any 401 ->
// PdsSessionExpiredError, anything else -> a generic Error with `context`.
async function throwUploadError(
  resp: Response,
  context: string,
): Promise<never> {
  const body = (await resp.json().catch(() => ({}))) as { error?: string };
  throw (
    pdsAuthErrorFromResponse(resp.status, body) ??
    new Error(`${context}: ${resp.status}`)
  );
}

/** The auth error class for a failed /api response's status and body, if any. */
export function pdsAuthErrorFromResponse(
  status: number,
  body: { error?: string },
): PdsSessionExpiredError | null {
  if (status === 403 && body.error === 'pds_permission_required') {
    return new PdsScopeInsufficientError();
  }
  // Both `pds_session_expired` and the plain 401 for a dead app credential: the
  // way forward is the same, and neither is a connectivity failure.
  if (status === 401) return new PdsSessionExpiredError();
  return null;
}

type GpxBlobRef = {
  $type: 'blob';
  ref: { $link: string };
  mimeType: string;
  size: number;
};

export async function uploadGpxBlob(gpxText: string): Promise<GpxBlobRef> {
  const resp = await fetch('/api/blobs/gpx', {
    method: 'POST',
    headers: { 'Content-Type': 'application/gpx+xml' },
    body: new TextEncoder().encode(gpxText),
  });
  if (!resp.ok) {
    await throwUploadError(resp, 'GPX upload failed');
  }
  const body = (await resp.json()) as { blob: GpxBlobRef };
  return body.blob;
}

async function uploadImageBlob(photo: PendingPhoto): Promise<BlobRefInput> {
  const resp = await fetch('/api/blobs/image', {
    method: 'POST',
    headers: { 'Content-Type': photo.mimeType },
    body: photo.bytes,
  });
  if (!resp.ok) {
    await throwUploadError(resp, 'Photo upload failed');
  }
  const body = (await resp.json()) as { blob: BlobRefInput };
  return body.blob;
}

/**
 * Uploads an occurrence's new photos and returns its media inputs, in order.
 * Published photos pass through as refs. Must finish before the occurrence is
 * sent, since the server writes the media records from these blob refs.
 *
 * A photo whose bytes are gone (storage evicted, say) is skipped: it can never
 * upload, and refusing would strand the survey's counts in the queue forever.
 */
export async function uploadOccurrencePhotos(
  photos: DocumentPhoto[],
): Promise<MediaInput[]> {
  const media: MediaInput[] = [];
  for (const photo of photos) {
    if (photo.ref) {
      media.push(photo.ref);
      continue;
    }
    const pending = await getPendingPhoto(photo.localId);
    if (!pending) {
      logger.warn({ localId: photo.localId }, 'Photo bytes missing; skipping');
      continue;
    }
    media.push({
      localId: photo.localId,
      image: await uploadImageBlob(pending),
      ...(photo.alt ? { alt: photo.alt } : {}),
      ...(photo.aspectRatio ? { aspectRatio: photo.aspectRatio } : {}),
    });
  }
  return media;
}

export async function uploadPendingSurvey(
  survey: PendingSurvey,
): Promise<{ surveyUri: string; handle: string }> {
  const {
    gpsTrack,
    trackSource,
    publishPoint,
    publishBbox,
    publishTrack,
    // A local view preference for resuming drafts; nothing to publish.
    targetFilter: _targetFilter,
    // How the draft resumes (#87); local only, like targetFilter.
    mode: _mode,
    ...rest
  } = survey;

  let track: { gpx: GpxBlobRef; source: 'device' | 'uploaded' } | undefined;
  if (publishTrack && gpsTrack && gpsTrack.length > 0) {
    const gpxText = generateGpx(rest.locationName || 'Survey track', gpsTrack);
    const blob = await uploadGpxBlob(gpxText);
    track = { gpx: blob, source: trackSource ?? 'device' };
  }

  // One at a time, like everything here: a survey can hold many photos, and a
  // phone on field signal should not be uploading them all at once.
  const occurrences = [];
  for (const { photos, ...occurrence } of rest.occurrences) {
    occurrences.push(
      photos?.length
        ? { ...occurrence, media: await uploadOccurrencePhotos(photos) }
        : occurrence,
    );
  }

  const payload = {
    ...rest,
    occurrences,
    latitude: publishPoint ? rest.latitude : null,
    longitude: publishPoint ? rest.longitude : null,
    gpsBbox: publishBbox ? rest.gpsBbox : undefined,
    track,
  };
  const resp = await fetch('/api/surveys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    await throwUploadError(resp, 'Upload failed');
  }
  return (await resp.json()) as { surveyUri: string; handle: string };
}

export async function uploadAllPending(): Promise<void> {
  const pending = await getPendingSurveys();
  for (const survey of pending) {
    if (!survey.complete) continue;
    if (hasUnresolvedIncidentals(survey.incidentals ?? [])) continue;
    try {
      await uploadPendingSurvey(survey);
      if (survey.id != null) await deletePendingSurvey(survey.id);
    } catch (err) {
      if (err instanceof PdsSessionExpiredError) throw err;
      // leave in queue; will retry next call
    }
  }
}
