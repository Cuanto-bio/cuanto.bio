import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/db/stats', () => ({
  getProtocolStats: vi.fn(),
}));

import { isHttpError } from '@sveltejs/kit';
import { getProtocolStats } from '$lib/server/db/stats';
import { GET } from './+server';

const PROTOCOL_URI = 'at://did:test:abc/bio.cuanto.surveyProtocol/proto1';

const fakeStats = {
  surveyCount: 3,
  distinctTargetCount: 2,
  totalIndividuals: 12,
  taxa: [
    {
      taxonId: 'https://www.inaturalist.org/taxa/12345',
      scientificName: 'Quercus agrifolia',
      taxonRank: 'species',
      totalCount: 12,
      surveyCount: 3,
    },
  ],
  targets: [],
  targetWeekly: {},
  taxonWeekly: {},
  incidentals: [],
  incidentalTaxonCount: 0,
  incidentalWeekly: {},
};

async function callGet(search: string): Promise<Response> {
  const url = new URL(`http://localhost/api/stats${search}`);
  try {
    return await GET({ url } as Parameters<typeof GET>[0]);
  } catch (e) {
    if (isHttpError(e)) {
      return new Response(JSON.stringify({ error: e.body.message }), {
        status: e.status,
      });
    }
    throw e;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getProtocolStats).mockResolvedValue(fakeStats);
});

describe('GET /api/stats — validation', () => {
  test('returns 422 when protocols param is missing', async () => {
    const resp = await callGet('');
    expect(resp.status).toBe(422);
  });

  test('returns 422 when protocols param is empty string', async () => {
    const resp = await callGet('?protocols=');
    expect(resp.status).toBe(422);
  });

  test('returns 422 when start is not a valid date', async () => {
    const resp = await callGet(`?protocols=${PROTOCOL_URI}&start=not-a-date`);
    expect(resp.status).toBe(422);
  });

  test('returns 422 when end is not a valid date', async () => {
    const resp = await callGet(`?protocols=${PROTOCOL_URI}&end=not-a-date`);
    expect(resp.status).toBe(422);
  });

  test('returns 422 when start is after end', async () => {
    const resp = await callGet(
      `?protocols=${PROTOCOL_URI}&start=2026-06-02T00:00:00Z&end=2026-06-01T00:00:00Z`,
    );
    expect(resp.status).toBe(422);
  });

  test('returns 422 when only some bbox params are provided', async () => {
    const resp = await callGet(
      `?protocols=${PROTOCOL_URI}&bboxNorth=38&bboxSouth=37`,
    );
    expect(resp.status).toBe(422);
  });

  test('returns 422 when bbox latitude is out of range', async () => {
    const resp = await callGet(
      `?protocols=${PROTOCOL_URI}&bboxNorth=91&bboxSouth=37&bboxEast=-122&bboxWest=-123`,
    );
    expect(resp.status).toBe(422);
  });

  test('returns 422 when bbox longitude is out of range', async () => {
    const resp = await callGet(
      `?protocols=${PROTOCOL_URI}&bboxNorth=38&bboxSouth=37&bboxEast=181&bboxWest=-123`,
    );
    expect(resp.status).toBe(422);
  });

  test('returns 422 when bbox north is south of south', async () => {
    const resp = await callGet(
      `?protocols=${PROTOCOL_URI}&bboxNorth=36&bboxSouth=37&bboxEast=-122&bboxWest=-123`,
    );
    expect(resp.status).toBe(422);
  });

  test('returns 422 when bbox west is east of east (antimeridian crossing)', async () => {
    const resp = await callGet(
      `?protocols=${PROTOCOL_URI}&bboxNorth=38&bboxSouth=37&bboxEast=-123&bboxWest=-122`,
    );
    expect(resp.status).toBe(422);
  });

  test('returns 422 when surveyedBy is not a valid DID', async () => {
    const resp = await callGet(
      `?protocols=${PROTOCOL_URI}&surveyedBy=not-a-did`,
    );
    expect(resp.status).toBe(422);
  });

  test('returns 422 when neither protocols nor surveyedBy is provided', async () => {
    const resp = await callGet('?start=2026-06-01T00:00:00Z');
    expect(resp.status).toBe(422);
  });

  test('returns 422 when incidentalOffset is negative', async () => {
    const resp = await callGet(
      `?protocols=${PROTOCOL_URI}&incidentalOffset=-1`,
    );
    expect(resp.status).toBe(422);
  });

  test('returns 422 when incidentalOffset is not a valid integer', async () => {
    const resp = await callGet(
      `?protocols=${PROTOCOL_URI}&incidentalOffset=abc`,
    );
    expect(resp.status).toBe(422);
  });

  test('returns 422 when incidentalOffset has a fractional part', async () => {
    const resp = await callGet(
      `?protocols=${PROTOCOL_URI}&incidentalOffset=1.5`,
    );
    expect(resp.status).toBe(422);
  });
});

describe('GET /api/stats — success', () => {
  test('returns 200 with stats for valid protocol-only request', async () => {
    const resp = await callGet(`?protocols=${PROTOCOL_URI}`);
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body).toEqual(fakeStats);
  });

  test('passes parsed protocol URIs to getProtocolStats', async () => {
    const uri2 = 'at://did:test:abc/bio.cuanto.surveyProtocol/proto2';
    await callGet(`?protocols=${PROTOCOL_URI},${uri2}`);
    expect(getProtocolStats).toHaveBeenCalledWith(
      expect.objectContaining({
        protocolUris: [PROTOCOL_URI, uri2],
      }),
    );
  });

  test('passes parsed Date objects for start and end when provided', async () => {
    await callGet(
      `?protocols=${PROTOCOL_URI}&start=2026-06-01T00:00:00.000Z&end=2026-06-01T23:59:59.000Z`,
    );
    expect(getProtocolStats).toHaveBeenCalledWith(
      expect.objectContaining({
        start: new Date('2026-06-01T00:00:00.000Z'),
        end: new Date('2026-06-01T23:59:59.000Z'),
      }),
    );
  });

  test('passes parsed bbox to getProtocolStats when all four coords provided', async () => {
    await callGet(
      `?protocols=${PROTOCOL_URI}&bboxNorth=38&bboxSouth=37&bboxEast=-122&bboxWest=-123`,
    );
    expect(getProtocolStats).toHaveBeenCalledWith(
      expect.objectContaining({
        bbox: { north: 38, south: 37, east: -122, west: -123 },
      }),
    );
  });

  test('passes undefined bbox to getProtocolStats when bbox params are absent', async () => {
    await callGet(`?protocols=${PROTOCOL_URI}`);
    expect(getProtocolStats).toHaveBeenCalledWith(
      expect.objectContaining({ bbox: undefined }),
    );
  });

  test('passes surveyedBy to getProtocolStats when provided', async () => {
    await callGet(`?protocols=${PROTOCOL_URI}&surveyedBy=did:plc:abc123`);
    expect(getProtocolStats).toHaveBeenCalledWith(
      expect.objectContaining({ surveyedBy: 'did:plc:abc123' }),
    );
  });

  test('passes undefined surveyedBy to getProtocolStats when absent', async () => {
    await callGet(`?protocols=${PROTOCOL_URI}`);
    expect(getProtocolStats).toHaveBeenCalledWith(
      expect.objectContaining({ surveyedBy: undefined }),
    );
  });

  test('passes incidentalOffset to getProtocolStats when valid', async () => {
    await callGet(`?protocols=${PROTOCOL_URI}&incidentalOffset=1000`);
    expect(getProtocolStats).toHaveBeenCalledWith(
      expect.objectContaining({ incidentalOffset: 1000 }),
    );
  });

  test('passes incidentalOffset 0 by default', async () => {
    await callGet(`?protocols=${PROTOCOL_URI}`);
    expect(getProtocolStats).toHaveBeenCalledWith(
      expect.objectContaining({ incidentalOffset: 0 }),
    );
  });

  // The profile page links here with only surveyedBy, so this must not
  // require a protocols list.
  test('returns 200 with an empty protocolUris list when only surveyedBy is provided', async () => {
    const resp = await callGet('?surveyedBy=did:plc:abc123');
    expect(resp.status).toBe(200);
    expect(getProtocolStats).toHaveBeenCalledWith(
      expect.objectContaining({
        protocolUris: [],
        surveyedBy: 'did:plc:abc123',
      }),
    );
  });
});
