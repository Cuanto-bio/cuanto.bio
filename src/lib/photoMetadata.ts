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

// What the photo's EXIF says, kept in parts so the surveyor can choose which
// to use. `time` is the camera's wall clock, and `offset` its time zone offset
// when the camera recorded one.
export interface PhotoReading {
  date?: string;
  time?: string;
  offset?: string;
  decimalLatitude?: string;
  decimalLongitude?: string;
  coordinateUncertaintyInMeters?: number;
}

// Which parts of a PhotoReading to use. `timeZone` is an IANA time zone, or an
// offset like the one the camera recorded.
export interface PhotoChoices {
  date: boolean;
  time: boolean;
  location: boolean;
  timeZone: string;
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
// so the surveyor chooses the time zone (#112).
function dateTimeFrom(tags: ExifTags): PhotoReading {
  if (typeof tags.DateTimeOriginal !== 'string') return {};
  const m = EXIF_DATETIME.exec(tags.DateTimeOriginal.trim());
  // Some cameras write zeros for a date they don't know.
  if (!m || m[1] === '0000') return {};
  const [, y, mo, d, h, mi, s] = m;
  const date = `${y}-${mo}-${d}`;
  if (!usableDate(date)) return {};
  const offset =
    typeof tags.OffsetTimeOriginal === 'string'
      ? tags.OffsetTimeOriginal.trim()
      : '';
  return {
    date,
    time: `${h}:${mi}:${s}`,
    ...(EXIF_OFFSET.test(offset) ? { offset } : {}),
  };
}

// Degrees, minutes and seconds, signed by the hemisphere reference.
function degrees(dms: unknown, ref: unknown, negativeRef: string) {
  if (!Array.isArray(dms) || dms.length !== 3) return undefined;
  const [deg, min, sec] = dms.map(Number);
  const value = deg + min / 60 + sec / 3600;
  if (!Number.isFinite(value)) return undefined;
  return ref === negativeRef ? -value : value;
}

function positionFrom(tags: ExifTags): PhotoReading {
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
function usableDate(date: string): boolean {
  if (validatePhotoMetadata({ eventDate: date }, 'eventDate') !== null) {
    return false;
  }
  // A day on this device's clock, from its midnight.
  return Date.parse(`${date}T00:00:00`) <= Date.now();
}

/** Whether an eventDate is still to come, which the server refuses. */
export function inFuture(eventDate: string): boolean {
  return (
    Date.parse(DATE.test(eventDate) ? `${eventDate}T00:00:00` : eventDate) >
    Date.now()
  );
}

const pad = (n: number) => String(n).padStart(2, '0');

// Minutes a time zone is ahead of UTC at an instant.
function zoneOffsetMinutes(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(instant);
  const part = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(
    part('year'),
    part('month') - 1,
    part('day'),
    part('hour'),
    part('minute'),
    part('second'),
  );
  return Math.round((wall - instant) / 60000);
}

/** The offset, like -07:00, of a time zone at a wall-clock time there. */
export function offsetInZone(
  date: string,
  time: string,
  timeZone: string,
): string {
  const wall = Date.parse(`${date}T${time}Z`);
  // The offset depends on the instant, which depends on the offset: a second
  // pass settles it, so a date either side of a DST change gets its own.
  const first = zoneOffsetMinutes(wall, timeZone);
  const minutes = zoneOffsetMinutes(wall - first * 60000, timeZone);
  const abs = Math.abs(minutes);
  return `${minutes < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** The parts of a PhotoReading chosen, as an occurrence's metadata. */
export function photoMetadataFrom(
  reading: PhotoReading,
  choices: PhotoChoices,
): PhotoMetadata | undefined {
  const { date, time } = reading;
  let eventDate: string | undefined;
  if (choices.date && date) {
    eventDate = date;
    if (choices.time && time) {
      const offset = EXIF_OFFSET.test(choices.timeZone)
        ? choices.timeZone
        : offsetInZone(date, time, choices.timeZone);
      eventDate = `${date}T${time}${offset}`;
    }
  }
  const { decimalLatitude, decimalLongitude, coordinateUncertaintyInMeters } =
    reading;
  const metadata: PhotoMetadata = {
    ...(eventDate ? { eventDate } : {}),
    ...(choices.location && decimalLatitude && decimalLongitude
      ? {
          decimalLatitude,
          decimalLongitude,
          ...(coordinateUncertaintyInMeters !== undefined
            ? { coordinateUncertaintyInMeters }
            : {}),
        }
      : {}),
  };
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

/** A photo's date and position from its EXIF, or null when it has neither. */
export async function readPhotoMetadata(
  bytes: ArrayBuffer,
): Promise<PhotoReading | null> {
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
  const reading = { ...dateTimeFrom(tags), ...positionFrom(tags) };
  return Object.keys(reading).length > 0 ? reading : null;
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

/** Checks photo metadata from a request, as photoMetadataFrom would give it. */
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
