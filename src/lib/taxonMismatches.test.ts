import { describe, expect, test } from 'vitest';
import { candidateLabel } from './taxonMismatches';

const MOUSE = [
  {
    $type: 'bio.cuanto.protocolTarget#taxonScope',
    scientificName: 'Mus musculus',
    taxonRank: 'species',
    vernacularName: 'House Mouse',
  },
];

describe('candidateLabel', () => {
  test("names only the target when the identification is the target's taxon", () => {
    expect(candidateLabel('Mus musculus', MOUSE)).toBe(
      'Count toward House Mouse (Mus musculus)',
    );
  });

  test('names the identification when it is another taxon in the target', () => {
    expect(candidateLabel('Mus musculus domesticus', MOUSE)).toBe(
      'Count as Mus musculus domesticus toward House Mouse (Mus musculus)',
    );
  });

  test('falls back for a target that is not loaded', () => {
    expect(candidateLabel('Mus musculus', undefined)).toBe(
      'Count as Mus musculus toward another target',
    );
  });
});
