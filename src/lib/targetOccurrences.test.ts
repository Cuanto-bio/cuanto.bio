import { describe, expect, test } from 'vitest';
import {
  canDocument,
  clampDocumentCount,
  countFound,
  documentIndividuals,
  occurrencePhotos,
  parseQuantity,
  removeDocumented,
  splitTargetOccurrences,
  targetTotal,
} from './targetOccurrences';

const photo = { localId: 'p1', mimeType: 'image/jpeg' };

describe('parseQuantity', () => {
  test('keeps a fraction, which another client can record', () => {
    expect(parseQuantity('12.5')).toBe(12.5);
  });

  test('is zero for anything that is not a number', () => {
    expect(parseQuantity(undefined)).toBe(0);
    expect(parseQuantity('')).toBe(0);
    expect(parseQuantity('abundant')).toBe(0);
  });
});

describe('occurrencePhotos', () => {
  const ref = { uri: 'at://did/media/a', cid: 'cid-a' };

  test('carries what a hydrated photo has', () => {
    const hydrated = {
      atUri: ref.uri,
      cid: ref.cid,
      url: '/api/blobs/image?cid=x',
      mimeType: 'image/png',
      alt: 'A bee',
    };
    expect(occurrencePhotos([ref], [hydrated])).toEqual([
      {
        localId: ref.uri,
        mimeType: 'image/png',
        alt: 'A bee',
        aspectRatio: undefined,
        ref,
        url: '/api/blobs/image?cid=x',
      },
    ]);
  });

  test('keeps a ref with no hydrated record, so saving cannot drop it', () => {
    const [unindexed] = occurrencePhotos([ref], []);
    expect(unindexed.ref).toEqual(ref);
    expect(unindexed.url).toBeUndefined();
  });

  test('is empty for an occurrence with no refs', () => {
    expect(occurrencePhotos(undefined, undefined)).toEqual([]);
  });

  // Photos are keyed by localId in the form, and a keyed each block throws on
  // a duplicate key.
  test('lists a record the occurrence names twice once', () => {
    expect(occurrencePhotos([ref, ref], [])).toHaveLength(1);
  });
});

describe('targetTotal', () => {
  test('sums the remainder and the documented occurrences', () => {
    expect(
      targetTotal({
        remainder: 9,
        documented: [{ localId: 'a', organismQuantity: '1', photos: [] }],
      }),
    ).toBe(10);
  });
});

describe('clampDocumentCount', () => {
  test('clamps to the remainder', () => {
    expect(clampDocumentCount(20, 9)).toBe(9);
  });

  test('never goes below one', () => {
    expect(clampDocumentCount(0, 9)).toBe(1);
    expect(clampDocumentCount(Number.NaN, 9)).toBe(1);
  });

  test('is not capped when there is nothing left to document', () => {
    expect(clampDocumentCount(3, 0)).toBe(3);
    expect(clampDocumentCount(0, 0)).toBe(1);
  });
});

describe('documentIndividuals', () => {
  test('K below the remainder splits off a new occurrence', () => {
    const next = documentIndividuals(
      { remainder: 10, documented: [] },
      1,
      photo,
      'occ1',
    );
    expect(next.remainder).toBe(9);
    expect(next.documented).toEqual([
      { localId: 'occ1', organismQuantity: '1', photos: [photo] },
    ]);
    expect(targetTotal(next)).toBe(10);
  });

  test("carries the photo's metadata onto the occurrence it documents", () => {
    const photoMetadata = { eventDate: '2026-06-14' };
    const split = documentIndividuals(
      { remainder: 10, documented: [] },
      1,
      photo,
      'occ1',
      photoMetadata,
    );
    expect(split.documented[0].photoMetadata).toEqual(photoMetadata);
    const absorbed = documentIndividuals(
      { remainder: 1, remainderUri: 'at://occ', documented: [] },
      1,
      photo,
      'occ1',
      photoMetadata,
    );
    expect(absorbed.documented[0].photoMetadata).toEqual(photoMetadata);
  });

  test('K equal to the remainder absorbs it, carrying its atUri', () => {
    const next = documentIndividuals(
      { remainder: 3, remainderUri: 'at://occ', documented: [] },
      3,
      photo,
      'occ1',
    );
    expect(next.remainder).toBe(0);
    expect(next.remainderUri).toBeUndefined();
    expect(next.documented[0].atUri).toBe('at://occ');
    expect(next.documented[0].organismQuantity).toBe('3');
  });

  test('a split leaves the remainder occurrence where it is', () => {
    const next = documentIndividuals(
      { remainder: 3, remainderUri: 'at://occ', documented: [] },
      1,
      photo,
      'occ1',
    );
    expect(next.remainderUri).toBe('at://occ');
    expect(next.documented[0].atUri).toBeUndefined();
  });

  test('never raises the total: K is clamped to the remainder', () => {
    const next = documentIndividuals(
      { remainder: 2, documented: [] },
      5,
      photo,
      'occ1',
    );
    expect(next.remainder).toBe(0);
    expect(targetTotal(next)).toBe(2);
  });

  test('with no remainder, documents new individuals and raises the total', () => {
    const existing = {
      localId: 'occ0',
      organismQuantity: '1',
      photos: [photo],
    };
    const next = documentIndividuals(
      { remainder: 0, documented: [existing] },
      2,
      photo,
      'occ1',
    );
    expect(next.remainder).toBe(0);
    expect(next.documented).toEqual([
      existing,
      { localId: 'occ1', organismQuantity: '2', photos: [photo] },
    ]);
    expect(targetTotal(next)).toBe(3);
  });
});

describe('removeDocumented', () => {
  test('returns the individuals to the remainder, keeping the total', () => {
    const next = removeDocumented(
      {
        remainder: 9,
        remainderUri: 'at://rem',
        documented: [
          {
            localId: 'a',
            atUri: 'at://a',
            organismQuantity: '1',
            photos: [photo],
          },
        ],
      },
      'a',
    );
    expect(next.state.remainder).toBe(10);
    expect(next.state.documented).toEqual([]);
    expect(next.state.remainderUri).toBe('at://rem');
    expect(next.deletedUri).toBe('at://a');
  });

  test('an occurrence that absorbed the remainder becomes it again', () => {
    const next = removeDocumented(
      {
        remainder: 0,
        documented: [
          {
            localId: 'a',
            atUri: 'at://a',
            organismQuantity: '4',
            photos: [photo],
          },
        ],
      },
      'a',
    );
    expect(next.state.remainder).toBe(4);
    expect(next.state.remainderUri).toBe('at://a');
    expect(next.deletedUri).toBeUndefined();
  });
});

describe('splitTargetOccurrences', () => {
  test('the occurrence without media is the remainder', () => {
    const split = splitTargetOccurrences([
      { atUri: 'at://m', organismQuantity: '1', photos: [photo] },
      { atUri: 'at://r', organismQuantity: '9', photos: [] },
    ]);
    expect(split.remainder).toBe(9);
    expect(split.remainderUri).toBe('at://r');
    expect(split.documented.map((d) => d.atUri)).toEqual(['at://m']);
  });

  test('no media-less occurrence means a remainder of zero', () => {
    const split = splitTargetOccurrences([
      { atUri: 'at://m', organismQuantity: '3', photos: [photo] },
    ]);
    expect(split.remainder).toBe(0);
    expect(split.remainderUri).toBeUndefined();
  });

  test('keeps a fractional remainder, which an edit must not rewrite or drop', () => {
    expect(
      splitTargetOccurrences([
        { atUri: 'at://r', organismQuantity: '12.5', photos: [] },
      ]).remainder,
    ).toBe(12.5);
    expect(
      splitTargetOccurrences([
        { atUri: 'at://r', organismQuantity: '0.5', photos: [] },
      ]).remainder,
    ).toBe(0.5);
  });

  test('a second media-less occurrence stays listed instead of vanishing', () => {
    const split = splitTargetOccurrences([
      { atUri: 'at://a', organismQuantity: '2', photos: [] },
      { atUri: 'at://b', organismQuantity: '5', photos: [] },
    ]);
    expect(split.remainderUri).toBe('at://a');
    expect(split.documented.map((d) => d.atUri)).toEqual(['at://b']);
    expect(targetTotal(split)).toBe(7);
  });
});

describe('countFound', () => {
  test('counts a target once, however many occurrences it has', () => {
    expect(
      countFound([
        { protocolTargetUri: 'at://t1' },
        { protocolTargetUri: 'at://t1' },
        { protocolTargetUri: 'at://t2' },
      ]),
    ).toBe(2);
  });

  test('counts each incidental, which has no target', () => {
    expect(countFound([{}, {}, { protocolTargetUri: 'at://t1' }])).toBe(3);
  });
});

describe('canDocument', () => {
  test('allows individuals and an absent type', () => {
    expect(canDocument('individuals')).toBe(true);
    expect(canDocument(undefined)).toBe(true);
  });

  test('refuses percent-cover', () => {
    expect(canDocument('percent-cover')).toBe(false);
  });
});
