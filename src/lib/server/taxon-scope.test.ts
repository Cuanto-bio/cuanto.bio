import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/logger', () => ({
  default: {
    child: vi.fn().mockReturnValue({ error: vi.fn(), warn: vi.fn() }),
  },
}));

import { isWithinTarget, resolveInatAncestry } from './taxon-scope';

const INAT = (id: number) => `https://www.inaturalist.org/taxa/${id}`;
const GBIF = (id: number) => `https://www.gbif.org/species/${id}`;

// Real iNat ids: Life 48460, Animalia 1, Plantae 47126. The rest are made up.
const ANIMAL_MORUS = { id: 3800, name: 'Morus', rank: 'genus' };
const PLANT_MORUS = { id: 56091, name: 'Morus', rank: 'genus' };
const ANCESTRY: Record<number, number[]> = {
  3800: [48460, 1, 2, 3800],
  56091: [48460, 47126, 211194, 56091],
  9001: [48460, 1, 2, 3800, 9001],
};

type Handler = (url: URL) => unknown;

function stubFetch(handlers: { inat?: Handler; gbif?: Handler }) {
  const mockFetch = vi.fn(async (input: string | URL) => {
    const url = new URL(String(input));
    const handler =
      url.hostname === 'api.gbif.org' ? handlers.gbif : handlers.inat;
    if (!handler) return new Response('{}', { status: 500 });
    const body = handler(url);
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body));
  });
  vi.stubGlobal('fetch', mockFetch);
  return mockFetch;
}

// Answers id searches from ANCESTRY and name searches from the given taxa.
function inatHandler(
  nameResults: { id: number; name: string; rank: string }[],
) {
  return (url: URL) => {
    const ids = url.searchParams.get('id');
    if (ids) {
      return {
        results: ids
          .split(',')
          .map(Number)
          .filter((id) => ANCESTRY[id])
          .map((id) => ({ id, ancestor_ids: ANCESTRY[id] })),
      };
    }
    return {
      results: nameResults.map((t) => ({ ...t, ancestor_ids: ANCESTRY[t.id] })),
    };
  };
}

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('resolveInatAncestry', () => {
  test('returns the ancestor_ids of an iNat taxon', async () => {
    stubFetch({ inat: inatHandler([]) });
    expect(await resolveInatAncestry({ taxonID: INAT(9001) })).toEqual(
      ANCESTRY[9001],
    );
  });

  test('returns null when iNat fails', async () => {
    stubFetch({});
    expect(await resolveInatAncestry({ taxonID: INAT(9001) })).toBeNull();
  });

  test('resolves a GBIF taxon by name, rank and kingdom', async () => {
    const mockFetch = stubFetch({
      inat: inatHandler([PLANT_MORUS, ANIMAL_MORUS]),
    });
    const ancestry = await resolveInatAncestry({
      taxonID: GBIF(2480528),
      scientificName: 'Morus',
      taxonRank: 'genus',
      kingdom: 'Animalia',
    });
    expect(ancestry).toEqual(ANCESTRY[3800]);
    const search = new URL(String(mockFetch.mock.calls[0][0]));
    expect(search.searchParams.get('q')).toBe('Morus');
    expect(search.searchParams.get('rank')).toBe('genus');
    expect(search.searchParams.get('is_active')).toBe('true');
  });

  test('reads the kingdom from GBIF when the identification has none', async () => {
    const mockFetch = stubFetch({
      inat: inatHandler([PLANT_MORUS, ANIMAL_MORUS]),
      gbif: () => ({ key: 2480528, kingdom: 'Plantae' }),
    });
    const ancestry = await resolveInatAncestry({
      taxonID: GBIF(2480528),
      scientificName: 'Morus',
      taxonRank: 'genus',
    });
    expect(ancestry).toEqual(ANCESTRY[56091]);
    expect(
      mockFetch.mock.calls.some(
        ([u]) => String(u) === 'https://api.gbif.org/v1/species/2480528',
      ),
    ).toBe(true);
  });

  test('ignores name matches that differ in spelling or rank', async () => {
    stubFetch({
      inat: inatHandler([
        { id: 9001, name: 'Morus bassanus', rank: 'species' },
        { id: 56091, name: 'Morus', rank: 'subgenus' },
        ANIMAL_MORUS,
      ]),
    });
    expect(
      await resolveInatAncestry({
        taxonID: GBIF(1),
        scientificName: 'morus',
        taxonRank: 'Genus',
        kingdom: 'Animalia',
      }),
    ).toEqual(ANCESTRY[3800]);
  });

  test('returns null for a GBIF taxon matching more than one iNat taxon', async () => {
    stubFetch({ inat: inatHandler([PLANT_MORUS, ANIMAL_MORUS]) });
    // No kingdom anywhere: GBIF fails, so both homonyms stay in play.
    expect(
      await resolveInatAncestry({
        taxonID: GBIF(1),
        scientificName: 'Morus',
        taxonRank: 'genus',
      }),
    ).toBeNull();
  });

  test('returns null for a GBIF taxon without a name to search for', async () => {
    const mockFetch = stubFetch({ inat: inatHandler([ANIMAL_MORUS]) });
    expect(await resolveInatAncestry({ taxonID: GBIF(1) })).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('returns null for a taxonID from any other source', async () => {
    const mockFetch = stubFetch({ inat: inatHandler([]) });
    expect(
      await resolveInatAncestry({ taxonID: 'urn:lsid:example:1' }),
    ).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('with INAT_MOCK, an iNat taxon is its own only ancestor', async () => {
    vi.stubEnv('INAT_MOCK', 'true');
    const mockFetch = stubFetch({});
    expect(await resolveInatAncestry({ taxonID: INAT(9001) })).toEqual([9001]);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('isWithinTarget', () => {
  test('is true without a lookup when the taxa are the same', async () => {
    const mockFetch = stubFetch({});
    expect(await isWithinTarget({ taxonID: INAT(3800) }, INAT(3800))).toBe(
      true,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('is true for a descendant of the target', async () => {
    stubFetch({ inat: inatHandler([]) });
    expect(await isWithinTarget({ taxonID: INAT(9001) }, INAT(3800))).toBe(
      true,
    );
  });

  test('is false for a taxon outside the target', async () => {
    stubFetch({ inat: inatHandler([]) });
    expect(await isWithinTarget({ taxonID: INAT(9001) }, INAT(56091))).toBe(
      false,
    );
  });

  test('is false when the taxon cannot be resolved', async () => {
    stubFetch({});
    expect(await isWithinTarget({ taxonID: INAT(9001) }, INAT(3800))).toBe(
      false,
    );
  });

  test('is false for a target that is not an iNat taxon', async () => {
    stubFetch({ inat: inatHandler([]) });
    expect(await isWithinTarget({ taxonID: INAT(9001) }, GBIF(3800))).toBe(
      false,
    );
  });
});
