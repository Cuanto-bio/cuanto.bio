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
  getIdentificationUrisByOccurrenceUris: vi.fn().mockResolvedValue(new Map()),
  insertIdentification: vi.fn(),
}));

vi.mock('$lib/server/db/media', () => ({
  insertMedia: vi.fn(),
  deleteMediaByAtUri: vi.fn(),
}));

vi.mock('$lib/server/db/remarks', () => ({
  insertRemark: vi.fn(),
  deleteRemarkByAtUri: vi.fn(),
}));

vi.mock('$lib/server/db/users', () => ({
  getDefaultRemarkLicense: vi.fn().mockResolvedValue(null),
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
import {
  deleteIdentificationsByOccurrenceUris,
  getIdentificationUrisByOccurrenceUris,
  insertIdentification,
} from '$lib/server/db/identifications';
import { deleteMediaByAtUri, insertMedia } from '$lib/server/db/media';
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
import {
  applyWrites,
  deleteRecord,
  fetchAtRecord,
  PdsSessionExpiredError,
  type RepoWrite,
} from '$lib/server/pds';
import { recordCid } from '$lib/server/record-cid';
import { DELETE, GET, PUT } from './+server';

const FAKE_CID = 'bafyreids4hmf6hmplkmcvjn57gqxq3gj2lspkutktkj4w53hnnqavtcr34';
const DID = 'did:test:surveys-edit-spec';
const HANDLE = 'testuser';
const RKEY = 'survey1';
const SURVEY_NSID = 'bio.cuanto.survey';
const OCC_NSID = 'bio.lexicons.temp.v0-1.occurrence';
const IDENT_NSID = 'bio.lexicons.temp.v0-1.identification';
const MEDIA_NSID = 'bio.lexicons.temp.v0-1.media';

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

function deletedUris() {
  return writes()
    .filter((w) => w.action === 'delete')
    .map((w) => `at://${DID}/${w.collection}/${w.rkey}`);
}

function surveyRecord() {
  return putsTo(SURVEY_NSID)[0]?.record as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSurveyOwnerDid).mockResolvedValue(DID);
  vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
    FAKE_SURVEY as never,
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
  vi.mocked(insertSurvey).mockResolvedValue(undefined);
  vi.mocked(getOccurrencesForSurveys).mockResolvedValue([]);
  vi.mocked(deleteOccurrencesBySurveyUri).mockResolvedValue([]);
  vi.mocked(deleteIdentificationsByOccurrenceUris).mockResolvedValue([]);
  vi.mocked(getIdentificationUrisByOccurrenceUris).mockResolvedValue(new Map());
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

  // https://tangled.org/cuanto.bio/cuanto.bio/issues/121
  describe('detached occurrences', () => {
    const DETACHED_URI = `at://${DID}/${OCC_NSID}/detached1`;
    const DETACHED_IDENT_URI = `at://${DID}/${IDENT_NSID}/ident2`;

    beforeEach(() => {
      // Still indexed under the survey, so its row goes with it, but left
      // out of survey.occurrences and getOccurrencesForSurveys.
      vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue({
        ...FAKE_SURVEY,
        detachedOccurrences: [
          {
            atUri: DETACHED_URI,
            record: { $type: OCC_NSID },
            detachment: {
              reason: 'event_id_removed',
              eventID: SURVEY_URI,
              detectedAt: '2026-11-09T00:00:00.000Z',
            },
          },
        ],
      } as never);
      vi.mocked(deleteIdentificationsByOccurrenceUris).mockImplementation(
        async (uris) =>
          uris.includes(DETACHED_URI) ? [{ at_uri: DETACHED_IDENT_URI }] : [],
      );
      vi.mocked(deleteOccurrencesBySurveyUri).mockResolvedValue([
        { at_uri: DETACHED_URI },
      ]);
    });

    test('clears their local identifications so the rows can go', async () => {
      const resp = await callDelete(DID, 'deleteOccurrences=false');
      expect(resp.status).toBe(204);
      expect(deleteIdentificationsByOccurrenceUris).toHaveBeenCalledWith(
        expect.arrayContaining([DETACHED_URI]),
      );
      expect(deleteRecord).not.toHaveBeenCalledWith(DETACHED_IDENT_URI);
    });

    test('never deletes their records from the PDS', async () => {
      const resp = await callDelete(DID);
      expect(resp.status).toBe(204);
      expect(deleteIdentificationsByOccurrenceUris).toHaveBeenCalledWith(
        expect.arrayContaining([DETACHED_URI]),
      );
      expect(deleteRecord).not.toHaveBeenCalledWith(DETACHED_URI);
      expect(deleteRecord).not.toHaveBeenCalledWith(DETACHED_IDENT_URI);
    });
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
    expect(applyWrites).not.toHaveBeenCalled();
  });

  test('updates the survey record in place', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY as never,
    );
    const resp = await callPut(DID, { ...basePutBody, eventDurationValue: 60 });
    expect(resp.status).toBe(200);
    expect(putsTo(SURVEY_NSID)).toEqual([
      {
        action: 'update',
        collection: SURVEY_NSID,
        rkey: RKEY,
        record: expect.objectContaining({ eventDurationValue: 60 }),
      },
    ]);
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
    expect(putsTo(OCC_NSID)).toEqual([
      {
        action: 'update',
        collection: OCC_NSID,
        rkey: 'occ1',
        record: expect.objectContaining({ organismQuantity: '5' }),
      },
    ]);
    expect(insertOccurrence).toHaveBeenCalled();
  });

  // An occurrence's taxon can have been changed outside cuanto and kept by
  // its owner; a survey edit that leaves its target alone mustn't overwrite it
  // (https://tangled.org/cuanto.bio/cuanto.bio/issues/122).
  describe("an existing occurrence's accepted taxon", () => {
    const SURVEY_TARGET_URI = `at://${DID}/bio.cuanto.surveyTarget/target1`;
    const TARGET_TAXON = 'https://www.inaturalist.org/taxa/1';
    const KEPT_TAXON = 'https://www.inaturalist.org/taxa/2';

    function surveyWithOcc(fields: Record<string, unknown>) {
      return {
        ...FAKE_SURVEY_WITH_OCC,
        occurrences: [
          {
            ...FAKE_SURVEY_WITH_OCC.occurrences[0],
            record: {
              ...FAKE_SURVEY_WITH_OCC.occurrences[0].record,
              surveyTargetID: SURVEY_TARGET_URI,
              ...fields,
            },
          },
        ],
      };
    }

    async function editCount(surveyTargetUri = TARGET_URI) {
      const resp = await callPut(DID, {
        ...basePutBody,
        occurrences: [
          {
            atUri: OCC_URI,
            surveyTargetUri,
            taxonID: TARGET_TAXON,
            organismQuantity: '5',
          },
        ],
      });
      expect(resp.status).toBe(200);
      return putsTo(OCC_NSID)[0].record as Record<string, unknown>;
    }

    test('is kept when its target is unchanged', async () => {
      vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
        surveyWithOcc({ taxonID: KEPT_TAXON }) as never,
      );
      expect((await editCount()).taxonID).toBe(KEPT_TAXON);
    });

    test('stays absent when its target is unchanged', async () => {
      vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
        surveyWithOcc({}) as never,
      );
      expect(await editCount()).not.toHaveProperty('taxonID');
    });

    test("takes the new target's taxon when its target changes", async () => {
      vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
        surveyWithOcc({ taxonID: KEPT_TAXON }) as never,
      );
      const record = await editCount(
        `at://${DID}/bio.cuanto.protocolTarget/target2`,
      );
      expect(record.taxonID).toBe(TARGET_TAXON);
    });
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
    expect(deletedUris()).not.toContain(OCC_URI);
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
    expect(deletedUris()).toContain(OCC_URI);
  });

  test("deletes a deleted occurrence's identifications in the same batch", async () => {
    const identUri = `at://${DID}/${IDENT_NSID}/occ1`;
    const foreignIdent = `at://did:test:other/${IDENT_NSID}/x`;
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY_WITH_OCC as never,
    );
    vi.mocked(getIdentificationUrisByOccurrenceUris).mockResolvedValue(
      new Map([[OCC_URI, [identUri, foreignIdent]]]),
    );
    const resp = await callPut(DID, {
      ...basePutBody,
      deletedOccurrenceUris: [OCC_URI],
    });
    expect(resp.status).toBe(200);
    expect(getIdentificationUrisByOccurrenceUris).toHaveBeenCalledWith([
      OCC_URI,
    ]);
    expect(applyWrites).toHaveBeenCalledOnce();
    // Another user's identification is theirs to delete; only its index row
    // goes, with the occurrence's.
    expect(deletedUris()).toEqual([OCC_URI, identUri]);
    expect(deleteIdentificationsByOccurrenceUris).toHaveBeenCalledWith([
      OCC_URI,
    ]);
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
    expect(deletedUris()).toEqual([]);
  });

  test('creates new occurrence for target with count when no prior occurrence', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY as never,
    );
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
    // At an rkey chosen here, so the occurrence's AT-URI is known before the
    // write and its remark can name it (#74).
    expect(putsTo(OCC_NSID)).toEqual([
      {
        action: 'create',
        collection: OCC_NSID,
        rkey: expect.any(String),
        record: expect.objectContaining({
          eventID: SURVEY_URI,
          surveyTargetID: `at://${DID}/bio.cuanto.surveyTarget/target1`,
          organismQuantity: '2',
        }),
      },
    ]);
    // An empty scope → no identification.
    expect(putsTo(IDENT_NSID)).toEqual([]);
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
    const [occ] = putsTo(OCC_NSID);
    expect(occ.rkey).toBeTruthy();
    // Identification reuses the occurrence's rkey (#13).
    const [ident] = putsTo(IDENT_NSID);
    expect(ident).toMatchObject({
      action: 'create',
      rkey: occ.rkey,
      record: expect.objectContaining({ scientificName: 'Quercus agrifolia' }),
    });
    expect(occ.record).toMatchObject({
      acceptedIdentificationID: {
        uri: `at://${DID}/${IDENT_NSID}/${occ.rkey}`,
        cid: await recordCid(IDENT_NSID, ident.record),
      },
    });
    expect(insertIdentification).toHaveBeenCalledOnce();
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
    expect(deletedUris()).not.toContain(INC_URI);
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
    expect(deletedUris()).toContain(INC_URI);
  });

  test('creates new incidental occurrence with identification', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY as never,
    );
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
    const [occ] = putsTo(OCC_NSID);
    expect(occ).toMatchObject({
      action: 'create',
      record: expect.objectContaining({
        eventID: SURVEY_URI,
        taxonID: 'https://www.inaturalist.org/taxa/47126',
        organismQuantity: '1',
        acceptedIdentificationID: expect.anything(),
      }),
    });
    expect(putsTo(IDENT_NSID)).toEqual([
      {
        action: 'create',
        collection: IDENT_NSID,
        rkey: occ.rkey,
        record: expect.objectContaining({
          scientificName: 'Quercus agrifolia',
          vernacularName: 'Coast Live Oak',
        }),
      },
    ]);
    // Written once, already naming its identification.
    expect(insertOccurrence).toHaveBeenCalledOnce();
  });

  test('preserves original createdAt in updated survey record', async () => {
    const resp = await callPut(DID, basePutBody);
    expect(resp.status).toBe(200);
    expect(surveyRecord()).toEqual(
      expect.objectContaining({ createdAt: FAKE_SURVEY.record.createdAt }),
    );
  });
});

describe('PUT /api/surveys/[handle]/[rkey] — atomic save (#116)', () => {
  const MEDIA_URI = `at://${DID}/${MEDIA_NSID}/m1`;
  const image = {
    $type: 'blob',
    ref: { $link: FAKE_CID },
    mimeType: 'image/jpeg',
    size: 1000,
  };
  const SURVEY = {
    ...FAKE_SURVEY,
    occurrences: [
      {
        ...FAKE_SURVEY_WITH_OCC.occurrences[0],
        record: {
          ...FAKE_SURVEY_WITH_OCC.occurrences[0].record,
          media: [{ uri: MEDIA_URI, cid: FAKE_CID }],
        },
      },
      ...FAKE_SURVEY_WITH_INCIDENTAL.occurrences,
    ],
  };
  const body = {
    ...basePutBody,
    eventRemark: { body: 'Windy.' },
    occurrences: [
      {
        atUri: OCC_URI,
        surveyTargetUri: TARGET_URI,
        organismQuantity: '4',
        media: [],
      },
      {
        surveyTargetUri: TARGET_URI,
        organismQuantity: '1',
        localId: 'new-occ',
        media: [{ localId: 'p1', image }],
      },
    ],
    deletedIncidentalUris: [INC_URI],
  };

  beforeEach(() => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      SURVEY as never,
    );
  });

  test('sends every write and delete of the edit in one applyWrites call', async () => {
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    expect(applyWrites).toHaveBeenCalledOnce();
    expect(vi.mocked(applyWrites).mock.calls[0][0]).toBe(DID);
    expect(writes().map((w) => `${w.action} ${w.collection}`)).toEqual([
      'create bio.lexicons.temp.v0-1.remark',
      `create ${MEDIA_NSID}`,
      `update ${SURVEY_NSID}`,
      `update ${OCC_NSID}`,
      `create ${OCC_NSID}`,
      `delete ${OCC_NSID}`,
      `delete ${MEDIA_NSID}`,
    ]);
  });

  test('indexes nothing and deletes nothing locally when the batch fails', async () => {
    vi.mocked(applyWrites).mockRejectedValue(new Error('PDS down'));
    await expect(callPut(DID, body)).rejects.toThrow('PDS down');

    expect(insertSurvey).not.toHaveBeenCalled();
    expect(insertOccurrence).not.toHaveBeenCalled();
    expect(insertMedia).not.toHaveBeenCalled();
    expect(deleteOccurrenceByAtUri).not.toHaveBeenCalled();
    expect(deleteMediaByAtUri).not.toHaveBeenCalled();
    expect(deleteRecord).not.toHaveBeenCalled();
  });

  test('maps a dead session on the commit to the sign-in prompt', async () => {
    vi.mocked(applyWrites).mockRejectedValue(new PdsSessionExpiredError());
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(401);
    expect(insertSurvey).not.toHaveBeenCalled();
  });

  test('retries a save whose earlier attempt landed but whose response was lost', async () => {
    // The new occurrence and photo the first attempt wrote are there; the
    // deleted incidental and photo are gone.
    vi.mocked(applyWrites).mockRejectedValueOnce(
      new Error('There is already a value at key'),
    );
    vi.mocked(fetchAtRecord).mockImplementation(async (uri) =>
      uri.endsWith('/inc1') || uri === MEDIA_URI
        ? null
        : { uri, cid: FAKE_CID, value: {} },
    );
    const resp = await callPut(DID, body);
    expect(resp.status).toBe(200);
    expect(applyWrites).toHaveBeenCalledTimes(2);
    const retried = vi.mocked(applyWrites).mock.calls[1][1];
    expect(retried.map((w) => w.action)).toEqual([
      'update',
      'update',
      'update',
      'update',
      'update',
    ]);
    // A delete of a record already gone needs no PDS write, but the index
    // still catches up.
    expect(deleteOccurrenceByAtUri).toHaveBeenCalledWith(INC_URI);
    expect(deleteMediaByAtUri).toHaveBeenCalledWith(MEDIA_URI);
  });
});

// indigo's tap rejects an update whose CID equals the record's previous one,
// and drops the whole commit with it, so a record created in the same save
// never reaches a Tap-based indexer
// (https://tangled.org/cuanto.bio/cuanto.bio/issues/120).
describe('PUT /api/surveys/[handle]/[rkey] — unchanged records', () => {
  const REMARK_NSID = 'bio.lexicons.temp.v0-1.remark';
  const body = {
    ...basePutBody,
    eventRemark: { body: 'Windy.' },
    occurrences: [
      {
        atUri: OCC_URI,
        surveyTargetUri: TARGET_URI,
        organismQuantity: '4',
        remark: { body: 'Under the bridge.' },
      },
    ],
    incidentals: [
      {
        atUri: INC_URI,
        taxonID: 'https://www.inaturalist.org/taxa/47126',
        scientificName: 'Quercus agrifolia',
        organismQuantity: '2',
      },
    ],
  };

  // The survey as the index has it after `body` was saved once.
  async function savedOnce() {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue({
      ...FAKE_SURVEY,
      occurrences: [
        FAKE_SURVEY_WITH_OCC.occurrences[0],
        FAKE_SURVEY_WITH_INCIDENTAL.occurrences[0],
      ],
    } as never);
    expect((await callPut(DID, body)).status).toBe(200);
    const record = (collection: string, rkey: string) =>
      putsTo(collection).find((w) => w.rkey === rkey)?.record as Record<
        string,
        // biome-ignore lint/suspicious/noExplicitAny: test fixture
        any
      >;
    const remark = (rkey: string) => {
      const r = record(REMARK_NSID, rkey);
      return {
        atUri: `at://${DID}/${REMARK_NSID}/${rkey}`,
        body: r.body,
        license: r.license,
      };
    };
    const saved = {
      ...FAKE_SURVEY,
      record: record(SURVEY_NSID, RKEY),
      eventRemark: remark(RKEY),
      occurrences: [
        {
          atUri: OCC_URI,
          record: record(OCC_NSID, 'occ1'),
          remark: remark('occ1'),
        },
        { atUri: INC_URI, record: record(OCC_NSID, 'inc1') },
      ],
    };
    vi.mocked(applyWrites).mockClear();
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(saved as never);
  }

  test('a save that changes nothing writes nothing', async () => {
    await savedOnce();

    const resp = await callPut(DID, body);

    expect(resp.status).toBe(200);
    expect(applyWrites).not.toHaveBeenCalled();
  });

  test('a save that adds an occurrence writes only the new occurrence', async () => {
    await savedOnce();

    const resp = await callPut(DID, {
      ...body,
      occurrences: [
        ...body.occurrences,
        {
          surveyTargetUri: TARGET_URI,
          organismQuantity: '1',
          localId: 'new-occ',
        },
      ],
    });

    expect(resp.status).toBe(200);
    expect(writes().map((w) => `${w.action} ${w.collection}`)).toEqual([
      `create ${OCC_NSID}`,
    ]);
  });

  test('still writes a record that changed', async () => {
    await savedOnce();

    const resp = await callPut(DID, {
      ...body,
      eventDurationValue: 90,
      eventRemark: { body: 'Calm.' },
    });

    expect(resp.status).toBe(200);
    expect(
      writes().map((w) => `${w.action} ${w.collection}/${w.rkey}`),
    ).toEqual([
      `update ${REMARK_NSID}/${RKEY}`,
      `update ${SURVEY_NSID}/${RKEY}`,
    ]);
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
    expect(surveyRecord()).toEqual(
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
    expect(surveyRecord()).toEqual(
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
    expect(surveyRecord()).toEqual(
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
    expect(surveyRecord().track).toBeUndefined();
  });
});

describe('PUT /api/surveys/[handle]/[rkey] — occurrence metadata', () => {
  const GPS_BBOX = { north: '38', south: '36', east: '-122', west: '-124' };

  function occurrenceRecordWritten(): Record<string, unknown> {
    return putsTo(OCC_NSID)[0]?.record as Record<string, unknown>;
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
    const occRecord = occurrenceRecordWritten();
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
    const occRecord = occurrenceRecordWritten();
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
    expect(putsTo(OCC_NSID)[0]).toMatchObject({
      action: 'update',
      rkey: 'inc1',
    });
    const occRecord = occurrenceRecordWritten();
    expect(occRecord).toBeDefined();
    expect(occRecord.eventDate).toBe('2026-05-01');
    expect(occRecord.decimalLatitude).toBe('37.0000000');
    expect(occRecord.decimalLongitude).toBe('-123.0000000');
    expect(typeof occRecord.coordinateUncertaintyInMeters).toBe('number');
  });
});

describe('PUT /api/surveys/[handle]/[rkey] — photo metadata (#112)', () => {
  const photoMetadata = {
    eventDate: '2026-04-30T09:41:07-07:00',
    decimalLatitude: '37.8715000',
    decimalLongitude: '-122.2730000',
    coordinateUncertaintyInMeters: 5,
  };

  function occurrenceRecordWritten(): Record<string, unknown> {
    return putsTo(OCC_NSID)[0]?.record as Record<string, unknown>;
  }

  test('a photo just documenting an existing occurrence sets its metadata', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue({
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
    } as never);
    const resp = await callPut(DID, {
      ...basePutBody,
      occurrences: [
        {
          atUri: OCC_URI,
          surveyTargetUri: TARGET_URI,
          organismQuantity: '3',
          photoMetadata,
        },
      ],
    });
    expect(resp.status).toBe(200);
    expect(occurrenceRecordWritten()).toMatchObject(photoMetadata);
  });

  test('a new occurrence gets its photo metadata', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY as never,
    );
    const resp = await callPut(DID, {
      ...basePutBody,
      occurrences: [
        {
          localId: 'carved-1',
          surveyTargetUri: TARGET_URI,
          organismQuantity: '1',
          photoMetadata,
        },
      ],
    });
    expect(resp.status).toBe(200);
    expect(occurrenceRecordWritten()).toMatchObject(photoMetadata);
  });

  test('rejects malformed photo metadata', async () => {
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      FAKE_SURVEY as never,
    );
    const resp = await callPut(DID, {
      ...basePutBody,
      occurrences: [
        {
          localId: 'carved-1',
          surveyTargetUri: TARGET_URI,
          organismQuantity: '1',
          photoMetadata: { coordinateUncertaintyInMeters: -3 },
        },
      ],
    });
    expect(resp.status).toBe(422);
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
    vi.mocked(getSurveyDetailByHandleAndRkey).mockResolvedValue(
      SURVEY_WITH_MEDIA as never,
    );
  });

  function occurrenceRecord(rkey = 'occ1') {
    return putsTo(OCC_NSID).find((w) => w.rkey === rkey)?.record as
      | { media?: unknown[] }
      | undefined;
  }

  test('preserves media when the payload does not mention it', async () => {
    const resp = await callPut(DID, { ...basePutBody, occurrences: [baseOcc] });
    expect(resp.status).toBe(200);
    expect(occurrenceRecord()?.media).toEqual([REF]);
    expect(deletedUris()).toEqual([]);
  });

  test('treats a null media list like an omitted one', async () => {
    const resp = await callPut(DID, {
      ...basePutBody,
      occurrences: [{ ...baseOcc, media: null }],
    });
    expect(resp.status).toBe(200);
    expect(occurrenceRecord()?.media).toEqual([REF]);
    expect(deletedUris()).toEqual([]);
  });

  test('a kept photo keeps the CID the occurrence already names', async () => {
    await callPut(DID, {
      ...basePutBody,
      occurrences: [{ ...baseOcc, media: [{ ...REF, cid: 'stale' }] }],
    });
    expect(occurrenceRecord()?.media).toEqual([REF]);
  });

  test('appends a new photo, writing its record ahead of the occurrence', async () => {
    await callPut(DID, {
      ...basePutBody,
      occurrences: [{ ...baseOcc, media: [REF, { localId: 'new', image }] }],
    });
    const media = occurrenceRecord()?.media as { uri: string; cid: string }[];
    expect(media).toHaveLength(2);
    expect(media[0]).toEqual(REF);
    const [created] = putsTo(MEDIA_NSID);
    expect(media[1]).toEqual({
      uri: `at://${DID}/${MEDIA_NSID}/${created.rkey}`,
      cid: await recordCid(MEDIA_NSID, created.record),
    });
    const collections = writes().map((w) => w.collection);
    expect(collections.indexOf(MEDIA_NSID)).toBeLessThan(
      collections.indexOf(OCC_NSID),
    );
  });

  test('deletes a removed photo in the same batch, after the occurrence stops naming it', async () => {
    await callPut(DID, {
      ...basePutBody,
      occurrences: [{ ...baseOcc, media: [] }],
    });
    expect(occurrenceRecord()?.media).toBeUndefined();
    expect(applyWrites).toHaveBeenCalledOnce();
    const all = writes();
    const occAt = all.findIndex((w) => w.collection === OCC_NSID);
    const deleteAt = all.findIndex(
      (w) => w.action === 'delete' && w.collection === MEDIA_NSID,
    );
    expect(deleteAt).toBeGreaterThan(occAt);
    expect(deletedUris()).toEqual([MEDIA_URI]);
    expect(deleteMediaByAtUri).toHaveBeenCalledWith(MEDIA_URI);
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
    expect(applyWrites).not.toHaveBeenCalled();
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

    const keys = (collection: string) =>
      putsTo(collection)
        .filter((w) => w.rkey !== 'occ1')
        .map((w) => w.rkey);
    expect(keys(OCC_NSID)).toHaveLength(2);
    expect(new Set(keys(OCC_NSID)).size).toBe(1);
    expect(keys(MEDIA_NSID)).toHaveLength(2);
    expect(new Set(keys(MEDIA_NSID)).size).toBe(1);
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
    const created = putsTo(OCC_NSID).filter((w) => w.rkey !== 'occ1');
    expect(created).toHaveLength(1);
    expect((created[0].record as { media: unknown[] }).media).toHaveLength(1);
  });

  test('deleting an occurrence also deletes its media, after the occurrence', async () => {
    await callPut(DID, {
      ...basePutBody,
      occurrences: [],
      deletedOccurrenceUris: [OCC_URI],
    });
    expect(deletedUris()).toEqual([OCC_URI, MEDIA_URI]);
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
    expect(deletedUris()).toEqual([OCC_URI]);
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
