import { describe, expect, test } from 'vitest';
import {
  ALT_MAX_BYTES,
  ownMediaUris,
  sniffImageType,
  validateOccurrenceMedia,
} from './media';

const image = {
  $type: 'blob' as const,
  ref: { $link: 'bafkblob' },
  mimeType: 'image/jpeg',
  size: 3,
};

describe('validateOccurrenceMedia', () => {
  const withAlt = (alt: string) => [{ localId: 'a', image, alt }];

  test('accepts alt text at the limit', () => {
    expect(
      validateOccurrenceMedia(withAlt('a'.repeat(ALT_MAX_BYTES)), 'media'),
    ).toBeNull();
  });

  test('measures alt text in UTF-8 bytes, as the lexicon does', () => {
    const accented = 'é'.repeat(ALT_MAX_BYTES / 2 + 1);
    expect(accented.length).toBeLessThan(ALT_MAX_BYTES);
    expect(validateOccurrenceMedia(withAlt(accented), 'media')).toMatch(/alt/);
  });

  test('refuses an item that is not an object rather than throwing', () => {
    expect(validateOccurrenceMedia([null] as never, 'media')).toMatch(
      /media\[0\]/,
    );
    expect(validateOccurrenceMedia(['photo'] as never, 'media')).toMatch(
      /media\[0\]/,
    );
  });
});

describe('ownMediaUris', () => {
  test('keeps only records in the given repo', () => {
    const mine = 'at://did:plc:me/bio.lexicons.temp.v0-1.media/a';
    const theirs = 'at://did:plc:them/bio.lexicons.temp.v0-1.media/b';
    expect(
      ownMediaUris('did:plc:me', [{ uri: mine }, { uri: theirs }]),
    ).toEqual([mine]);
  });

  test('is empty for an occurrence with no media', () => {
    expect(ownMediaUris('did:plc:me', undefined)).toEqual([]);
  });

  // Occurrence records are indexed unvalidated, from any repo.
  test('ignores a media value that is not a list of refs', () => {
    expect(ownMediaUris('did:plc:me', 'junk' as never)).toEqual([]);
    expect(ownMediaUris('did:plc:me', [null] as never)).toEqual([]);
  });
});

describe('sniffImageType', () => {
  test('identifies each accepted type from its leading bytes', () => {
    expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      'image/jpeg',
    );
    expect(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(
      'image/png',
    );
    expect(sniffImageType(new TextEncoder().encode('RIFF\0\0\0\0WEBP'))).toBe(
      'image/webp',
    );
  });

  test('is null for anything else', () => {
    expect(sniffImageType(new TextEncoder().encode('<svg>'))).toBeNull();
  });
});
