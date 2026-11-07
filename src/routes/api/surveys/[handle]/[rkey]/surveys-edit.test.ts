import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/pds', () => {
  class PdsSessionExpiredError extends Error {}
  class PdsScopeInsufficientError extends PdsSessionExpiredError {}
  return {
    createRecord: vi.fn(),
    putRecord: vi.fn(),
    deleteRecord: vi.fn(),
    PdsSessionExpiredError,
    PdsScopeInsufficientError,
  };
});

vi.mock('$lib/server/db/surveys', () => ({
  getSurveyDetailByHandleAndRkey: vi.fn(),
  getSurveyOwnerDid: vi.fn(),
  getOccurrencesForSurveys: vi.fn().mockResolvedValue([]),
  getProtocolTargetsByUri: vi.fn().mockResolvedValue([]),
  insertSurvey: vi.fn(),
  insertOccurrence: vi.fn(),
  deleteOccurrenceByAtUri: vi.fn(),
  deleteOccurrencesBySurveyUri: vi.fn().mockResolvedValue([]),
  deleteSurveyByAtUri: vi.fn(),
}));

vi.mock('$lib/server/db/identifications', () => ({
  deleteIdentificationsByOccurrenceUris: vi.fn().mockResolvedValue([]),
  insertIdentification: vi.fn(),
}));

vi.mock('$lib/server/materialize-targets', () => ({
  materializeSurveyTargets: vi.fn(),
  gcSurveyTargetsIfUnused: vi.fn(),
}));

vi.mock('$lib/server/db', () => {
  const tag = Object.assign(
    vi.fn(() => Promise.resolve([{ did: DID }])),
    {
      json: (v: unknown) => v,
      array: (v: unknown) => v,
    },
  );
  return { default: tag };
});

vi.mock('$lib/server/logger', () => ({
  default: {
    child: vi.fn().mockReturnValue({ error: vi.fn(), warn: vi.fn() }),
  },
}));

import { isHttpError } from '@sveltejs/kit';
import sql from '$lib/server/db';
import { deleteIdentificationsByOccurrenceUris } from '$lib/server/db/identifications';
import {
  deleteOccurrenceByAtUri,
  deleteOccurrencesBySurveyUri,
  deleteSurveyByAtUri,
  getOccurrencesForSurveys,
  getProtocolTargetsByUri,
  getSurveyDetailByHandleAndRkey,
  getSurveyOwnerDid,
  insertOccurrence,
  insertSurvey,
} from '$lib/server/db/surveys';
import { createRecord, deleteRecord, putRecord } from '$lib/server/pds';
import { DELETE, GET, PUT } from './+server';

const FAKE_CID = 'bafyreids4hmf6hmplkmcvjn57gqxq3gj2lspkutktkj4w53hnnqavtcr34';
const DID = 'did:test:surveys-edit-spec';
const HANDLE = 'testuser';
const RKEY = 'survey1';

const PROTOCOL_URI = `at://${DID}/bio.cuanto.surveyProtocol/proto1`;
const SURVEY_URI = `at://${DID}/bio.cuanto.survey/${RKEY}`;
const TARGET_URI = `at://${DID}/bio.cuanto.protocolTarget/target1`;
const OCC_URI = `at://${DID}/bio.lexicons.temp.v0-1.occurrence/occ1`;

const FAKE_SURVEY = {
  atUri: SURVEY_URI,
  rkey: RKEY,
  handle: HANDLE,
  protocolHandle: HANDLE,
  protocolRkey: 'proto1',
  protocolTitle: 'Test Protocol',
  record: {
    $type: 'bio.cuanto.survey',
    protocol: {
      uri: PROTOCOL_URI,
      cid: FAKE_CID,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    eventDate: '2026-05-01T10:00:00.000Z',
    eventDurationValue: 30,
    eventDurationUnit: 'minutes',
    location: { $type: 'org.atgeo.place', name: 'Test Park' },
  },
  occurrences: [],
};

const INC_URI = `at://${DID}/bio.lexicons.temp.v0-1.occurrence/inc1`;

const FAKE_SURVEY_WITH_INCIDENTAL = {
  ...FAKE_SURVEY,
  occurrences: [
    {
      atUri: INC_URI,
      record: {
        $type: 'bio.lexicons.temp.v0-1.occurrence',
        eventID: SURVEY_URI,
        taxonID: 'https://www.inaturalist.org/taxa/47126',
        organismQuantity: '1',
        organismQuantityType: 'individuals',
      },
      identification: {
        scientificName: 'Quercus agrifolia',
        vernacularName: 'Coast Live Oak',
      },
    },
  ],
};

const FAKE_SURVEY_WITH_OCC = {
  ...FAKE_SURVEY,
  occurrences: [
    {
      atUri: OCC_URI,
      record: {
        $type: 'bio.lexicons.temp.v0-1.occurrence',
        eventID: SURVEY_URI,
        surveyTargetID: TARGET_URI,
        organismQuantity: '3',
        organismQuantityType: 'individuals',
      },
      identification: undefined,
    },
  ],
};

function makeRequest(method: string, body?: unknown, searchParams?: string) {
  const url = `http://localhost/api/surveys/${HANDLE}/${RKEY}${searchParams ? `?${searchParams}` : ''}`;
  return new Request(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
}

function makeLocals(did: string | null = DID) {
  return { did };
}

async function callDelete(
  did: string | null,
  searchParams = '',
): Promise<Response> {
  const req = makeRequest('DELETE', undefined, searchParams);
  const url = new URL(req.url);
  try {
    return await DELETE({
      request: req,
      locals: makeLocals(did),
      params: { handle: HANDLE, rkey: RKEY },
      url,
    } as Parameters<typeof DELETE>[0]);
  } catch (e) {
    if (isHttpError(e)) {
      return new Response(JSON.stringify({ message: e.body.message }), {
        status: e.status,
      });
    }
    throw e;
  }
}

async function callPut(did: string | null, body: unknown): Promise<Response> {
  const req = makeRequest('PUT', body);
  try {
    return await PUT({
      request: req,
      locals: makeLocals(did),
      params: { handle: HANDLE, rkey: RKEY },
    } as Parameters<typeof PUT>[0]);
  } catch (e) {
    if (isHttpError(e)) {
      return new Response(JSON.stringify({ message: e.body.message }), {
        status: e.status,
      });
    }
    throw e;
  }
}

const basePutBody = {
  eventDate: '2026-05-01T10:00:00.000Z',
  eventDurationValue: 45,
  surveyorCount: null,
  locationName: 'Test Park',
  latitude: null,
  longitude: null,
  occurrences: [],
  incidentals: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSurveyOwnerDid).mockResolvedValue(DID);
  vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
    FAKE_SURVEY as never,
  );
  // Echo back at://did/collection/rkey (as the real PDS_MOCK does). The survey
  // update lands at bio.cuanto.survey/RKEY = SURVEY_URI, and identifications are
  // now putRecord'd at their occurrence's rkey (#13).
  vi.mocked(putRecord).mockImplementation(async (did, collection, rkey) => ({
    uri: `at://${did}/${collection}/${rkey}`,
    cid: FAKE_CID,
  }));
  vi.mocked(insertSurvey).mockResolvedValue(undefined);
  vi.mocked(getOccurrencesForSurveys).mockResolvedValue([]);
  vi.mocked(deleteOccurrencesBySurveyUri).mockResolvedValue([]);
  vi.mocked(deleteIdentificationsByOccurrenceUris).mockResolvedValue([]);
});

describe('DELETE /api/surveys/[handle]/[rkey]', () => {
  test('returns 401 when not authenticated', async () => {
    const resp = await callDelete(null);
    expect(resp.status).toBe(401);
  });

  test('returns 403 when user does not own survey', async () => {
    const resp = await callDelete('did:test:someone-else');
    expect(resp.status).toBe(403);
  });

  test('returns 404 when survey not found', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(null);
    const resp = await callDelete(DID);
    expect(resp.status).toBe(404);
  });

  test('deletes survey from PDS and DB', async () => {
    const resp = await callDelete(DID, 'deleteOccurrences=false');
    expect(resp.status).toBe(204);
    expect(deleteSurveyByAtUri).toHaveBeenCalledWith(SURVEY_URI);
    expect(deleteRecord).toHaveBeenCalledWith(SURVEY_URI);
  });

  test('cascades to occurrences and identifications by default', async () => {
    vi.mocked(getOccurrencesForSurveys).mockResolvedValue([
      { at_uri: OCC_URI, survey_uri: SURVEY_URI, record: {} as never },
    ]);
    vi.mocked(deleteIdentificationsByOccurrenceUris).mockResolvedValue([
      { at_uri: `at://${DID}/bio.lexicons.temp.v0-1.identification/ident1` },
    ]);
    vi.mocked(deleteOccurrencesBySurveyUri).mockResolvedValue([
      { at_uri: OCC_URI },
    ]);

    const resp = await callDelete(DID);
    expect(resp.status).toBe(204);
    expect(deleteIdentificationsByOccurrenceUris).toHaveBeenCalledWith([
      OCC_URI,
    ]);
    expect(deleteOccurrencesBySurveyUri).toHaveBeenCalledWith(SURVEY_URI);
    expect(deleteRecord).toHaveBeenCalledTimes(3); // ident + occ + survey
  });

  test('skips occurrence cascade when deleteOccurrences=false', async () => {
    const resp = await callDelete(DID, 'deleteOccurrences=false');
    expect(resp.status).toBe(204);
    expect(getOccurrencesForSurveys).toHaveBeenCalledWith([SURVEY_URI]);
    expect(deleteIdentificationsByOccurrenceUris).toHaveBeenCalled();
    expect(deleteOccurrencesBySurveyUri).not.toHaveBeenCalled();
    expect(deleteSurveyByAtUri).toHaveBeenCalledWith(SURVEY_URI);
  });

  test('deletes local identifications when deleteOccurrences=false', async () => {
    vi.mocked(getOccurrencesForSurveys).mockResolvedValue([
      { at_uri: OCC_URI, survey_uri: SURVEY_URI, record: {} as never },
    ]);
    const identUri = `at://${DID}/bio.lexicons.temp.v0-1.identification/ident1`;
    vi.mocked(deleteIdentificationsByOccurrenceUris).mockResolvedValue([
      { at_uri: identUri },
    ]);
    const resp = await callDelete(DID, 'deleteOccurrences=false');
    expect(resp.status).toBe(204);
    expect(deleteIdentificationsByOccurrenceUris).toHaveBeenCalledWith([
      OCC_URI,
    ]);
    // We do want to delete the local idents, but not the PDS ones
    expect(deleteRecord).not.toHaveBeenCalledWith(identUri);
    expect(deleteOccurrencesBySurveyUri).not.toHaveBeenCalled();
  });
});

describe('PUT /api/surveys/[handle]/[rkey]', () => {
  test('returns 401 when not authenticated', async () => {
    const resp = await callPut(null, basePutBody);
    expect(resp.status).toBe(401);
  });

  test('returns 403 when user does not own survey', async () => {
    const resp = await callPut('did:test:someone-else', basePutBody);
    expect(resp.status).toBe(403);
  });

  test('returns 422 when surveyorCount is not a positive integer', async () => {
    const resp = await callPut(DID, { ...basePutBody, surveyorCount: 0 });
    expect(resp.status).toBe(422);
  });

  test('returns 422 when incidental is missing taxonID', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY as never,
    );
    const body = {
      ...basePutBody,
      incidentals: [{ scientificName: 'Quercus agrifolia' }],
    };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(422);
  });

  test('updates survey record via putRecord', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY as never,
    );
    const resp = await callPut(DID, { ...basePutBody, eventDurationValue: 60 });
    expect(resp.status).toBe(200);
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      'bio.cuanto.survey',
      RKEY,
      expect.objectContaining({ eventDurationValue: 60 }),
    );
    expect(insertSurvey).toHaveBeenCalled();
  });

  test('updates existing occurrence with new count', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY_WITH_OCC as never,
    );
    const body = {
      ...basePutBody,
      occurrences: [
        {
          atUri: OCC_URI,
          surveyTargetUri: TARGET_URI,
          organismQuantity: '5',
        },
      ],
    };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      'bio.lexicons.temp.v0-1.occurrence',
      OCC_URI.split('/').at(-1),
      expect.objectContaining({ organismQuantity: '5' }),
    );
    expect(insertOccurrence).toHaveBeenCalled();
  });

  test('preserves an existing occurrence at zero count when not explicitly deleted (#24)', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY_WITH_OCC as never,
    );
    const body = {
      ...basePutBody,
      occurrences: [
        { atUri: OCC_URI, surveyTargetUri: TARGET_URI, organismQuantity: '0' },
      ],
    };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    // Zero count no longer deletes; only an explicit deletedOccurrenceUris does.
    expect(deleteOccurrenceByAtUri).not.toHaveBeenCalled();
    expect(deleteRecord).not.toHaveBeenCalledWith(OCC_URI);
  });

  test('deletes an occurrence named in deletedOccurrenceUris (#24)', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY_WITH_OCC as never,
    );
    const body = {
      ...basePutBody,
      occurrences: [],
      deletedOccurrenceUris: [OCC_URI],
    };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    expect(deleteOccurrenceByAtUri).toHaveBeenCalledWith(OCC_URI);
    expect(deleteRecord).toHaveBeenCalledWith(OCC_URI);
  });

  test('ignores a delete request for an occurrence not in the survey (#24)', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY_WITH_OCC as never,
    );
    const body = {
      ...basePutBody,
      occurrences: [],
      deletedOccurrenceUris: [
        'at://did:test:someone-else/bio.lexicons.temp.v0-1.occurrence/xyz',
      ],
    };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    expect(deleteOccurrenceByAtUri).not.toHaveBeenCalled();
  });

  test('creates new occurrence for target with count when no prior occurrence', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY as never,
    );
    // sql called for batch protocol_targets lookup; empty scope → no identification created
    // biome-ignore lint/suspicious/noExplicitAny: sql mock needs any cast
    vi.mocked(sql as any).mockResolvedValueOnce([{ record: { scope: [] } }]);
    const body = {
      ...basePutBody,
      occurrences: [
        {
          surveyTargetUri: TARGET_URI,
          organismQuantity: '2',
        },
      ],
    };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    // putRecord at a fresh rkey rather than createRecord, so the occurrence's
    // AT-URI is known before the write and its remark can go first (#74).
    expect(createRecord).not.toHaveBeenCalled();
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      'bio.lexicons.temp.v0-1.occurrence',
      expect.any(String),
      expect.objectContaining({
        eventID: SURVEY_URI,
        surveyTargetID: `at://${DID}/bio.cuanto.surveyTarget/target1`,
        organismQuantity: '2',
      }),
    );
    expect(insertOccurrence).toHaveBeenCalled();
  });

  test('creates identification when new occurrence has a matching taxon scope', async () => {
    vi.mocked(getProtocolTargetsByUri).mockResolvedValueOnce([
      {
        at_uri: TARGET_URI,
        record: {
          scope: [
            {
              $type: 'bio.cuanto.protocolTarget#taxonScope',
              scientificName: 'Quercus agrifolia',
              taxonRank: 'species',
            },
          ],
          $type: 'bio.cuanto.protocolTarget',
          protocol: PROTOCOL_URI,
        },
      },
    ] as never);
    const body = {
      ...basePutBody,
      occurrences: [{ surveyTargetUri: TARGET_URI, organismQuantity: '2' }],
    };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    const occRkey = vi
      .mocked(putRecord)
      .mock.calls.find((c) => c[1] === 'bio.lexicons.temp.v0-1.occurrence')
      ?.at(2);
    expect(occRkey).toBeTruthy();
    // Identification reuses the occurrence's rkey (#13).
    const newIdentUri = `at://${DID}/bio.lexicons.temp.v0-1.identification/${occRkey}`;
    // Identification is now written via putRecord at the occurrence's rkey (#13).
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      'bio.lexicons.temp.v0-1.identification',
      occRkey,
      expect.objectContaining({ scientificName: 'Quercus agrifolia' }),
    );
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      'bio.lexicons.temp.v0-1.occurrence',
      occRkey,
      expect.objectContaining({
        acceptedIdentificationID: expect.objectContaining({ uri: newIdentUri }),
      }),
    );
  });

  test('preserves an existing incidental omitted from the payload (#24)', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY_WITH_INCIDENTAL as never,
    );
    // Omitting the incidental used to silently delete it; now it is preserved
    // unless named in deletedIncidentalUris.
    const body = { ...basePutBody, incidentals: [] };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    expect(deleteOccurrenceByAtUri).not.toHaveBeenCalled();
    expect(deleteRecord).not.toHaveBeenCalledWith(INC_URI);
  });

  test('deletes an incidental named in deletedIncidentalUris (#24)', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY_WITH_INCIDENTAL as never,
    );
    const body = {
      ...basePutBody,
      incidentals: [],
      deletedIncidentalUris: [INC_URI],
    };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    expect(deleteOccurrenceByAtUri).toHaveBeenCalledWith(INC_URI);
    expect(deleteRecord).toHaveBeenCalledWith(INC_URI);
  });

  test('creates new incidental occurrence with identification', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY as never,
    );
    const newOccUri = `at://${DID}/bio.lexicons.temp.v0-1.occurrence/incOcc1`;
    vi.mocked(createRecord).mockResolvedValueOnce({
      uri: newOccUri,
      cid: FAKE_CID,
    });
    const body = {
      ...basePutBody,
      incidentals: [
        {
          taxonID: 'https://www.inaturalist.org/taxa/47126',
          scientificName: 'Quercus agrifolia',
          taxonRank: 'species',
          vernacularName: 'Coast Live Oak',
          organismQuantity: '1',
        },
      ],
    };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    expect(createRecord).toHaveBeenCalledWith(
      DID,
      'bio.lexicons.temp.v0-1.occurrence',
      expect.objectContaining({
        eventID: SURVEY_URI,
        taxonID: 'https://www.inaturalist.org/taxa/47126',
        organismQuantity: '1',
      }),
    );
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      'bio.lexicons.temp.v0-1.identification',
      'incOcc1',
      expect.objectContaining({ scientificName: 'Quercus agrifolia' }),
    );
    expect(insertOccurrence).toHaveBeenCalledTimes(2); // initial + updated with acceptedIdentificationID
  });

  test('preserves original createdAt in updated survey record', async () => {
    const resp = await callPut(DID, basePutBody);
    expect(resp.status).toBe(200);
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      'bio.cuanto.survey',
      RKEY,
      expect.objectContaining({ createdAt: FAKE_SURVEY.record.createdAt }),
    );
  });
});

describe('PUT /api/surveys/[handle]/[rkey] — location geometry', () => {
  const GPS_BBOX = {
    north: '37.8',
    south: '37.7',
    east: '-122.3',
    west: '-122.5',
  };
  const GPX_BLOB = {
    $type: 'blob',
    ref: { $link: FAKE_CID },
    mimeType: 'application/gpx+xml',
    size: 100,
  };

  test('persists a drawn bounding box as a bbox location entry', async () => {
    const resp = await callPut(DID, { ...basePutBody, gpsBbox: GPS_BBOX });
    expect(resp.status).toBe(200);
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      'bio.cuanto.survey',
      RKEY,
      expect.objectContaining({
        location: expect.objectContaining({
          locations: expect.arrayContaining([
            expect.objectContaining({
              $type: 'community.lexicon.location.bbox',
              north: '37.8',
              south: '37.7',
            }),
          ]),
        }),
      }),
    );
  });

  test('returns 422 for an invalid bounding box (north < south)', async () => {
    const resp = await callPut(DID, {
      ...basePutBody,
      gpsBbox: { north: '37.7', south: '37.8', east: '-122.3', west: '-122.5' },
    });
    expect(resp.status).toBe(422);
  });

  test('persists an uploaded track on the survey record', async () => {
    const resp = await callPut(DID, {
      ...basePutBody,
      track: { gpx: GPX_BLOB, source: 'uploaded' },
    });
    expect(resp.status).toBe(200);
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      'bio.cuanto.survey',
      RKEY,
      expect.objectContaining({
        track: expect.objectContaining({ source: 'uploaded' }),
      }),
    );
  });

  test('preserves an existing track when track is omitted', async () => {
    const existingTrack = { gpx: GPX_BLOB, source: 'device' };
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue({
      ...FAKE_SURVEY,
      record: { ...FAKE_SURVEY.record, track: existingTrack },
    } as never);
    const resp = await callPut(DID, basePutBody);
    expect(resp.status).toBe(200);
    expect(putRecord).toHaveBeenCalledWith(
      DID,
      'bio.cuanto.survey',
      RKEY,
      expect.objectContaining({
        track: expect.objectContaining({ source: 'device' }),
      }),
    );
  });

  test('removes the track when track is null', async () => {
    const existingTrack = { gpx: GPX_BLOB, source: 'device' };
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue({
      ...FAKE_SURVEY,
      record: { ...FAKE_SURVEY.record, track: existingTrack },
    } as never);
    const resp = await callPut(DID, { ...basePutBody, track: null });
    expect(resp.status).toBe(200);
    const recordArg = vi
      .mocked(putRecord)
      .mock.calls.find((c) => c[1] === 'bio.cuanto.survey')?.[3] as {
      track?: unknown;
    };
    expect(recordArg.track).toBeUndefined();
  });
});

describe('PUT /api/surveys/[handle]/[rkey] — occurrence metadata', () => {
  const GPS_BBOX = { north: '38', south: '36', east: '-122', west: '-124' };

  function occurrenceRecordFromPutRecord(): Record<string, unknown> {
    return vi
      .mocked(putRecord)
      .mock.calls.find(
        (c) => c[1] === 'bio.lexicons.temp.v0-1.occurrence',
      )?.[3] as Record<string, unknown>;
  }

  test('fills blank metadata on an existing occurrence from the survey', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY_WITH_OCC as never,
    );
    const body = {
      ...basePutBody,
      eventDate: '2026-05-01T10:00:00.000Z',
      gpsBbox: GPS_BBOX,
      occurrences: [
        { atUri: OCC_URI, surveyTargetUri: TARGET_URI, organismQuantity: '3' },
      ],
    };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    const occRecord = occurrenceRecordFromPutRecord();
    expect(occRecord).toBeDefined();
    expect(occRecord.eventDate).toBe('2026-05-01');
    expect(occRecord.decimalLatitude).toBe('37.0000000');
    expect(occRecord.decimalLongitude).toBe('-123.0000000');
    expect(typeof occRecord.coordinateUncertaintyInMeters).toBe('number');
  });

  test('never clobbers metadata already on an occurrence', async () => {
    const surveyWithOccMeta = {
      ...FAKE_SURVEY,
      occurrences: [
        {
          atUri: OCC_URI,
          record: {
            $type: 'bio.lexicons.temp.v0-1.occurrence',
            eventID: SURVEY_URI,
            surveyTargetID: TARGET_URI,
            eventDate: '1999-01-01',
            decimalLatitude: '1.1111111',
            decimalLongitude: '2.2222222',
            coordinateUncertaintyInMeters: 42,
            organismQuantity: '3',
            organismQuantityType: 'individuals',
          },
          identification: undefined,
        },
      ],
    };
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      surveyWithOccMeta as never,
    );
    const body = {
      ...basePutBody,
      eventDate: '2026-05-01T10:00:00.000Z',
      gpsBbox: GPS_BBOX,
      occurrences: [
        { atUri: OCC_URI, surveyTargetUri: TARGET_URI, organismQuantity: '3' },
      ],
    };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    const occRecord = occurrenceRecordFromPutRecord();
    expect(occRecord).toBeDefined();
    expect(occRecord.eventDate).toBe('1999-01-01');
    expect(occRecord.decimalLatitude).toBe('1.1111111');
    expect(occRecord.decimalLongitude).toBe('2.2222222');
    expect(occRecord.coordinateUncertaintyInMeters).toBe(42);
  });

  test('fills blank metadata on an existing incidental from the survey', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY_WITH_INCIDENTAL as never,
    );
    const body = {
      ...basePutBody,
      eventDate: '2026-05-01T10:00:00.000Z',
      gpsBbox: GPS_BBOX,
      incidentals: [
        {
          atUri: INC_URI,
          taxonID: 'https://www.inaturalist.org/taxa/47126',
          scientificName: 'Quercus agrifolia',
          taxonRank: 'species',
          organismQuantity: '1',
        },
      ],
    };
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    const occRecord = occurrenceRecordFromPutRecord();
    expect(occRecord).toBeDefined();
    expect(occRecord.eventDate).toBe('2026-05-01');
    expect(occRecord.decimalLatitude).toBe('37.0000000');
    expect(occRecord.decimalLongitude).toBe('-123.0000000');
    expect(typeof occRecord.coordinateUncertaintyInMeters).toBe('number');
  });
});

describe('PUT /api/surveys/[handle]/[rkey] — eventDate validation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-02T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('returns 422 when eventDate is a future date', async () => {
    const resp = await callPut(DID, {
      ...basePutBody,
      eventDate: '2026-06-03',
    });
    expect(resp.status).toBe(422);
  });

  test('returns 422 when eventDate is a future month (YYYY-MM)', async () => {
    const resp = await callPut(DID, { ...basePutBody, eventDate: '2026-07' });
    expect(resp.status).toBe(422);
  });

  test('returns 422 when eventDate is a future year (YYYY)', async () => {
    const resp = await callPut(DID, { ...basePutBody, eventDate: '2027' });
    expect(resp.status).toBe(422);
  });

  test('returns 200 when eventDate is today', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey)
      .mockResolvedValueOnce(FAKE_SURVEY as never)
      .mockResolvedValueOnce(FAKE_SURVEY as never);
    const resp = await callPut(DID, {
      ...basePutBody,
      eventDate: '2026-06-02',
    });
    expect(resp.status).toBe(200);
  });
});

describe('GET /api/surveys/[handle]/[rkey]', () => {
  test('returns 401 when not authenticated', async () => {
    const req = makeRequest('GET');
    let resp: Response;
    try {
      resp = await GET({
        request: req,
        locals: makeLocals(null),
        params: { handle: HANDLE, rkey: RKEY },
      } as Parameters<typeof GET>[0]);
    } catch (e) {
      if (isHttpError(e)) {
        resp = new Response(null, { status: e.status });
      } else {
        throw e;
      }
    }
    expect(resp?.status).toBe(401);
  });
});

describe('PUT /api/surveys/[handle]/[rkey] — occurrence media', () => {
  const MEDIA_URI = `at://${DID}/bio.lexicons.temp.v0-1.media/m1`;
  const REF = { uri: MEDIA_URI, cid: FAKE_CID };
  const image = {
    $type: 'blob',
    ref: { $link: FAKE_CID },
    mimeType: 'image/jpeg',
    size: 1000,
  };
  const SURVEY_WITH_MEDIA = {
    ...FAKE_SURVEY_WITH_OCC,
    occurrences: [
      {
        ...FAKE_SURVEY_WITH_OCC.occurrences[0],
        record: {
          ...FAKE_SURVEY_WITH_OCC.occurrences[0].record,
          media: [REF],
        },
      },
    ],
  };
  const baseOcc = {
    atUri: OCC_URI,
    surveyTargetUri: TARGET_URI,
    organismQuantity: '4',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      SURVEY_WITH_MEDIA as never,
    );
    vi.mocked(getSurveyOwnerDid).mockResolvedValue(DID);
    vi.mocked(putRecord).mockImplementation(async (did, collection, rkey) => ({
      uri: `at://${did}/${collection}/${rkey}`,
      cid: FAKE_CID,
    }));
  });

  function occurrenceRecord(rkey = 'occ1') {
    const call = vi
      .mocked(putRecord)
      .mock.calls.find(
        ([, c, r]) => String(c).endsWith('.occurrence') && r === rkey,
      );
    return call?.[3] as { media?: unknown[] } | undefined;
  }

  test('preserves media when the payload does not mention it', async () => {
    const resp = await callPut(DID, { ...basePutBody, occurrences: [baseOcc] });
    expect(resp.status).toBe(200);
    expect(occurrenceRecord()?.media).toEqual([REF]);
    expect(deleteRecord).not.toHaveBeenCalled();
  });

  test('treats a null media list like an omitted one', async () => {
    const resp = await callPut(DID, {
      ...basePutBody,
      occurrences: [{ ...baseOcc, media: null }],
    });
    expect(resp.status).toBe(200);
    expect(occurrenceRecord()?.media).toEqual([REF]);
    expect(deleteRecord).not.toHaveBeenCalled();
  });

  test('a kept photo keeps the CID the occurrence already names', async () => {
    await callPut(DID, {
      ...basePutBody,
      occurrences: [{ ...baseOcc, media: [{ ...REF, cid: 'stale' }] }],
    });
    expect(occurrenceRecord()?.media).toEqual([REF]);
  });

  test('appends a new photo, writing its record first', async () => {
    await callPut(DID, {
      ...basePutBody,
      occurrences: [{ ...baseOcc, media: [REF, { localId: 'new', image }] }],
    });
    const media = occurrenceRecord()?.media as { uri: string }[];
    expect(media).toHaveLength(2);
    expect(media[0]).toEqual(REF);
    expect(media[1].uri).toContain('.media/');
    const collections = vi.mocked(putRecord).mock.calls.map(([, c]) => c);
    expect(
      collections.findIndex((c) => String(c).endsWith('.media')),
    ).toBeLessThan(
      collections.findIndex((c) => String(c).endsWith('.occurrence')),
    );
  });

  test('deletes a removed photo after the occurrence stops naming it', async () => {
    await callPut(DID, {
      ...basePutBody,
      occurrences: [{ ...baseOcc, media: [] }],
    });
    expect(occurrenceRecord()?.media).toBeUndefined();
    expect(deleteRecord).toHaveBeenCalledWith(MEDIA_URI);
    const putOrder = vi.mocked(putRecord).mock.invocationCallOrder.at(-1) ?? 0;
    expect(vi.mocked(deleteRecord).mock.invocationCallOrder[0]).toBeGreaterThan(
      putOrder,
    );
  });

  test('refuses to attach a media ref the occurrence does not already have', async () => {
    const resp = await callPut(DID, {
      ...basePutBody,
      occurrences: [
        {
          ...baseOcc,
          media: [
            {
              uri: 'at://did:other/bio.lexicons.temp.v0-1.media/x',
              cid: FAKE_CID,
            },
          ],
        },
      ],
    });
    expect(resp.status).toBe(422);
  });

  test('a retried PUT reuses the keys of a new occurrence and its photo', async () => {
    const body = {
      ...basePutBody,
      occurrences: [
        baseOcc,
        {
          surveyTargetUri: TARGET_URI,
          organismQuantity: '1',
          localId: 'occ-local',
          media: [{ localId: 'photo-local', image }],
        },
      ],
    };
    await callPut(DID, body);
    await callPut(DID, body);

    const keys = (suffix: string) =>
      vi
        .mocked(putRecord)
        .mock.calls.filter(
          ([, c, r]) => String(c).endsWith(suffix) && r !== 'occ1',
        )
        .map(([, , r]) => r);
    expect(keys('.occurrence').length).toBeGreaterThan(1);
    expect(new Set(keys('.occurrence')).size).toBe(1);
    expect(keys('.media')).toHaveLength(2);
    expect(new Set(keys('.media')).size).toBe(1);
  });

  test('a new occurrence can carry photos', async () => {
    await callPut(DID, {
      ...basePutBody,
      occurrences: [
        baseOcc,
        {
          surveyTargetUri: TARGET_URI,
          organismQuantity: '1',
          media: [{ localId: 'new', image }],
        },
      ],
    });
    const created = vi
      .mocked(putRecord)
      .mock.calls.filter(
        ([, c, r]) => String(c).endsWith('.occurrence') && r !== 'occ1',
      );
    expect(created).toHaveLength(1);
    expect((created[0][3] as { media: unknown[] }).media).toHaveLength(1);
  });

  test('deleting an occurrence also deletes its media, after the occurrence', async () => {
    await callPut(DID, {
      ...basePutBody,
      occurrences: [],
      deletedOccurrenceUris: [OCC_URI],
    });
    expect(vi.mocked(deleteRecord).mock.calls.map(([u]) => u)).toEqual([
      OCC_URI,
      MEDIA_URI,
    ]);
  });

  test('never deletes media in another repo', async () => {
    const foreign = {
      uri: 'at://did:other/bio.lexicons.temp.v0-1.media/x',
      cid: FAKE_CID,
    };
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue({
      ...SURVEY_WITH_MEDIA,
      occurrences: [
        {
          ...SURVEY_WITH_MEDIA.occurrences[0],
          record: {
            ...SURVEY_WITH_MEDIA.occurrences[0].record,
            media: [foreign],
          },
        },
      ],
    } as never);
    await callPut(DID, {
      ...basePutBody,
      occurrences: [],
      deletedOccurrenceUris: [OCC_URI],
    });
    expect(vi.mocked(deleteRecord).mock.calls.map(([u]) => u)).toEqual([
      OCC_URI,
    ]);
  });

  test('deleting a survey with its occurrences deletes their media', async () => {
    vi.mocked(getOccurrencesForSurveys).mockResolvedValue([
      { at_uri: OCC_URI },
    ] as never);
    vi.mocked(deleteOccurrencesBySurveyUri).mockResolvedValue([
      { at_uri: OCC_URI },
    ] as never);
    await callDelete(DID);
    expect(vi.mocked(deleteRecord).mock.calls.map(([u]) => u)).toContain(
      MEDIA_URI,
    );
  });

  test('deleting a survey but keeping occurrences keeps their media', async () => {
    vi.mocked(getOccurrencesForSurveys).mockResolvedValue([
      { at_uri: OCC_URI },
    ] as never);
    await callDelete(DID, 'deleteOccurrences=false');
    expect(vi.mocked(deleteRecord).mock.calls.map(([u]) => u)).not.toContain(
      MEDIA_URI,
    );
  });
});
