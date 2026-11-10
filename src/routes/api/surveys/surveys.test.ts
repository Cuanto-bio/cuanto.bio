import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/pds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$lib/server/pds')>();
  return {
    MAX_WRITES_PER_CALL: actual.MAX_WRITES_PER_CALL,
    PdsSessionExpiredError: actual.PdsSessionExpiredError,
    PdsScopeInsufficientError: actual.PdsScopeInsufficientError,
    applyWrites: vi.fn(),
    deleteRecord: vi.fn(),
    fetchAtRecord: vi.fn(),
  };
});

vi.mock('$lib/server/db/surveys', () => ({
  insertSurvey: vi.fn(),
  insertOccurrence: vi.fn(),
  deleteOccurrenceByAtUri: vi.fn(),
  getSurveysByDid: vi.fn(),
  getOccurrencesForSurveys: vi.fn(),
  getProtocolTargetsByUri: vi.fn().mockResolvedValue([]),
  groupOccurrencesBySurvey: vi.fn(),
  toSurveyResponse: vi.fn(),
  attachRemarks: vi.fn((surveys) => Promise.resolve(surveys)),
  attachDetachedOccurrences: vi.fn((surveys) => Promise.resolve(surveys)),
}));

vi.mock('$lib/server/db/identifications', () => ({
  insertIdentification: vi.fn(),
  deleteIdentificationsByOccurrenceUris: vi.fn(),
  getIdentificationsForOccurrences: vi.fn(),
}));

vi.mock('$lib/server/db/remarks', () => ({
  insertRemark: vi.fn(),
  deleteRemarkByAtUri: vi.fn(),
}));

vi.mock('$lib/server/db/media', () => ({
  attachMedia: vi.fn((surveys) => Promise.resolve(surveys)),
  insertMedia: vi.fn(),
  deleteMediaByAtUri: vi.fn(),
}));

vi.mock('$lib/server/db/users', () => ({
  getDefaultRemarkLicense: vi.fn().mockResolvedValue(null),
}));

vi.mock('$lib/server/db/survey-protocols', () => ({
  getProtocolByUri: vi.fn(),
}));

vi.mock('$lib/server/materialize-targets', () => ({
  materializeSurveyTargets: vi.fn(),
}));

vi.mock('$lib/server/logger', () => ({
  default: {
    child: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }),
  },
}));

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

import { isHttpError } from '@sveltejs/kit';
import sql from '$lib/server/db';
import {
  getIdentificationsForOccurrences,
  insertIdentification,
} from '$lib/server/db/identifications';
import { insertMedia } from '$lib/server/db/media';
import { insertRemark } from '$lib/server/db/remarks';
import { getProtocolByUri } from '$lib/server/db/survey-protocols';
import {
  getOccurrencesForSurveys,
  getProtocolTargetsByUri,
  getSurveysByDid,
  groupOccurrencesBySurvey,
  insertOccurrence,
  insertSurvey,
  toSurveyResponse,
} from '$lib/server/db/surveys';
import { getDefaultRemarkLicense } from '$lib/server/db/users';
import {
  applyWrites,
  fetchAtRecord,
  PdsScopeInsufficientError,
  PdsSessionExpiredError,
  type RepoWrite,
} from '$lib/server/pds';
import { recordCid } from '$lib/server/record-cid';
import { GET, POST } from './+server';

const FAKE_CID = 'bafyreids4hmf6hmplkmcvjn57gqxq3gj2lspkutktkj4w53hnnqavtcr34';
const DID = 'did:test:surveys-spec';
const SURVEY_NSID = 'bio.cuanto.survey';
const OCC_NSID = 'bio.lexicons.temp.v0-1.occurrence';
const IDENT_NSID = 'bio.lexicons.temp.v0-1.identification';
const REMARK_NSID = 'bio.lexicons.temp.v0-1.remark';
const MEDIA_NSID = 'bio.lexicons.temp.v0-1.media';

const protocol = {
  at_uri: `at://${DID}/bio.cuanto.surveyProtocol/proto1`,
  did: DID,
  rkey: 'proto1',
  cid: FAKE_CID,
  record: {
    $type: 'bio.cuanto.surveyProtocol',
    title: 'Test',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
};

const baseSurveyBody = {
  surveyRkey: 'aaaaaaaaaaaaa',
  protocolUri: protocol.at_uri,
  protocolRkey: 'proto1',
  locationName: 'Test Park',
  latitude: null,
  longitude: null,
  eventDate: '2026-05-01T10:00:00.000Z',
  eventDurationValue: 30,
  occurrences: [],
};

function makeRequest(body: unknown) {
  return new Request('http://localhost/api/surveys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function callPost(args: Parameters<typeof POST>[0]): Promise<Response> {
  try {
    return await POST(args);
  } catch (e) {
    if (isHttpError(e)) {
      return new Response(JSON.stringify({ message: e.body.message }), {
        status: e.status,
      });
    }
    throw e;
  }
}

type PutWrite = Extract<RepoWrite, { action: 'create' | 'update' }>;

// Every write the save sent to the PDS, in order, across applyWrites calls.
function writes(): RepoWrite[] {
  return vi.mocked(applyWrites).mock.calls.flatMap(([, w]) => w);
}

function putsTo(collection: string): PutWrite[] {
  return writes().filter(
    (w): w is PutWrite => w.action !== 'delete' && w.collection === collection,
  );
}

function collections() {
  return writes().map((w) => w.collection);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getProtocolByUri).mockResolvedValue(
    protocol as unknown as Awaited<ReturnType<typeof getProtocolByUri>>,
  );
  // Mirror a PDS that gives each record the CID it hashes to.
  vi.mocked(applyWrites).mockImplementation(async (did, ws) =>
    Promise.all(
      ws.map(async (w) =>
        w.action === 'delete'
          ? {}
          : {
              uri: `at://${did}/${w.collection}/${w.rkey}`,
              cid: await recordCid(w.collection, w.record),
            },
      ),
    ),
  );
  vi.mocked(fetchAtRecord).mockResolvedValue(null);
  // protocol_targets query returns no rows; users query returns the handle
  // biome-ignore lint/suspicious/noExplicitAny: sql mock needs any cast for mockResolvedValueOnce
  vi.mocked(sql as any)
    .mockResolvedValueOnce([]) // protocol_targets
    .mockResolvedValue([{ handle: 'alice' }]); // users (and any subsequent calls)
});

describe('POST /api/surveys — PDS session expiry', () => {
  test('returns 401 with pds_session_expired when the write throws PdsSessionExpiredError', async () => {
    vi.mocked(applyWrites).mockRejectedValueOnce(new PdsSessionExpiredError());
    const resp = await callPost({
      request: makeRequest(baseSurveyBody),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(401);
    const body = (await resp.json()) as { error: string };
    expect(body.error).toBe('pds_session_expired');
  });

  test('returns 403 with permissionRequired when the write throws PdsScopeInsufficientError', async () => {
    vi.mocked(applyWrites).mockRejectedValueOnce(
      new PdsScopeInsufficientError(),
    );
    const resp = await callPost({
      request: makeRequest(baseSurveyBody),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(403);
    expect(await resp.json()).toMatchObject({
      error: 'pds_permission_required',
      permissionRequired: true,
    });
  });
});

describe('POST /api/surveys — atomic save (#116)', () => {
  const TARGET = `at://${DID}/bio.cuanto.protocolTarget/t1`;
  const fullBody = {
    ...baseSurveyBody,
    eventRemark: { body: 'Windy.' },
    occurrences: [
      {
        surveyTargetUri: TARGET,
        organismQuantity: '2',
        remark: { body: 'Pair.' },
        localId: 'occ-1',
        media: [
          {
            localId: 'photo-1',
            image: {
              $type: 'blob',
              ref: { $link: FAKE_CID },
              mimeType: 'image/jpeg',
              size: 1000,
            },
          },
        ],
      },
    ],
    incidentals: [
      {
        taxonID: 'https://www.inaturalist.org/taxa/12345',
        scientificName: 'Lupinus chamissonis',
        taxonRank: 'species',
        organismQuantity: '2',
      },
    ],
  };

  test('writes every record of the survey in one applyWrites call', async () => {
    vi.mocked(getProtocolTargetsByUri).mockResolvedValueOnce([
      {
        at_uri: TARGET,
        record: {
          scope: [
            {
              $type: 'bio.cuanto.protocolTarget#taxonScope',
              scientificName: 'Bombus',
              taxonRank: 'genus',
            },
          ],
        },
      },
    ] as unknown as Awaited<ReturnType<typeof getProtocolTargetsByUri>>);

    const resp = await callPost({
      request: makeRequest(fullBody),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);

    expect(applyWrites).toHaveBeenCalledOnce();
    expect(vi.mocked(applyWrites).mock.calls[0][0]).toBe(DID);
    expect(collections().sort()).toEqual(
      [
        REMARK_NSID, // event remark
        SURVEY_NSID,
        REMARK_NSID, // occurrence remark
        MEDIA_NSID,
        OCC_NSID,
        IDENT_NSID,
        OCC_NSID, // incidental
        IDENT_NSID,
      ].sort(),
    );
    // A new survey's records are all new.
    expect(writes().every((w) => w.action === 'create')).toBe(true);
  });

  test('indexes nothing when the PDS rejects the batch', async () => {
    vi.mocked(applyWrites).mockRejectedValue(new Error('PDS down'));
    const resp = await callPost({
      request: makeRequest(fullBody),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);

    expect(resp.status).toBe(502);
    expect(insertSurvey).not.toHaveBeenCalled();
    expect(insertOccurrence).not.toHaveBeenCalled();
    expect(insertRemark).not.toHaveBeenCalled();
    expect(insertMedia).not.toHaveBeenCalled();
    expect(insertIdentification).not.toHaveBeenCalled();
  });

  test('indexes the survey before its occurrences, which reference it', async () => {
    const order: string[] = [];
    vi.mocked(insertSurvey).mockImplementation(async () => {
      order.push('survey');
    });
    vi.mocked(insertOccurrence).mockImplementation(async () => {
      order.push('occurrence');
    });
    await callPost({
      request: makeRequest(fullBody),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);

    expect(order[0]).toBe('survey');
    expect(order.filter((o) => o === 'occurrence')).toHaveLength(2);
  });

  test('retries a save whose earlier attempt landed but whose response was lost', async () => {
    // The first attempt's records are already there, so creating them again
    // fails the batch.
    vi.mocked(applyWrites).mockRejectedValueOnce(
      new Error('There is already a value at key'),
    );
    vi.mocked(fetchAtRecord).mockImplementation(async (uri) => ({
      uri,
      cid: FAKE_CID,
      value: {},
    }));

    const resp = await callPost({
      request: makeRequest(fullBody),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);

    expect(resp.status).toBe(200);
    expect(applyWrites).toHaveBeenCalledTimes(2);
    const retried = vi.mocked(applyWrites).mock.calls[1][1];
    expect(retried.every((w) => w.action === 'update')).toBe(true);
    expect(insertSurvey).toHaveBeenCalledOnce();
  });
});

describe('POST /api/surveys — surveyorCount validation', () => {
  test('returns 422 when surveyorCount is negative', async () => {
    const resp = await callPost({
      request: makeRequest({ ...baseSurveyBody, surveyorCount: -1 }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
  });

  test('returns 422 when surveyorCount is zero', async () => {
    const resp = await callPost({
      request: makeRequest({ ...baseSurveyBody, surveyorCount: 0 }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
  });

  test('returns 422 when surveyorCount is a decimal', async () => {
    const resp = await callPost({
      request: makeRequest({ ...baseSurveyBody, surveyorCount: 1.5 }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
  });

  test('saves surveyorCount to survey record when valid', async () => {
    vi.mocked(insertSurvey).mockResolvedValue(undefined);
    const resp = await callPost({
      request: makeRequest({ ...baseSurveyBody, surveyorCount: 2 }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
    const surveyRecord = vi.mocked(insertSurvey).mock.calls[0][2] as Record<
      string,
      unknown
    >;
    expect(surveyRecord.surveyorCount).toBe(2);
  });
});

describe('POST /api/surveys — incidentals', () => {
  test('returns 401 when not authenticated', async () => {
    const resp = await callPost({
      request: makeRequest(baseSurveyBody),
      locals: { did: null },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(401);
  });

  test('returns 422 when incidental is missing taxonID', async () => {
    const body = {
      ...baseSurveyBody,
      incidentals: [
        { scientificName: 'Quercus agrifolia', taxonRank: 'species' },
      ],
    };
    const resp = await callPost({
      request: makeRequest(body),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
    expect(applyWrites).not.toHaveBeenCalled();
    expect(insertOccurrence).not.toHaveBeenCalled();
  });

  test('returns 422 when incidental is missing scientificName', async () => {
    const body = {
      ...baseSurveyBody,
      incidentals: [
        {
          taxonID: 'https://www.inaturalist.org/taxa/12345',
          taxonRank: 'species',
        },
      ],
    };
    const resp = await callPost({
      request: makeRequest(body),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
    expect(applyWrites).not.toHaveBeenCalled();
    expect(insertOccurrence).not.toHaveBeenCalled();
  });

  test('creates occurrence and identification for a valid incidental', async () => {
    vi.mocked(insertOccurrence).mockResolvedValue(undefined);
    vi.mocked(insertIdentification).mockResolvedValue(undefined);

    const body = {
      ...baseSurveyBody,
      incidentals: [
        {
          taxonID: 'https://www.inaturalist.org/taxa/12345',
          scientificName: 'Lupinus chamissonis',
          taxonRank: 'species',
          vernacularName: 'Silver bush lupine',
          kingdom: 'Plantae',
          organismQuantity: '2',
        },
      ],
    };
    const resp = await callPost({
      request: makeRequest(body),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
    // identification created
    expect(insertIdentification).toHaveBeenCalledOnce();
    expect(putsTo(IDENT_NSID)[0].record).toMatchObject({
      scientificName: 'Lupinus chamissonis',
      taxonRank: 'species',
      vernacularName: 'Silver bush lupine',
      kingdom: 'Plantae',
    });
    // The occurrence is written once, already naming its identification.
    expect(putsTo(OCC_NSID)).toHaveLength(1);
    expect(putsTo(OCC_NSID)[0].record).toMatchObject({
      acceptedIdentificationID: expect.anything(),
    });
    expect(insertOccurrence).toHaveBeenCalledOnce();
    // survey-derived metadata copied onto the incidental occurrence record;
    // baseSurveyBody has no point/bbox, so only the date is set
    const occRecord = vi.mocked(insertOccurrence).mock.calls[0][2] as Record<
      string,
      unknown
    >;
    expect(occRecord.eventDate).toBe('2026-05-01');
    expect(occRecord.decimalLatitude).toBeUndefined();
    expect(occRecord.decimalLongitude).toBeUndefined();
  });

  test('does not create occurrence or identification when incidentals is absent', async () => {
    const resp = await callPost({
      request: makeRequest(baseSurveyBody),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
    expect(insertOccurrence).not.toHaveBeenCalled();
    expect(insertIdentification).not.toHaveBeenCalled();
  });
});

describe('POST /api/surveys — target identifications', () => {
  const TARGET = `at://${DID}/bio.cuanto.protocolTarget/t1`;

  test('names the identification of a taxon-scoped target from its occurrence', async () => {
    vi.mocked(getProtocolTargetsByUri).mockResolvedValueOnce([
      {
        at_uri: TARGET,
        record: {
          scope: [
            {
              $type: 'bio.cuanto.protocolTarget#taxonScope',
              scientificName: 'Bombus',
              taxonRank: 'genus',
            },
          ],
        },
      },
    ] as unknown as Awaited<ReturnType<typeof getProtocolTargetsByUri>>);

    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        occurrences: [{ surveyTargetUri: TARGET, organismQuantity: '3' }],
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);

    const [ident] = putsTo(IDENT_NSID);
    const [occ] = putsTo(OCC_NSID);
    expect(ident.rkey).toBe(occ.rkey);
    expect(ident.record).toMatchObject({ scientificName: 'Bombus' });
    expect(occ.record).toMatchObject({
      acceptedIdentificationID: {
        uri: `at://${DID}/${IDENT_NSID}/${ident.rkey}`,
        cid: await recordCid(IDENT_NSID, ident.record),
      },
    });
  });

  test('writes no identification for a target without a taxon scope', async () => {
    await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        occurrences: [{ surveyTargetUri: TARGET, organismQuantity: '3' }],
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(putsTo(IDENT_NSID)).toEqual([]);
    expect(putsTo(OCC_NSID)[0].record).not.toHaveProperty(
      'acceptedIdentificationID',
    );
  });
});

describe('POST /api/surveys — idempotency (#13)', () => {
  test('rejects a survey with a missing or invalid surveyRkey', async () => {
    const { surveyRkey: _omit, ...noRkey } = baseSurveyBody;
    const missing = await callPost({
      request: makeRequest(noRkey),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(missing.status).toBe(422);

    const invalid = await callPost({
      request: makeRequest({ ...baseSurveyBody, surveyRkey: 'not-a-tid!' }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(invalid.status).toBe(422);
  });

  test('a retried POST reuses the same record keys (no duplicates)', async () => {
    const body = {
      ...baseSurveyBody,
      occurrences: [
        {
          surveyTargetUri: `at://${DID}/bio.cuanto.protocolTarget/t1`,
          organismQuantity: '3',
        },
        {
          surveyTargetUri: `at://${DID}/bio.cuanto.protocolTarget/t2`,
          organismQuantity: '1',
        },
      ],
      incidentals: [
        {
          taxonID: 'https://www.inaturalist.org/taxa/12345',
          scientificName: 'Lupinus chamissonis',
          taxonRank: 'species',
          organismQuantity: '2',
        },
      ],
    };

    const keysFor = async () => {
      vi.mocked(applyWrites).mockClear();
      const resp = await callPost({
        request: makeRequest(body),
        locals: { did: DID },
      } as unknown as Parameters<typeof POST>[0]);
      expect(resp.status).toBe(200);
      return writes()
        .map((w) => `${w.collection}/${w.rkey}`)
        .sort();
    };

    const first = await keysFor();
    const second = await keysFor();
    // Same survey + occurrence + incidental keys both times → a retry lands on
    // the same records instead of creating duplicates.
    expect(second).toEqual(first);
    expect(first.some((k) => k.startsWith(`${SURVEY_NSID}/`))).toBe(true);
    // Three distinct occurrence records (2 targets + 1 incidental).
    const occKeys = first.filter((k) => k.includes('.occurrence/'));
    expect(new Set(occKeys).size).toBe(3);
    expect(occKeys).toHaveLength(3);
  });
});

describe('POST /api/surveys — eventDate validation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-02T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('returns 422 when eventDate is tomorrow (YYYY-MM-DD)', async () => {
    const resp = await callPost({
      request: makeRequest({ ...baseSurveyBody, eventDate: '2026-06-03' }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
  });

  test('returns 422 when eventDate is a future datetime', async () => {
    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventDate: '2026-06-03T10:00:00.000Z',
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
  });

  test('returns 422 when eventDate is a future month (YYYY-MM)', async () => {
    const resp = await callPost({
      request: makeRequest({ ...baseSurveyBody, eventDate: '2026-07' }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
  });

  test('returns 422 when eventDate is a future year (YYYY)', async () => {
    const resp = await callPost({
      request: makeRequest({ ...baseSurveyBody, eventDate: '2027' }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
  });

  test('returns 200 when eventDate is today', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: sql mock needs any cast
    vi.mocked(sql as any)
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ handle: 'alice' }]);
    const resp = await callPost({
      request: makeRequest({ ...baseSurveyBody, eventDate: '2026-06-02' }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
  });
});

describe('POST /api/surveys — occurrence metadata', () => {
  const targetUri = `at://${DID}/bio.cuanto.protocolTarget/t1`;

  test('copies the survey date (date-only) and point coords onto the occurrence', async () => {
    vi.mocked(insertOccurrence).mockResolvedValue(undefined);

    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        latitude: '37.1234567',
        longitude: '-122.7654321',
        eventDate: '2026-05-01T10:00:00.000Z',
        occurrences: [{ surveyTargetUri: targetUri, organismQuantity: '3' }],
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);

    const occRecord = vi.mocked(insertOccurrence).mock.calls[0][2] as Record<
      string,
      unknown
    >;
    expect(occRecord.eventDate).toBe('2026-05-01');
    expect(occRecord.decimalLatitude).toBe('37.1234567');
    expect(occRecord.decimalLongitude).toBe('-122.7654321');
    expect(occRecord.coordinateUncertaintyInMeters).toBeUndefined();
  });

  test('uses the bbox centroid and sets coordinate uncertainty', async () => {
    vi.mocked(insertOccurrence).mockResolvedValue(undefined);

    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        gpsBbox: { north: '38', south: '36', east: '-122', west: '-124' },
        eventDate: '2026-05-01',
        occurrences: [{ surveyTargetUri: targetUri, organismQuantity: '1' }],
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);

    const occRecord = vi.mocked(insertOccurrence).mock.calls[0][2] as Record<
      string,
      unknown
    >;
    expect(occRecord.decimalLatitude).toBe('37.0000000');
    expect(occRecord.decimalLongitude).toBe('-123.0000000');
    expect(typeof occRecord.coordinateUncertaintyInMeters).toBe('number');
  });
});

describe('POST /api/surveys — photo metadata (#112)', () => {
  const TARGET = `at://${DID}/bio.cuanto.protocolTarget/t1`;
  const photoMetadata = {
    eventDate: '2026-04-30T09:41:07-07:00',
    decimalLatitude: '37.8715000',
    decimalLongitude: '-122.2730000',
    coordinateUncertaintyInMeters: 5,
  };
  const carved = {
    surveyTargetUri: TARGET,
    localId: 'carved-1',
    organismQuantity: '1',
    media: [
      {
        localId: 'photo-1',
        image: {
          $type: 'blob',
          ref: { $link: FAKE_CID },
          mimeType: 'image/jpeg',
          size: 1000,
        },
      },
    ],
    photoMetadata,
  };
  const remainder = { surveyTargetUri: TARGET, organismQuantity: '9' };

  async function post(occurrences: unknown[]) {
    return callPost({
      request: makeRequest({
        ...baseSurveyBody,
        gpsBbox: { north: '38', south: '36', east: '-122', west: '-124' },
        eventDate: '2026-05-01T10:00:00.000Z',
        occurrences,
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
  }

  function occRecords() {
    return putsTo(OCC_NSID).map((w) => w.record as Record<string, unknown>);
  }

  test("puts the photo's date and position on the occurrence it documents", async () => {
    const resp = await post([remainder, carved]);
    expect(resp.status).toBe(200);
    const documented = occRecords().find((r) => r.media);
    expect(documented).toMatchObject(photoMetadata);
  });

  test('leaves the remainder with the survey-derived values', async () => {
    await post([remainder, carved]);
    const rest = occRecords().find((r) => !r.media);
    expect(rest).toMatchObject({
      eventDate: '2026-05-01',
      decimalLatitude: '37.0000000',
      decimalLongitude: '-123.0000000',
    });
  });

  test('rejects malformed photo metadata', async () => {
    const resp = await post([
      { ...carved, photoMetadata: { decimalLatitude: '95' } },
    ]);
    expect(resp.status).toBe(422);
  });

  test('rejects a photo date in the future', async () => {
    const resp = await post([
      { ...carved, photoMetadata: { eventDate: '2999-01-01' } },
    ]);
    expect(resp.status).toBe(422);
  });
});

describe('GET /api/surveys', () => {
  const SURVEY_URI = `at://${DID}/bio.cuanto.survey/s1`;
  const INCIDENTAL_URI = `at://${DID}/bio.lexicons.temp.v0-1.occurrence/occ-incidental`;

  beforeEach(() => {
    vi.mocked(getSurveysByDid).mockResolvedValue([]);
    vi.mocked(getOccurrencesForSurveys).mockResolvedValue([
      {
        at_uri: INCIDENTAL_URI,
        survey_uri: SURVEY_URI,
        // no surveyTargetID → incidental
        record: {
          $type: 'bio.lexicons.temp.v0-1.occurrence',
          eventID: SURVEY_URI,
        } as unknown as Parameters<
          typeof groupOccurrencesBySurvey
        >[0][0]['record'],
      },
    ]);
    vi.mocked(getIdentificationsForOccurrences).mockResolvedValue(
      new Map([
        [
          INCIDENTAL_URI,
          {
            scientificName: 'Lupinus chamissonis',
            vernacularName: 'Silver bush lupine',
          },
        ],
      ]),
    );
    vi.mocked(groupOccurrencesBySurvey).mockReturnValue(new Map());
    vi.mocked(toSurveyResponse).mockReturnValue([]);
  });

  test('fetches identifications for incidental occurrences', async () => {
    const resp = await GET({
      locals: { did: DID },
    } as unknown as Parameters<typeof GET>[0]);
    expect(resp.status).toBe(200);
    expect(vi.mocked(getIdentificationsForOccurrences)).toHaveBeenCalledWith([
      INCIDENTAL_URI,
    ]);
  });

  test('passes identification data to groupOccurrencesBySurvey', async () => {
    await GET({
      locals: { did: DID },
    } as unknown as Parameters<typeof GET>[0]);
    expect(vi.mocked(groupOccurrencesBySurvey)).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          at_uri: INCIDENTAL_URI,
          identification: {
            scientificName: 'Lupinus chamissonis',
            vernacularName: 'Silver bush lupine',
          },
        }),
      ]),
    );
  });
});

describe('POST /api/surveys — event remarks', () => {
  test('writes the remark with the survey, ahead of it, and links it from eventRemarksID', async () => {
    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: { body: 'Heavy fog until 10am.' },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);

    // The lexicon treats the forward reference as authoritative, so the
    // survey must never point at a record that does not exist. Both go in
    // one batch, the remark first in case a big save is split.
    expect(applyWrites).toHaveBeenCalledOnce();
    expect(collections()).toEqual([REMARK_NSID, SURVEY_NSID]);

    // Reuses the survey's own rkey in the remark collection.
    const [remark] = putsTo(REMARK_NSID);
    expect(remark.rkey).toBe(baseSurveyBody.surveyRkey);
    expect(remark.record).toEqual(
      expect.objectContaining({
        subject: `at://${DID}/bio.cuanto.survey/${baseSurveyBody.surveyRkey}`,
        dwcTerm: 'eventRemarks',
        body: 'Heavy fog until 10am.',
      }),
    );
    expect(insertRemark).toHaveBeenCalled();

    const surveyRecord = vi.mocked(insertSurvey).mock.calls[0][2] as Record<
      string,
      unknown
    >;
    expect(surveyRecord.eventRemarksID).toBe(
      `at://${DID}/${REMARK_NSID}/${baseSurveyBody.surveyRkey}`,
    );
  });

  test('writes no remark and no eventRemarksID when none was given', async () => {
    const resp = await callPost({
      request: makeRequest(baseSurveyBody),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);

    expect(collections()).not.toContain(REMARK_NSID);
    const surveyRecord = vi.mocked(insertSurvey).mock.calls[0][2] as Record<
      string,
      unknown
    >;
    expect(surveyRecord.eventRemarksID).toBeUndefined();
  });

  test('treats a whitespace-only remark as no remark', async () => {
    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: { body: '   \n  ' },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
    expect(collections()).not.toContain(REMARK_NSID);
  });

  test('trims the remark before writing it', async () => {
    await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: { body: '  Foggy.  ' },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(putsTo(REMARK_NSID)[0].record).toEqual(
      expect.objectContaining({ body: 'Foggy.' }),
    );
  });

  test('stamps the license the surveyor chose onto the remark', async () => {
    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: {
          body: 'Foggy.',
          license: 'https://creativecommons.org/licenses/by/4.0/',
        },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
    expect(putsTo(REMARK_NSID)[0].record).toEqual(
      expect.objectContaining({
        license: 'https://creativecommons.org/licenses/by/4.0/',
      }),
    );
  });

  test('stamps the account default when no license was chosen', async () => {
    vi.mocked(getDefaultRemarkLicense).mockResolvedValueOnce(
      'https://creativecommons.org/licenses/by-sa/4.0/',
    );
    await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: { body: 'Foggy.' },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(putsTo(REMARK_NSID)[0].record).toEqual(
      expect.objectContaining({
        license: 'https://creativecommons.org/licenses/by-sa/4.0/',
      }),
    );
  });

  test('returns 422 for a license we do not offer', async () => {
    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: { body: 'Foggy.', license: 'MIT' },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
    expect(applyWrites).not.toHaveBeenCalled();
  });

  test('returns 422 when the remark is longer than the lexicon allows', async () => {
    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: { body: 'x'.repeat(3001) },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
    expect(applyWrites).not.toHaveBeenCalled();
  });

  test('measures the remark limit in UTF-8 bytes, as the lexicon does', async () => {
    // 1001 code units, 3003 bytes.
    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: { body: 'あ'.repeat(1001) },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
    expect(applyWrites).not.toHaveBeenCalled();
  });

  test('accepts a remark exactly at the limit', async () => {
    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: { body: 'x'.repeat(3000) },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
  });

  test('returns 403 rather than dropping the remark when scope is insufficient', async () => {
    // Adding the remark collection to the OAuth scope invalidates every
    // pre-existing session. Saving the survey and silently losing the remark
    // would be the worst possible outcome there.
    vi.mocked(applyWrites).mockRejectedValueOnce(
      new PdsScopeInsufficientError(),
    );
    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: { body: 'Foggy.' },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);

    expect(resp.status).toBe(403);
    expect(insertSurvey).not.toHaveBeenCalled();
  });
});

describe('POST /api/surveys — occurrence remarks', () => {
  const TARGET_URI = `at://${DID}/bio.cuanto.protocolTarget/t1`;

  function bodyWithRemark(remark: unknown, organismQuantity = '2') {
    return {
      ...baseSurveyBody,
      occurrences: [{ surveyTargetUri: TARGET_URI, organismQuantity, remark }],
    };
  }

  test('writes the remark ahead of its occurrence and links it from occurrenceRemarksID', async () => {
    const resp = await callPost({
      request: makeRequest(bodyWithRemark({ body: 'Calling from the creek.' })),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);

    const all = writes();
    const occIdx = all.findIndex((w) => w.collection === OCC_NSID);
    expect(occIdx).toBeGreaterThanOrEqual(0);
    const occ = all[occIdx] as PutWrite;
    const occUri = `at://${DID}/${OCC_NSID}/${occ.rkey}`;

    // The remark reuses the occurrence's rkey and comes first, so the
    // occurrence never points at a record that does not exist.
    const remarkIdx = all.findIndex(
      (w) => w.collection === REMARK_NSID && w.rkey === occ.rkey,
    );
    expect(remarkIdx).toBeGreaterThanOrEqual(0);
    expect(remarkIdx).toBeLessThan(occIdx);
    expect((all[remarkIdx] as PutWrite).record).toEqual(
      expect.objectContaining({
        subject: occUri,
        dwcTerm: 'occurrenceRemarks',
        body: 'Calling from the creek.',
      }),
    );

    expect(occ.record).toEqual(
      expect.objectContaining({
        occurrenceRemarksID: `at://${DID}/${REMARK_NSID}/${occ.rkey}`,
      }),
    );
  });

  test('writes no remark and no occurrenceRemarksID when none was given', async () => {
    const resp = await callPost({
      request: makeRequest(bodyWithRemark(undefined)),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);

    expect(collections()).not.toContain(REMARK_NSID);
    expect(putsTo(OCC_NSID)[0].record).not.toHaveProperty(
      'occurrenceRemarksID',
    );
  });

  test('treats a whitespace-only remark as no remark', async () => {
    const resp = await callPost({
      request: makeRequest(bodyWithRemark({ body: '  \n ' })),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
    expect(collections()).not.toContain(REMARK_NSID);
  });

  test('writes no remark for a target with no count, since it gets no occurrence', async () => {
    const resp = await callPost({
      request: makeRequest(bodyWithRemark({ body: 'Looked hard.' }, '0')),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
    expect(collections()).not.toContain(REMARK_NSID);
    expect(collections()).not.toContain(OCC_NSID);
  });

  test('stamps the license the surveyor chose onto the remark', async () => {
    const CC_BY = 'https://creativecommons.org/licenses/by/4.0/';
    const resp = await callPost({
      request: makeRequest(bodyWithRemark({ body: 'Pair.', license: CC_BY })),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
    expect(putsTo(REMARK_NSID)[0].record).toEqual(
      expect.objectContaining({ license: CC_BY }),
    );
  });

  test('returns 422 for an invalid remark before writing anything', async () => {
    const resp = await callPost({
      request: makeRequest(bodyWithRemark({ body: 'x'.repeat(3001) })),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
    expect(applyWrites).not.toHaveBeenCalled();
  });
});

test('POST /api/surveys looks the default remark license up once per survey', async () => {
  // Each remark without a picked license gets the same default; a survey with
  // a remark on every target would otherwise repeat the query per target.
  const resp = await callPost({
    request: makeRequest({
      ...baseSurveyBody,
      eventRemark: { body: 'Windy.' },
      occurrences: [1, 2, 3].map((n) => ({
        surveyTargetUri: `at://${DID}/bio.cuanto.protocolTarget/t${n}`,
        organismQuantity: '1',
        remark: { body: `Remark ${n}.` },
      })),
    }),
    locals: { did: DID },
  } as unknown as Parameters<typeof POST>[0]);
  expect(resp.status).toBe(200);

  expect(putsTo(REMARK_NSID)).toHaveLength(4);
  expect(getDefaultRemarkLicense).toHaveBeenCalledTimes(1);
});

describe('POST /api/surveys — multiple occurrences per target', () => {
  const TARGET = `at://${DID}/bio.cuanto.protocolTarget/t1`;
  const image = {
    $type: 'blob',
    ref: { $link: FAKE_CID },
    mimeType: 'image/jpeg',
    size: 1000,
  };
  const carved = {
    surveyTargetUri: TARGET,
    localId: 'carved-1',
    organismQuantity: '1',
    media: [
      {
        localId: 'photo-1',
        image,
        alt: 'A bee',
        aspectRatio: { width: 4, height: 3 },
      },
    ],
  };
  const remainder = { surveyTargetUri: TARGET, organismQuantity: '9' };

  async function post(occurrences: unknown[]) {
    return callPost({
      request: makeRequest({ ...baseSurveyBody, occurrences }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
  }

  test('gives each occurrence of a target its own rkey', async () => {
    const resp = await post([remainder, carved]);
    expect(resp.status).toBe(200);
    const rkeys = putsTo(OCC_NSID).map((w) => w.rkey);
    expect(rkeys).toHaveLength(2);
    expect(new Set(rkeys).size).toBe(2);
  });

  test('keeps the remainder rkey stable, whatever else the target has', async () => {
    await post([remainder]);
    const alone = putsTo(OCC_NSID)[0].rkey;
    vi.mocked(applyWrites).mockClear();
    await post([carved, remainder]);
    expect(putsTo(OCC_NSID).map((w) => w.rkey)).toContain(alone);
  });

  test('writes the media record ahead of the occurrence naming it', async () => {
    await post([carved]);
    expect(applyWrites).toHaveBeenCalledOnce();
    const mediaAt = collections().indexOf(MEDIA_NSID);
    const occAt = collections().indexOf(OCC_NSID);
    expect(mediaAt).toBeGreaterThan(-1);
    expect(mediaAt).toBeLessThan(occAt);
  });

  test('the media record carries the fixed license, alt and aspect ratio', async () => {
    await post([carved]);
    expect(putsTo(MEDIA_NSID)[0].record).toMatchObject({
      image,
      alt: 'A bee',
      aspectRatio: { width: 4, height: 3 },
      license: 'https://creativecommons.org/licenses/by/4.0/',
    });
  });

  test('the occurrence holds a strong ref to its media record', async () => {
    await post([carved]);
    const [media] = putsTo(MEDIA_NSID);
    const record = putsTo(OCC_NSID)[0].record as {
      media: { uri: string; cid: string }[];
    };
    expect(record.media).toEqual([
      {
        uri: `at://${DID}/${MEDIA_NSID}/${media.rkey}`,
        cid: await recordCid(MEDIA_NSID, media.record),
      },
    ]);
  });

  test('a retried POST reuses the media rkey', async () => {
    await post([carved]);
    const mediaRkey = () => putsTo(MEDIA_NSID)[0]?.rkey;
    const first = mediaRkey();
    vi.mocked(applyWrites).mockClear();
    await post([carved]);
    expect(mediaRkey()).toBe(first);
  });

  test('a failed write fails the upload instead of dropping the photo', async () => {
    vi.mocked(applyWrites).mockRejectedValue(new Error('PDS down'));
    const resp = await post([carved]);
    expect(resp.status).toBe(502);
    expect(insertMedia).not.toHaveBeenCalled();
    expect(insertOccurrence).not.toHaveBeenCalled();
  });

  test('rejects more than ten photos on an occurrence', async () => {
    const media = Array.from({ length: 11 }, (_, i) => ({
      ...carved.media[0],
      localId: `photo-${i}`,
    }));
    const resp = await post([{ ...carved, media }]);
    expect(resp.status).toBe(422);
  });

  test('rejects media that is not an image blob of an accepted type', async () => {
    const media = [
      { localId: 'p', image: { ...image, mimeType: 'image/svg+xml' } },
    ];
    const resp = await post([{ ...carved, media }]);
    expect(resp.status).toBe(422);
  });

  test('rejects a media occurrence with no localId for its rkey', async () => {
    const { localId: _omitted, ...withoutId } = carved;
    const resp = await post([withoutId]);
    expect(resp.status).toBe(422);
  });
});
