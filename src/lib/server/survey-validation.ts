import { type PhotoMetadata, validatePhotoMetadata } from '$lib/photoMetadata';

export function eventDateIsInFuture(eventDate: string): boolean {
  let normalized = eventDate;
  if (/^\d{4}$/.test(eventDate)) {
    normalized = `${eventDate}-01-01`;
  } else if (/^\d{4}-\d{2}$/.test(eventDate)) {
    normalized = `${eventDate}-01`;
  }
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return false;
  const today = new Date().toISOString().slice(0, 10);
  return parsed.toISOString().slice(0, 10) > today;
}

// UTC+14 starts each day first.
const EARLIEST_OFFSET_MS = 14 * 60 * 60 * 1000;

// A photo without an offset gives a bare date with no time zone, so it is in
// the future only once that day hasn't begun anywhere: in UTC it can still be
// yesterday where the photo was taken.
function photoDateIsInFuture(eventDate: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
    return eventDateIsInFuture(eventDate);
  }
  const latestToday = new Date(Date.now() + EARLIEST_OFFSET_MS)
    .toISOString()
    .slice(0, 10);
  return eventDate > latestToday;
}

/** Photo metadata from a request: well formed, and not dated in the future. */
export function photoMetadataError(
  input: unknown,
  path: string,
): string | null {
  const metadataError = validatePhotoMetadata(input, path);
  if (metadataError) return metadataError;
  const { eventDate } = input as PhotoMetadata;
  return eventDate && photoDateIsInFuture(eventDate)
    ? `${path}.eventDate must not be in the future`
    : null;
}
