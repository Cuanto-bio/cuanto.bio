import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  offsetInZone,
  photoMetadataFrom,
  readPhotoMetadata,
  validatePhotoMetadata,
} from './photoMetadata';

// Made with exiftool; see tests/assets.
function fixture(name: string): ArrayBuffer {
  const buf = readFileSync(resolve(__dirname, '../../tests/assets', name));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
).buffer;

describe('readPhotoMetadata', () => {
  test('reads the date, time, offset, position, and its accuracy', async () => {
    expect(await readPhotoMetadata(fixture('exif-full.jpg'))).toEqual({
      date: '2026-06-14',
      time: '09:41:07',
      offset: '-07:00',
      decimalLatitude: '37.8715000',
      decimalLongitude: '-122.2730000',
      // 4.2 m, rounded up so the circle still contains the position.
      coordinateUncertaintyInMeters: 5,
    });
  });

  test('gives no offset when the photo has none', async () => {
    expect(await readPhotoMetadata(fixture('exif-no-offset.jpg'))).toEqual({
      date: '2026-06-14',
      time: '09:41:07',
    });
  });

  // Some devices write zeros for a position they never fixed.
  test('leaves out a position of 0,0', async () => {
    expect(await readPhotoMetadata(fixture('exif-null-island.jpg'))).toEqual({
      date: '2026-06-14',
      time: '09:41:07',
    });
  });

  test('is null for a photo without EXIF', async () => {
    expect(await readPhotoMetadata(fixture('exif-none.jpg'))).toBeNull();
  });

  test('is null for a PNG without EXIF', async () => {
    expect(await readPhotoMetadata(PNG)).toBeNull();
  });

  test('is null for bytes that are not an image', async () => {
    expect(
      await readPhotoMetadata(new TextEncoder().encode('<svg/>').buffer),
    ).toBeNull();
  });

  // The server refuses either, and a queued survey it refuses never uploads.
  test('leaves out a date that is not one', async () => {
    expect(
      await readPhotoMetadata(fixture('exif-impossible-date.jpg')),
    ).toBeNull();
  });

  describe('with a camera clock set ahead', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    test('leaves out a date that has not happened yet', async () => {
      expect(await readPhotoMetadata(fixture('exif-full.jpg'))).toEqual({
        decimalLatitude: '37.8715000',
        decimalLongitude: '-122.2730000',
        coordinateUncertaintyInMeters: 5,
      });
      expect(await readPhotoMetadata(fixture('exif-no-offset.jpg'))).toBeNull();
    });
  });
});

describe('offsetInZone', () => {
  test.each([
    // Pacific daylight time had not yet ended (2026-11-01).
    ['2026-10-28', '18:15:54', 'America/Los_Angeles', '-07:00'],
    ['2026-11-06', '21:01:19', 'America/Los_Angeles', '-08:00'],
    // The morning the clocks went back, after they did.
    ['2026-11-01', '03:00:00', 'America/Los_Angeles', '-08:00'],
    ['2026-06-14', '09:41:07', 'Asia/Kolkata', '+05:30'],
    ['2026-06-14', '09:41:07', 'UTC', '+00:00'],
  ])('%s %s in %s is %s', (date, time, zone, offset) => {
    expect(offsetInZone(date, time, zone)).toBe(offset);
  });
});

describe('photoMetadataFrom', () => {
  const reading = {
    date: '2026-06-14',
    time: '09:41:07',
    offset: '-07:00',
    decimalLatitude: '37.8715000',
    decimalLongitude: '-122.2730000',
    coordinateUncertaintyInMeters: 5,
  };
  const all = { date: true, time: true, location: true, timeZone: '-07:00' };

  test('uses the offset chosen', () => {
    expect(photoMetadataFrom(reading, all)).toEqual({
      eventDate: '2026-06-14T09:41:07-07:00',
      decimalLatitude: '37.8715000',
      decimalLongitude: '-122.2730000',
      coordinateUncertaintyInMeters: 5,
    });
  });

  test('uses the offset of the time zone chosen on that date', () => {
    expect(
      photoMetadataFrom(reading, { ...all, timeZone: 'Asia/Tokyo' })?.eventDate,
    ).toBe('2026-06-14T09:41:07+09:00');
  });

  test('gives only the date without the time', () => {
    expect(photoMetadataFrom(reading, { ...all, time: false })?.eventDate).toBe(
      '2026-06-14',
    );
  });

  test('gives no time without the date', () => {
    expect(photoMetadataFrom(reading, { ...all, date: false })).toEqual({
      decimalLatitude: '37.8715000',
      decimalLongitude: '-122.2730000',
      coordinateUncertaintyInMeters: 5,
    });
  });

  test('leaves out the location', () => {
    expect(photoMetadataFrom(reading, { ...all, location: false })).toEqual({
      eventDate: '2026-06-14T09:41:07-07:00',
    });
  });

  test('is undefined when nothing is used', () => {
    expect(
      photoMetadataFrom(reading, {
        ...all,
        date: false,
        location: false,
      }),
    ).toBeUndefined();
  });

  test('ignores a choice the photo has nothing for', () => {
    expect(photoMetadataFrom({ date: '2026-06-14' }, all)).toEqual({
      eventDate: '2026-06-14',
    });
  });
});

describe('validatePhotoMetadata', () => {
  const valid = {
    eventDate: '2026-06-14T09:41:07-07:00',
    decimalLatitude: '37.8715000',
    decimalLongitude: '-122.2730000',
    coordinateUncertaintyInMeters: 5,
  };

  test('accepts what photoMetadataFrom gives', () => {
    expect(validatePhotoMetadata(valid, 'm')).toBeNull();
    expect(validatePhotoMetadata({ eventDate: '2026-06-14' }, 'm')).toBeNull();
    const { eventDate: _e, ...coordsOnly } = valid;
    expect(validatePhotoMetadata(coordsOnly, 'm')).toBeNull();
  });

  test.each([
    ['not an object', 'nope'],
    ['a malformed date', { eventDate: 'June 14' }],
    ['a datetime with no offset', { eventDate: '2026-06-14T09:41:07' }],
    ['a day the month does not have', { eventDate: '2026-02-30' }],
    [
      'a datetime on a day the month does not have',
      { eventDate: '2026-02-30T09:41:07-07:00' },
    ],
    ['a latitude out of range', { ...valid, decimalLatitude: '91' }],
    ['a longitude out of range', { ...valid, decimalLongitude: '-181' }],
    ['a non-numeric latitude', { ...valid, decimalLatitude: 'north' }],
    ['a latitude without a longitude', { decimalLatitude: '37' }],
    [
      'an uncertainty without coordinates',
      { coordinateUncertaintyInMeters: 5 },
    ],
    ['a negative uncertainty', { ...valid, coordinateUncertaintyInMeters: -1 }],
    [
      'a fractional uncertainty',
      { ...valid, coordinateUncertaintyInMeters: 1.5 },
    ],
  ])('rejects %s', (_label, input) => {
    expect(validatePhotoMetadata(input, 'm')).toMatch(/^m/);
  });
});
