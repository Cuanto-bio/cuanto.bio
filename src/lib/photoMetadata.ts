// When and where a photo was taken, read from its EXIF, for the occurrence it
// documents. Read on the device, so it works offline and the surveyor can see
// and decline it before it goes anywhere.
// https://tangled.org/cuanto.bio/cuanto.bio/issues/112

export interface PhotoMetadata {
  eventDate?: string;
  decimalLatitude?: string;
  decimalLongitude?: string;
  coordinateUncertaintyInMeters?: number;
}

// As in src/lib/occurrenceMetadata.ts.
const COORD_PRECISION = 7;

const EXIF_DATETIME = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
const EXIF_OFFSET = /^[+-]\d{2}:\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/;

interface ExifTags {
  DateTimeOriginal?: unknown;
  OffsetTimeOriginal?: unknown;
  GPSLatitude?: unknown;
  GPSLatitudeRef?: unknown;
  GPSLongitude?: unknown;
  GPSLongitudeRef?: unknown;
  GPSHPositioningError?: unknown;
}

// EXIF keeps a wall-clock time, and its offset in a separate tag that many
// cameras leave out. Without one there is no way to tell what instant it was,
// so the date alone is all we claim rather than inventing a time zone.
function eventDateFrom(tags: ExifTags): string | undefined {
  if (typeof tags.DateTimeOriginal !== 'string') return undefined;
  const m = EXIF_DATETIME.exec(tags.DateTimeOriginal.trim());
  // Some cameras write zeros for a date they don't know.
  if (!m || m[1] === '0000') return undefined;
  const [, y, mo, d, h, mi, s] = m;
  const date = `${y}-${mo}-${d}`;
  const offset =
    typeof tags.OffsetTimeOriginal === 'string'
      ? tags.OffsetTimeOriginal.trim()
      : '';
  return EXIF_OFFSET.test(offset) ? `${date}T${h}:${mi}:${s}${offset}` : date;
}

// Degrees, minutes and seconds, signed by the hemisphere reference.
function degrees(dms: unknown, ref: unknown, negativeRef: string) {
  if (!Array.isArray(dms) || dms.length !== 3) return undefined;
  const [deg, min, sec] = dms.map(Number);
  const value = deg + min / 60 + sec / 3600;
  if (!Number.isFinite(value)) return undefined;
  return ref === negativeRef ? -value : value;
}

function positionFrom(tags: ExifTags): PhotoMetadata {
  const lat = degrees(tags.GPSLatitude, tags.GPSLatitudeRef, 'S');
  const lng = degrees(tags.GPSLongitude, tags.GPSLongitudeRef, 'W');
  if (lat === undefined || lng === undefined) return {};
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return {};
  // Some devices write zeros for a position they never fixed, and on by default
  // it would put the occurrence in the Gulf of Guinea.
  if (lat === 0 && lng === 0) return {};
  const error = Number(tags.GPSHPositioningError);
  return {
    decimalLatitude: lat.toFixed(COORD_PRECISION),
    decimalLongitude: lng.toFixed(COORD_PRECISION),
    // Rounded up, since the uncertainty has to contain the whole location.
    ...(tags.GPSHPositioningError != null &&
    Number.isFinite(error) &&
    error >= 0
      ? { coordinateUncertaintyInMeters: Math.ceil(error) }
      : {}),
  };
}

// A camera's clock can be wrong, and the server refuses a date that isn't one
// or hasn't happened yet: a queued survey carrying it would never upload.
function usableDate(eventDate: string): boolean {
  if (validatePhotoMetadata({ eventDate }, 'eventDate') !== null) return false;
  // Without an offset it is a day on this device's clock, from its midnight.
  const instant = Date.parse(
    DATE.test(eventDate) ? `${eventDate}T00:00:00` : eventDate,
  );
  return instant <= Date.now();
}

/** A photo's date and position from its EXIF, or null when it has neither. */
export async function readPhotoMetadata(
  bytes: ArrayBuffer,
): Promise<PhotoMetadata | null> {
  let tags: ExifTags | undefined;
  try {
    // Loaded when a photo is picked: nothing else needs it, and the server,
    // which imports this module only to validate, never does.
    const { default: exifr } = await import('exifr');
    tags = await exifr.parse(bytes, {
      pick: [
        'DateTimeOriginal',
        'OffsetTimeOriginal',
        'GPSLatitude',
        'GPSLatitudeRef',
        'GPSLongitude',
        'GPSLongitudeRef',
        'GPSHPositioningError',
      ],
      // Raw values: a revived date is parsed in the device's time zone, which
      // need not be the one the photo was taken in.
      reviveValues: false,
      translateValues: false,
    });
  } catch {
    return null;
  }
  if (!tags) return null;
  const eventDate = eventDateFrom(tags);
  const metadata = {
    ...(eventDate && usableDate(eventDate) ? { eventDate } : {}),
    ...positionFrom(tags),
  };
  return Object.keys(metadata).length > 0 ? metadata : null;
}

// Date.parse rolls a day the month lacks over into the next month.
function calendarDate(ymd: string): boolean {
  const d = new Date(`${ymd}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
}

function coordinate(value: unknown, max: number): boolean {
  if (typeof value !== 'string' || value.trim() === '') return false;
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= max;
}

/** Checks photo metadata from a request, as readPhotoMetadata would give it. */
export function validatePhotoMetadata(
  input: unknown,
  path: string,
): string | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return `${path} must be an object`;
  }
  const m = input as PhotoMetadata;
  if (m.eventDate !== undefined) {
    if (
      typeof m.eventDate !== 'string' ||
      !(DATE.test(m.eventDate) || DATETIME_WITH_OFFSET.test(m.eventDate)) ||
      Number.isNaN(Date.parse(m.eventDate)) ||
      !calendarDate(m.eventDate.slice(0, 10))
    ) {
      return `${path}.eventDate must be a date, or a datetime with an offset`;
    }
  }
  const hasLat = m.decimalLatitude !== undefined;
  const hasLng = m.decimalLongitude !== undefined;
  if (hasLat !== hasLng) {
    return `${path} must have both decimalLatitude and decimalLongitude`;
  }
  if (hasLat && !coordinate(m.decimalLatitude, 90)) {
    return `${path}.decimalLatitude must be between -90 and 90`;
  }
  if (hasLng && !coordinate(m.decimalLongitude, 180)) {
    return `${path}.decimalLongitude must be between -180 and 180`;
  }
  if (m.coordinateUncertaintyInMeters !== undefined) {
    if (!hasLat) {
      return `${path}.coordinateUncertaintyInMeters needs coordinates`;
    }
    if (
      !Number.isInteger(m.coordinateUncertaintyInMeters) ||
      m.coordinateUncertaintyInMeters < 0
    ) {
      return `${path}.coordinateUncertaintyInMeters must be a non-negative integer`;
    }
  }
  return null;
}
