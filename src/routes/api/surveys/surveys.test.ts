import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/pds', () => {
  class PdsSessionExpiredError extends Error {
    constructor() {
      super('PDS session expired');
    }
  }
  class PdsScopeInsufficientError extends PdsSessionExpiredError {}
  return {
    createRecord: vi.fn(),
    putRecord: vi.fn(),
    PdsSessionExpiredError,
    PdsScopeInsufficientError,
  };
});

vi.mock('$lib/server/db/surveys', () => ({
  insertSurvey: vi.fn(),
  insertOccurrence: vi.fn(),
  getSurveysByDid: vi.fn(),
  getOccurrencesForSurveys: vi.fn(),
  getProtocolTargetsByUri: vi.fn().mockResolvedValue([]),
  groupOccurrencesBySurvey: vi.fn(),
  toSurveyResponse: vi.fn(),
  attachRemarks: vi.fn((surveys) => Promise.resolve(surveys)),
}));

vi.mock('$lib/server/db/identifications', () => ({
  insertIdentification: vi.fn(),
  getIdentificationsForOccurrences: vi.fn(),
}));

vi.mock('$lib/server/db/remarks', () => ({
  insertRemark: vi.fn(),
  deleteRemarkByAtUri: vi.fn(),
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
import { insertRemark } from '$lib/server/db/remarks';
import { getProtocolByUri } from '$lib/server/db/survey-protocols';
import {
  getOccurrencesForSurveys,
  getSurveysByDid,
  groupOccurrencesBySurvey,
  insertOccurrence,
  insertSurvey,
  toSurveyResponse,
} from '$lib/server/db/surveys';
import { getDefaultRemarkLicense } from '$lib/server/db/users';
import {
  createRecord,
  PdsScopeInsufficientError,
  PdsSessionExpiredError,
  putRecord,
} from '$lib/server/pds';
import { GET, POST } from './+server';

const FAKE_CID = 'bafyreids4hmf6hmplkmcvjn57gqxq3gj2lspkutktkj4w53hnnqavtcr34';
const DID = 'did:test:surveys-spec';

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

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getProtocolByUri).mockResolvedValue(
    protocol as unknown as Awaited<ReturnType<typeof getProtocolByUri>>,
  );
  // All survey/occurrence/identification writes go through putRecord now (#13);
  // mirror the real PDS_MOCK by echoing back at://did/collection/rkey.
  vi.mocked(putRecord).mockImplementation(async (did, collection, rkey) => ({
    uri: `at://${did}/${collection}/${rkey}`,
    cid: FAKE_CID,
  }));
  // protocol_targets query returns no rows; users query returns the handle
  // biome-ignore lint/suspicious/noExplicitAny: sql mock needs any cast for mockResolvedValueOnce
  vi.mocked(sql as any)
    .mockResolvedValueOnce([]) // protocol_targets
    .mockResolvedValue([{ handle: 'alice' }]); // users (and any subsequent calls)
});

describe('POST /api/surveys — PDS session expiry', () => {
  test('returns 401 with pds_session_expired when the survey write throws PdsSessionExpiredError', async () => {
    vi.mocked(putRecord).mockRejectedValueOnce(new PdsSessionExpiredError());
    const resp = await callPost({
      request: makeRequest(baseSurveyBody),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(401);
    const body = (await resp.json()) as { error: string };
    expect(body.error).toBe('pds_session_expired');
  });

  test('returns 403 with permissionRequired when the survey write throws PdsScopeInsufficientError', async () => {
    vi.mocked(putRecord).mockRejectedValueOnce(new PdsScopeInsufficientError());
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
    vi.mocked(createRecord).mockResolvedValueOnce({
      uri: `at://${DID}/bio.cuanto.survey/s1`,
      cid: FAKE_CID,
    });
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
    expect(insertOccurrence).not.toHaveBeenCalled();
  });

  test('returns 422 when incidental is missing scientificName', async () => {
    vi.mocked(createRecord).mockResolvedValueOnce({
      uri: `at://${DID}/bio.cuanto.survey/s1`,
      cid: FAKE_CID,
    });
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
    // occurrence updated with acceptedIdentificationID via putRecord
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      'bio.lexicons.temp.v0-1.occurrence',
      expect.any(String),
      expect.objectContaining({
        acceptedIdentificationID: expect.anything(),
      }),
    );
    // insertOccurrence called twice: once for create, once for update
    expect(insertOccurrence).toHaveBeenCalledTimes(2);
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
    vi.mocked(createRecord).mockResolvedValue({
      uri: `at://${DID}/bio.cuanto.survey/s1`,
      cid: FAKE_CID,
    });
    const resp = await callPost({
      request: makeRequest(baseSurveyBody),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
    expect(insertOccurrence).not.toHaveBeenCalled();
    expect(insertIdentification).not.toHaveBeenCalled();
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
      vi.mocked(putRecord).mockClear();
      const resp = await callPost({
        request: makeRequest(body),
        locals: { did: DID },
      } as unknown as Parameters<typeof POST>[0]);
      expect(resp.status).toBe(200);
      return vi
        .mocked(putRecord)
        .mock.calls.map(([, collection, rkey]) => `${collection}/${rkey}`)
        .sort();
    };

    const first = await keysFor();
    const second = await keysFor();
    // Same survey + occurrence + incidental keys both times → putRecord
    // overwrites instead of creating duplicates.
    expect(second).toEqual(first);
    expect(first.some((k) => k.startsWith('bio.cuanto.survey/'))).toBe(true);
    // Three distinct occurrence records (2 targets + 1 incidental); the
    // incidental's is written twice (create + acceptedIdentificationID update)
    // at the same key, which is exactly the idempotent overwrite we want.
    const occKeys = new Set(first.filter((k) => k.includes('.occurrence/')));
    expect(occKeys.size).toBe(3);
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
    vi.mocked(createRecord).mockResolvedValue({
      uri: `at://${DID}/bio.cuanto.survey/survey1`,
      cid: FAKE_CID,
    });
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
    vi.mocked(createRecord)
      .mockResolvedValueOnce({
        uri: `at://${DID}/bio.cuanto.survey/s1`,
        cid: FAKE_CID,
      }) // survey
      .mockResolvedValueOnce({
        uri: `at://${DID}/bio.lexicons.temp.v0-1.occurrence/occ1`,
        cid: FAKE_CID,
      }); // occurrence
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
    vi.mocked(createRecord)
      .mockResolvedValueOnce({
        uri: `at://${DID}/bio.cuanto.survey/s2`,
        cid: FAKE_CID,
      })
      .mockResolvedValueOnce({
        uri: `at://${DID}/bio.lexicons.temp.v0-1.occurrence/occ2`,
        cid: FAKE_CID,
      });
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
  const REMARK_NSID = 'bio.lexicons.temp.v0-1.remark';

  test('writes the remark before the survey and links it from eventRemarksID', async () => {
    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: { body: 'Heavy fog until 10am.' },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);

    // Order matters: the lexicon treats the forward reference as
    // authoritative, so the survey must never point at a record that does not
    // exist yet.
    const collections = vi.mocked(putRecord).mock.calls.map((c) => c[1]);
    expect(collections[0]).toBe(REMARK_NSID);
    expect(collections[1]).toBe('bio.cuanto.survey');

    // Reuses the survey's own rkey in the remark collection.
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      REMARK_NSID,
      baseSurveyBody.surveyRkey,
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

    const collections = vi.mocked(putRecord).mock.calls.map((c) => c[1]);
    expect(collections).not.toContain(REMARK_NSID);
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
    const collections = vi.mocked(putRecord).mock.calls.map((c) => c[1]);
    expect(collections).not.toContain(REMARK_NSID);
  });

  test('trims the remark before writing it', async () => {
    await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: { body: '  Foggy.  ' },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      REMARK_NSID,
      baseSurveyBody.surveyRkey,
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
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      REMARK_NSID,
      baseSurveyBody.surveyRkey,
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
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      REMARK_NSID,
      baseSurveyBody.surveyRkey,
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
    expect(putRecord).not.toHaveBeenCalled();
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
    expect(putRecord).not.toHaveBeenCalled();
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
    expect(putRecord).not.toHaveBeenCalled();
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

  test('still saves the survey when the remark write fails', async () => {
    vi.mocked(putRecord).mockRejectedValueOnce(new Error('PDS unavailable'));
    const resp = await callPost({
      request: makeRequest({
        ...baseSurveyBody,
        eventRemark: { body: 'Foggy.' },
      }),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);

    expect(resp.status).toBe(200);
    expect(insertSurvey).toHaveBeenCalled();
    const surveyRecord = vi.mocked(insertSurvey).mock.calls[0][2] as Record<
      string,
      unknown
    >;
    expect(surveyRecord.eventRemarksID).toBeUndefined();
  });

  test('returns 403 rather than dropping the remark when scope is insufficient', async () => {
    // Adding the remark collection to the OAuth scope invalidates every
    // pre-existing session. Saving the survey and silently losing the remark
    // would be the worst possible outcome there.
    vi.mocked(putRecord).mockRejectedValueOnce(new PdsScopeInsufficientError());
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
  const REMARK_NSID = 'bio.lexicons.temp.v0-1.remark';
  const OCC_NSID = 'bio.lexicons.temp.v0-1.occurrence';
  const TARGET_URI = `at://${DID}/bio.cuanto.protocolTarget/t1`;

  function bodyWithRemark(remark: unknown, organismQuantity = '2') {
    return {
      ...baseSurveyBody,
      occurrences: [{ surveyTargetUri: TARGET_URI, organismQuantity, remark }],
    };
  }

  test('writes the remark before its occurrence and links it from occurrenceRemarksID', async () => {
    const resp = await callPost({
      request: makeRequest(bodyWithRemark({ body: 'Calling from the creek.' })),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);

    const calls = vi.mocked(putRecord).mock.calls;
    const occIdx = calls.findIndex((c) => c[1] === OCC_NSID);
    expect(occIdx).toBeGreaterThanOrEqual(0);
    const occRkey = calls[occIdx][2];
    const occUri = `at://${DID}/${OCC_NSID}/${occRkey}`;

    // The remark reuses the occurrence's rkey and is written first, so the
    // occurrence never points at a record that does not exist yet.
    const remarkIdx = calls.findIndex(
      (c) => c[1] === REMARK_NSID && c[2] === occRkey,
    );
    expect(remarkIdx).toBeGreaterThanOrEqual(0);
    expect(remarkIdx).toBeLessThan(occIdx);
    expect(calls[remarkIdx][3]).toEqual(
      expect.objectContaining({
        subject: occUri,
        dwcTerm: 'occurrenceRemarks',
        body: 'Calling from the creek.',
      }),
    );

    expect(calls[occIdx][3]).toEqual(
      expect.objectContaining({
        occurrenceRemarksID: `at://${DID}/${REMARK_NSID}/${occRkey}`,
      }),
    );
  });

  test('writes no remark and no occurrenceRemarksID when none was given', async () => {
    const resp = await callPost({
      request: makeRequest(bodyWithRemark(undefined)),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);

    const calls = vi.mocked(putRecord).mock.calls;
    expect(calls.map((c) => c[1])).not.toContain(REMARK_NSID);
    const occCall = calls.find((c) => c[1] === OCC_NSID);
    expect(occCall?.[3]).not.toHaveProperty('occurrenceRemarksID');
  });

  test('treats a whitespace-only remark as no remark', async () => {
    const resp = await callPost({
      request: makeRequest(bodyWithRemark({ body: '  \n ' })),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
    const collections = vi.mocked(putRecord).mock.calls.map((c) => c[1]);
    expect(collections).not.toContain(REMARK_NSID);
  });

  test('writes no remark for a target with no count, since it gets no occurrence', async () => {
    const resp = await callPost({
      request: makeRequest(bodyWithRemark({ body: 'Looked hard.' }, '0')),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
    const collections = vi.mocked(putRecord).mock.calls.map((c) => c[1]);
    expect(collections).not.toContain(REMARK_NSID);
  });

  test('stamps the license the surveyor chose onto the remark', async () => {
    const CC_BY = 'https://creativecommons.org/licenses/by/4.0/';
    const resp = await callPost({
      request: makeRequest(bodyWithRemark({ body: 'Pair.', license: CC_BY })),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(200);
    const remarkCall = vi
      .mocked(putRecord)
      .mock.calls.find((c) => c[1] === REMARK_NSID);
    expect(remarkCall?.[3]).toEqual(
      expect.objectContaining({ license: CC_BY }),
    );
  });

  test('returns 422 for an invalid remark before writing anything', async () => {
    const resp = await callPost({
      request: makeRequest(bodyWithRemark({ body: 'x'.repeat(3001) })),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);
    expect(resp.status).toBe(422);
    expect(putRecord).not.toHaveBeenCalled();
  });

  test('still saves the occurrence when the remark write fails', async () => {
    const echo = vi.mocked(putRecord).getMockImplementation();
    vi.mocked(putRecord).mockImplementation(async (...args) => {
      if (args[1] === REMARK_NSID) throw new Error('PDS unavailable');
      // biome-ignore lint/style/noNonNullAssertion: set in beforeEach
      return echo!(...args);
    });
    const resp = await callPost({
      request: makeRequest(bodyWithRemark({ body: 'Pair.' })),
      locals: { did: DID },
    } as unknown as Parameters<typeof POST>[0]);

    expect(resp.status).toBe(200);
    const occCall = vi
      .mocked(putRecord)
      .mock.calls.find((c) => c[1] === OCC_NSID);
    expect(occCall).toBeDefined();
    expect(occCall?.[3]).not.toHaveProperty('occurrenceRemarksID');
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

  const remarkCalls = vi
    .mocked(putRecord)
    .mock.calls.filter((c) => c[1] === 'bio.lexicons.temp.v0-1.remark');
  expect(remarkCalls).toHaveLength(4);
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

  function occurrenceWrites() {
    return vi
      .mocked(putRecord)
      .mock.calls.filter(([, collection]) =>
        collection.endsWith('.occurrence'),
      );
  }

  test('gives each occurrence of a target its own rkey', async () => {
    const resp = await post([remainder, carved]);
    expect(resp.status).toBe(200);
    const rkeys = occurrenceWrites().map(([, , rkey]) => rkey);
    expect(new Set(rkeys).size).toBe(2);
  });

  test('keeps the remainder rkey stable, whatever else the target has', async () => {
    await post([remainder]);
    const alone = occurrenceWrites()[0][2];
    vi.mocked(putRecord).mockClear();
    await post([carved, remainder]);
    expect(occurrenceWrites().map(([, , rkey]) => rkey)).toContain(alone);
  });

  test('writes the media record before the occurrence naming it', async () => {
    await post([carved]);
    const collections = vi.mocked(putRecord).mock.calls.map(([, c]) => c);
    const mediaAt = collections.indexOf('bio.lexicons.temp.v0-1.media');
    const occAt = collections.indexOf('bio.lexicons.temp.v0-1.occurrence');
    expect(mediaAt).toBeGreaterThan(-1);
    expect(mediaAt).toBeLessThan(occAt);
  });

  test('the media record carries the fixed license, alt and aspect ratio', async () => {
    await post([carved]);
    const [, , , record] = vi
      .mocked(putRecord)
      .mock.calls.find(([, c]) => c.endsWith('.media')) as unknown as [
      string,
      string,
      string,
      Record<string, unknown>,
    ];
    expect(record).toMatchObject({
      image,
      alt: 'A bee',
      aspectRatio: { width: 4, height: 3 },
      license: 'https://creativecommons.org/licenses/by/4.0/',
    });
  });

  test('the occurrence holds a strong ref to its media record', async () => {
    await post([carved]);
    const [, , , record] = occurrenceWrites()[0] as unknown as [
      string,
      string,
      string,
      { media: { uri: string; cid: string }[] },
    ];
    expect(record.media).toHaveLength(1);
    expect(record.media[0].uri).toContain('bio.lexicons.temp.v0-1.media');
    expect(record.media[0].cid).toBe(FAKE_CID);
  });

  test('a retried POST reuses the media rkey', async () => {
    await post([carved]);
    const mediaRkey = () =>
      vi
        .mocked(putRecord)
        .mock.calls.find(([, c]) => c.endsWith('.media'))?.[2];
    const first = mediaRkey();
    vi.mocked(putRecord).mockClear();
    await post([carved]);
    expect(mediaRkey()).toBe(first);
  });

  test('a failed media write fails the upload instead of dropping the photo', async () => {
    vi.mocked(putRecord).mockImplementation(async (did, collection, rkey) => {
      if (collection.endsWith('.media')) throw new Error('PDS down');
      return { uri: `at://${did}/${collection}/${rkey}`, cid: FAKE_CID };
    });
    await expect(post([carved])).rejects.toThrow('PDS down');
    expect(occurrenceWrites()).toHaveLength(0);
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
