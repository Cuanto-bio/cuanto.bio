import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/db', () => {
  const tag = Object.assign(
    vi.fn(() => Promise.resolve([])),
    {
      json: (v: unknown) => v,
      array: (v: unknown) => v,
    },
  );
  return { default: tag };
});

import sql from '$lib/server/db';
import {
  densifyWeekly,
  densifyWeeklyTotals,
  getProtocolStats,
  INCIDENTAL_PAGE_SIZE,
  SPARKBAR_WEEKS,
  startOfWeekUtc,
  weekStartKeys,
} from './stats';

// biome-ignore lint/suspicious/noExplicitAny: sql mock needs any cast
const sqlMock = vi.mocked(sql as any);
let resultQueue: unknown[] = [];

const PROTOCOL_URI = 'at://did:test:abc/bio.cuanto.surveyProtocol/proto1';

const scalarRow = {
  survey_count: 2,
  distinct_target_count: 3,
  total_individuals: 10,
};

const taxonRow = {
  taxon_id: 'https://www.inaturalist.org/taxa/12345',
  scientific_name: 'Quercus agrifolia',
  taxon_rank: 'species',
  total_count: 4,
  survey_count: 2,
};

const targetRow = {
  protocol_target_uri: 'at://did:test:abc/bio.cuanto.protocolTarget/tgt1',
  label: 'Quercus agrifolia',
  scope_type: 'taxon',
  taxon_rank: 'species',
  scope_count: 1,
  total_count: 4,
  survey_count: 2,
};

const incidentalRow = {
  taxon_id: 'https://www.inaturalist.org/taxa/99999',
  scientific_name: 'Myotis lucifugus',
  taxon_rank: 'species',
  total_count: 50,
  survey_count: 1,
  total_taxon_count: 1,
};

// The implementation creates sql fragments (for conditional clauses and the
// shared CTE/expression) before running the main queries. Without optional
// params: 7 fragment calls + 7 main = 14. With bbox: 8 fragment calls + 7 main
// = 15. With includeTaxa false: 7 fragment calls + 3 main = 10.
const FRAGMENT_CALLS_BASE = 7; // startFilter, endFilter, bboxSurveyFilter (empty),
// didFilter (empty), protocolFilter, binned, sum
const FRAGMENT_CALLS_BBOX = 8; // the above plus bboxEnvelope

function setupMockWithData(
  opts: {
    extraFragments?: number;
    includeTaxa?: boolean;
    scalar?: typeof scalarRow;
    taxon?: typeof taxonRow;
    target?: typeof targetRow;
    incidentalRows?: unknown[];
    incidentalWeeklyRows?: unknown[];
  } = {},
) {
  const {
    extraFragments = 0,
    includeTaxa = true,
    scalar = scalarRow,
    taxon = taxonRow,
    target = targetRow,
    incidentalRows = [],
    incidentalWeeklyRows = [],
  } = opts;
  const totalFragments = FRAGMENT_CALLS_BASE + extraFragments;
  for (let i = 0; i < totalFragments; i++) {
    resultQueue.push([]);
  }
  resultQueue.push([scalar]);
  if (includeTaxa) {
    resultQueue.push([taxon], [target], [], [], incidentalRows);
    // Pushed last because the weekly query runs after the main Promise.all
    // and only when the returned incidental page has taxa.
    resultQueue.push(incidentalWeeklyRows);
  } else {
    resultQueue.push([target], []);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  resultQueue = [];
  sqlMock.mockImplementation(() => Promise.resolve(resultQueue.shift() ?? []));
});

describe('getProtocolStats', () => {
  // The HTTP layer (/api/stats/+server.ts) already validates this, but that
  // guard living only there meant any future direct caller -- a script, a
  // new route -- would silently get an unscoped, database-wide aggregate
  // instead of an error. Enforce it here too.
  test('throws when neither protocolUris nor surveyedBy is provided', async () => {
    await expect(getProtocolStats({ protocolUris: [] })).rejects.toThrow(
      /protocol|surveyedBy/i,
    );
  });

  test('returns correctly shaped result with data', async () => {
    setupMockWithData();
    const result = await getProtocolStats({ protocolUris: [PROTOCOL_URI] });
    expect(result.surveyCount).toBe(2);
    expect(result.distinctTargetCount).toBe(3);
    expect(result.totalIndividuals).toBe(10);
    expect(result.taxa).toHaveLength(1);
    expect(result.taxa[0]).toEqual({
      taxonId: 'https://www.inaturalist.org/taxa/12345',
      scientificName: 'Quercus agrifolia',
      taxonRank: 'species',
      totalCount: 4,
      surveyCount: 2,
    });
    expect(result.targets).toHaveLength(1);
    expect(result.targets[0]).toEqual({
      protocolTargetUri: 'at://did:test:abc/bio.cuanto.protocolTarget/tgt1',
      label: 'Quercus agrifolia',
      scopeType: 'taxon',
      // Carried through so the UI can tell a target that names one taxon from
      // one that ANDs several scopes together, and render the former as a
      // taxon rather than as a bare string.
      taxonRank: 'species',
      scopeCount: 1,
      totalCount: 4,
      surveyCount: 2,
    });
    expect(result.incidentals).toEqual([]);
    expect(result.incidentalTaxonCount).toBe(0);
    expect(result.incidentalWeekly).toEqual({});
  });

  test('returns incidentals with correct shape and count', async () => {
    setupMockWithData({
      incidentalRows: [incidentalRow],
    });
    const result = await getProtocolStats({ protocolUris: [PROTOCOL_URI] });
    expect(result.incidentals).toHaveLength(1);
    expect(result.incidentals[0]).toEqual({
      taxonId: 'https://www.inaturalist.org/taxa/99999',
      scientificName: 'Myotis lucifugus',
      taxonRank: 'species',
      totalCount: 50,
      surveyCount: 1,
    });
    expect(result.incidentalTaxonCount).toBe(1);
  });

  test('returns zeroed result when queries return no rows', async () => {
    // Default mock returns [] for all calls; optional chaining + nullish coalescing in
    // the implementation handles undefined scalar gracefully.
    const result = await getProtocolStats({ protocolUris: [PROTOCOL_URI] });
    expect(result.surveyCount).toBe(0);
    expect(result.distinctTargetCount).toBe(0);
    expect(result.totalIndividuals).toBe(0);
    expect(result.taxa).toEqual([]);
    expect(result.targets).toEqual([]);
    expect(result.incidentals).toEqual([]);
    expect(result.incidentalTaxonCount).toBe(0);
    expect(result.incidentalWeekly).toEqual({});
  });

  test('accepts optional start and end dates without error', async () => {
    setupMockWithData();
    const result = await getProtocolStats({
      protocolUris: [PROTOCOL_URI],
      start: new Date('2026-06-01T00:00:00Z'),
      end: new Date('2026-06-01T23:59:59Z'),
    });
    expect(result.surveyCount).toBe(2);
    expect(result.taxa).toHaveLength(1);
    expect(result.targets).toHaveLength(1);
  });

  test('accepts optional bbox without error', async () => {
    setupMockWithData({
      extraFragments: FRAGMENT_CALLS_BBOX - FRAGMENT_CALLS_BASE,
    });
    const result = await getProtocolStats({
      protocolUris: [PROTOCOL_URI],
      bbox: { north: 38, south: 37, east: -122, west: -123 },
    });
    expect(result.surveyCount).toBe(2);
    expect(result.taxa).toHaveLength(1);
    expect(result.targets).toHaveLength(1);
  });

  test('accepts all optional filters together', async () => {
    setupMockWithData({
      extraFragments: FRAGMENT_CALLS_BBOX - FRAGMENT_CALLS_BASE,
    });
    const result = await getProtocolStats({
      protocolUris: [PROTOCOL_URI],
      start: new Date('2026-06-01T00:00:00Z'),
      end: new Date('2026-06-01T23:59:59Z'),
      bbox: { north: 38, south: 37, east: -122, west: -123 },
    });
    expect(result.surveyCount).toBe(2);
    expect(result.taxa).toHaveLength(1);
    expect(result.targets).toHaveLength(1);
  });

  test('returns shaped result with bbox filter', async () => {
    setupMockWithData({
      extraFragments: FRAGMENT_CALLS_BBOX - FRAGMENT_CALLS_BASE,
    });
    const result = await getProtocolStats({
      protocolUris: [PROTOCOL_URI],
      bbox: { north: 38, south: 37, east: -122, west: -123 },
    });
    expect(result.surveyCount).toBe(2);
    expect(result.taxa).toHaveLength(1);
    expect(result.targets).toHaveLength(1);
  });

  test('accepts optional surveyedBy without error', async () => {
    setupMockWithData();
    const result = await getProtocolStats({
      protocolUris: [PROTOCOL_URI],
      surveyedBy: 'did:test:surveyor',
    });
    expect(result.surveyCount).toBe(2);
    expect(result.taxa).toHaveLength(1);
    expect(result.targets).toHaveLength(1);
  });

  test('threads the surveyedBy did into a surveys.did filter fragment', async () => {
    setupMockWithData();
    await getProtocolStats({
      protocolUris: [PROTOCOL_URI],
      surveyedBy: 'did:test:surveyor',
    });
    // biome-ignore lint/suspicious/noExplicitAny: sql mock needs any cast
    const mock = vi.mocked(sql as any);
    const didFilterCall = mock.mock.calls.find(
      (call: unknown[]) =>
        Array.isArray(call[0]) &&
        (call[0] as string[]).join('').includes('s.did ='),
    );
    expect(didFilterCall).toBeDefined();
    expect(didFilterCall?.[1]).toBe('did:test:surveyor');
  });

  // Empty protocolUris + surveyedBy is how a profile page links to "all my
  // surveys" without enumerating every protocol the user has ever used.
  test('accepts an empty protocolUris array when surveyedBy is set', async () => {
    setupMockWithData();
    const result = await getProtocolStats({
      protocolUris: [],
      surveyedBy: 'did:test:surveyor',
    });
    expect(result.surveyCount).toBe(2);
    expect(result.taxa).toHaveLength(1);
    expect(result.targets).toHaveLength(1);
  });

  test('omits the protocol filter fragments when protocolUris is empty', async () => {
    setupMockWithData();
    await getProtocolStats({
      protocolUris: [],
      surveyedBy: 'did:test:surveyor',
    });
    // biome-ignore lint/suspicious/noExplicitAny: sql mock needs any cast
    const mock = vi.mocked(sql as any);
    const protocolFilterCall = mock.mock.calls.find(
      (call: unknown[]) =>
        Array.isArray(call[0]) &&
        (call[0] as string[]).join('').includes('protocol_uri = ANY'),
    );
    expect(protocolFilterCall).toBeUndefined();
  });

  describe('incidentals', () => {
    test('filters occurrences with no surveyTargetID', async () => {
      setupMockWithData();
      await getProtocolStats({ protocolUris: [PROTOCOL_URI] });
      // biome-ignore lint/suspicious/noExplicitAny: sql mock needs any cast
      const mock = vi.mocked(sql as any);
      const incidentalCall = mock.mock.calls.find(
        (call: unknown[]) =>
          Array.isArray(call[0]) &&
          (call[0] as string[]).join('').includes('surveyTargetID') &&
          (call[0] as string[]).join('').includes('IS NULL'),
      );
      expect(incidentalCall).toBeDefined();
    });

    test('uses accepted identification taxon when provided', async () => {
      setupMockWithData({
        incidentalRows: [
          {
            ...incidentalRow,
            taxon_id: 'https://www.inaturalist.org/taxa/88888',
            scientific_name: 'Accepted Name',
          },
        ],
      });
      const result = await getProtocolStats({ protocolUris: [PROTOCOL_URI] });
      expect(result.incidentals[0].taxonId).toBe(
        'https://www.inaturalist.org/taxa/88888',
      );
      expect(result.incidentals[0].scientificName).toBe('Accepted Name');
    });

    test('orders incidentals by total count and stable taxon id tiebreaker', async () => {
      setupMockWithData();
      await getProtocolStats({ protocolUris: [PROTOCOL_URI] });
      // biome-ignore lint/suspicious/noExplicitAny: sql mock needs any cast
      const mock = vi.mocked(sql as any);
      const incidentalCall = mock.mock.calls.find(
        (call: unknown[]) =>
          Array.isArray(call[0]) &&
          (call[0] as string[])
            .join('')
            .includes('ORDER BY total_count DESC, taxon_id'),
      );
      expect(incidentalCall).toBeDefined();
    });

    test('passes incidentalOffset to the query', async () => {
      setupMockWithData();
      await getProtocolStats({
        protocolUris: [PROTOCOL_URI],
        incidentalOffset: 1000,
      });
      // biome-ignore lint/suspicious/noExplicitAny: sql mock needs any cast
      const mock = vi.mocked(sql as any);
      const offsetCall = mock.mock.calls.find(
        (call: unknown[]) =>
          Array.isArray(call[0]) &&
          (call[0] as string[]).join('').includes('OFFSET') &&
          (call as unknown[]).slice(1).some((v) => v === 1000),
      );
      expect(offsetCall).toBeDefined();
    });

    test('reports total distinct incidental taxa count from the window function', async () => {
      setupMockWithData({
        incidentalRows: [
          {
            ...incidentalRow,
            total_taxon_count: 42,
          },
        ],
      });
      const result = await getProtocolStats({ protocolUris: [PROTOCOL_URI] });
      expect(result.incidentalTaxonCount).toBe(42);
    });

    test('returns empty incidentals when includeTaxa is false', async () => {
      setupMockWithData({ includeTaxa: false });
      const result = await getProtocolStats({
        protocolUris: [PROTOCOL_URI],
        includeTaxa: false,
      });
      expect(result.incidentals).toEqual([]);
      expect(result.incidentalTaxonCount).toBe(0);
      expect(result.incidentalWeekly).toEqual({});
      expect(result.taxa).toEqual([]);
      expect(result.taxonWeekly).toEqual({});
      expect(result.targets).toHaveLength(1);
    });

    test('skips incidental queries when includeTaxa is false', async () => {
      setupMockWithData({ includeTaxa: false });
      await getProtocolStats({
        protocolUris: [PROTOCOL_URI],
        includeTaxa: false,
      });
      // biome-ignore lint/suspicious/noExplicitAny: sql mock needs any cast
      const mock = vi.mocked(sql as any);
      const incidentalCall = mock.mock.calls.find(
        (call: unknown[]) =>
          Array.isArray(call[0]) &&
          (call[0] as string[])
            .join('')
            .includes("IS NULL OR o.record->>'surveyTargetID' = ''"),
      );
      expect(incidentalCall).toBeUndefined();
    });
  });

  test('exports INCIDENTAL_PAGE_SIZE constant', () => {
    expect(INCIDENTAL_PAGE_SIZE).toBe(1000);
  });
});

// ── weekly series helpers ─────────────────────────────────────────────────────

describe('startOfWeekUtc', () => {
  test('returns the same day for a Monday', () => {
    expect(startOfWeekUtc(new Date('2026-07-20T13:45:00Z')).toISOString()).toBe(
      '2026-07-20T00:00:00.000Z',
    );
  });

  test('walks back to Monday for a Sunday', () => {
    expect(startOfWeekUtc(new Date('2026-07-26T23:59:59Z')).toISOString()).toBe(
      '2026-07-20T00:00:00.000Z',
    );
  });

  test('crosses a month boundary', () => {
    expect(startOfWeekUtc(new Date('2026-08-02T06:00:00Z')).toISOString()).toBe(
      '2026-07-27T00:00:00.000Z',
    );
  });
});

describe('weekStartKeys', () => {
  test('returns SPARKBAR_WEEKS consecutive Mondays ending with the anchor week', () => {
    const keys = weekStartKeys(new Date('2026-07-22T00:00:00Z'));
    expect(keys).toHaveLength(SPARKBAR_WEEKS);
    expect(keys.at(-1)).toBe('2026-07-20');
    expect(keys[0]).toBe('2026-05-18');
  });

  test('is strictly increasing with no gaps', () => {
    const keys = weekStartKeys(new Date('2026-07-22T00:00:00Z'));
    for (let i = 1; i < keys.length; i++) {
      const prev = new Date(`${keys[i - 1]}T00:00:00Z`).getTime();
      const cur = new Date(`${keys[i]}T00:00:00Z`).getTime();
      expect(cur - prev).toBe(7 * 24 * 60 * 60 * 1000);
    }
  });
});

describe('densifyWeekly', () => {
  const weeks = ['2026-07-06', '2026-07-13', '2026-07-20'];

  test('divides total by survey count to get the mean', () => {
    const out = densifyWeekly(
      [
        {
          series_key: 'tgt1',
          week_start: '2026-07-13',
          survey_count: 4,
          total_count: 10,
        },
      ],
      weeks,
    );
    expect(out.tgt1[1]).toEqual({
      weekStart: '2026-07-13',
      mean: 2.5,
      surveyCount: 4,
      totalCount: 10,
    });
  });

  test('reports a surveyed week with no detections as a real zero, not a gap', () => {
    const out = densifyWeekly(
      [
        {
          series_key: 'tgt1',
          week_start: '2026-07-13',
          survey_count: 3,
          total_count: 0,
        },
      ],
      weeks,
    );
    expect(out.tgt1[1].mean).toBe(0);
    expect(out.tgt1[1].surveyCount).toBe(3);
  });

  test('reports an unsurveyed week as null, not zero', () => {
    const out = densifyWeekly(
      [
        {
          series_key: 'tgt1',
          week_start: '2026-07-13',
          survey_count: 3,
          total_count: 6,
        },
      ],
      weeks,
    );
    expect(out.tgt1[0].mean).toBeNull();
    expect(out.tgt1[2].mean).toBeNull();
  });

  test('pads every series to the full week list in order', () => {
    const out = densifyWeekly(
      [
        {
          series_key: 'a',
          week_start: '2026-07-06',
          survey_count: 1,
          total_count: 1,
        },
        {
          series_key: 'b',
          week_start: '2026-07-20',
          survey_count: 1,
          total_count: 2,
        },
      ],
      weeks,
    );
    expect(out.a).toHaveLength(3);
    expect(out.b).toHaveLength(3);
    expect(out.a.map((p) => p.weekStart)).toEqual(weeks);
  });

  test('coerces numeric strings from postgres', () => {
    const out = densifyWeekly(
      [
        {
          series_key: 'tgt1',
          week_start: '2026-07-06',
          survey_count: 2,
          total_count: '7',
        },
      ],
      weeks,
    );
    expect(out.tgt1[0].mean).toBe(3.5);
    expect(out.tgt1[0].totalCount).toBe(7);
  });

  test('treats a zero denominator as unknown rather than dividing by zero', () => {
    const out = densifyWeekly(
      [
        {
          series_key: 'tgt1',
          week_start: '2026-07-06',
          survey_count: 0,
          total_count: 0,
        },
      ],
      weeks,
    );
    expect(out.tgt1[0].mean).toBeNull();
  });

  test('returns an empty object for no rows', () => {
    expect(densifyWeekly([], weeks)).toEqual({});
  });
});

describe('densifyWeeklyTotals', () => {
  const weeks = ['2026-07-06', '2026-07-13', '2026-07-20'];

  test('returns total count and survey count without computing a mean', () => {
    const out = densifyWeeklyTotals(
      [
        {
          series_key: 'a',
          week_start: '2026-07-13',
          survey_count: 4,
          total_count: 10,
        },
      ],
      weeks,
    );
    expect(out.a[1]).toEqual({
      weekStart: '2026-07-13',
      totalCount: 10,
      surveyCount: 4,
    });
  });

  test('pads gaps with zero total and zero survey count', () => {
    const out = densifyWeeklyTotals(
      [
        {
          series_key: 'a',
          week_start: '2026-07-13',
          survey_count: 4,
          total_count: 10,
        },
      ],
      weeks,
    );
    expect(out.a[0]).toEqual({
      weekStart: '2026-07-06',
      totalCount: 0,
      surveyCount: 0,
    });
    expect(out.a[2]).toEqual({
      weekStart: '2026-07-20',
      totalCount: 0,
      surveyCount: 0,
    });
  });

  test('coerces numeric strings from postgres', () => {
    const out = densifyWeeklyTotals(
      [
        {
          series_key: 'a',
          week_start: '2026-07-06',
          survey_count: 2,
          total_count: '7',
        },
      ],
      weeks,
    );
    expect(out.a[0].totalCount).toBe(7);
    expect(out.a[0].surveyCount).toBe(2);
  });

  test('returns an empty object for no rows', () => {
    expect(densifyWeeklyTotals([], weeks)).toEqual({});
  });
});
