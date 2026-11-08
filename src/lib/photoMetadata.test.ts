import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { readPhotoMetadata, validatePhotoMetadata } from './photoMetadata';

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
  test('reads the date with its offset, the position, and its accuracy', async () => {
    expect(await readPhotoMetadata(fixture('exif-full.jpg'))).toEqual({
      eventDate: '2026-06-14T09:41:07-07:00',
      decimalLatitude: '37.8715000',
      decimalLongitude: '-122.2730000',
      // 4.2 m, rounded up so the circle still contains the position.
      coordinateUncertaintyInMeters: 5,
    });
  });

  test('gives only the date when the photo has no time zone offset', async () => {
    expect(await readPhotoMetadata(fixture('exif-no-offset.jpg'))).toEqual({
      eventDate: '2026-06-14',
    });
  });

  // Some devices write zeros for a position they never fixed.
  test('leaves out a position of 0,0', async () => {
    expect(await readPhotoMetadata(fixture('exif-null-island.jpg'))).toEqual({
      eventDate: '2026-06-14',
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

describe('validatePhotoMetadata', () => {
  const valid = {
    eventDate: '2026-06-14T09:41:07-07:00',
    decimalLatitude: '37.8715000',
    decimalLongitude: '-122.2730000',
    coordinateUncertaintyInMeters: 5,
  };

  test('accepts what readPhotoMetadata gives', () => {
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
