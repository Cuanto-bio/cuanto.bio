import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { photoMetadataError } from './survey-validation';

// 8pm on the 7th in UTC is already 10am on the 8th in UTC+14.
const NOW = new Date('2026-11-07T20:00:00Z');

describe('photoMetadataError', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('accepts well-formed metadata', () => {
    expect(
      photoMetadataError(
        {
          eventDate: '2026-11-07',
          decimalLatitude: '1',
          decimalLongitude: '2',
        },
        'm',
      ),
    ).toBeNull();
  });

  test('refuses malformed metadata', () => {
    expect(photoMetadataError({ decimalLatitude: '95' }, 'm')).toMatch(/^m/);
  });

  test('accepts a bare date that has begun somewhere', () => {
    expect(photoMetadataError({ eventDate: '2026-11-08' }, 'm')).toBeNull();
  });

  test('refuses a bare date that has begun nowhere', () => {
    expect(photoMetadataError({ eventDate: '2026-11-09' }, 'm')).toBe(
      'm.eventDate must not be in the future',
    );
  });

  test('judges a datetime by the instant it names', () => {
    expect(
      photoMetadataError({ eventDate: '2026-11-08T09:00:00+13:00' }, 'm'),
    ).toBeNull();
    expect(photoMetadataError({ eventDate: '2026-11-08T12:00:00Z' }, 'm')).toBe(
      'm.eventDate must not be in the future',
    );
  });
});
