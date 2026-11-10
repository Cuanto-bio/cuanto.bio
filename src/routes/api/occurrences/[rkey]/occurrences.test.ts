import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/db/occurrences', () => ({
  getOccurrenceByRkeyAndDid: vi.fn(),
  updateOccurrenceRecord: vi.fn(),
  deleteOccurrenceByUri: vi.fn(),
  getOccurrenceDetachment: vi.fn(),
}));

vi.mock('$lib/server/db/surveys', () => ({
  insertOccurrence: vi.fn(),
  clearOccurrenceDetached: vi.fn(),
}));

vi.mock('$lib/server/pds', () => {
  class PdsSessionExpiredError extends Error {
    constructor() {
      super('PDS session expired');
    }
  }
  class PdsScopeInsufficientError extends PdsSessionExpiredError {}
  return {
    fetchAtRecord: vi.fn(),
    putRecord: vi.fn(),
    createRecord: vi.fn(),
    deleteRecord: vi.fn(),
    PdsSessionExpiredError,
    PdsScopeInsufficientError,
  };
});

vi.mock('$lib/server/db/identifications', () => ({
  insertIdentification: vi.fn(),
  deleteIdentificationsByOccurrenceUris: vi.fn(),
}));

vi.mock('$lib/server/survey-records', () => ({
  deleteMedia: vi.fn(),
}));

vi.mock('$lib/logger', () => ({
  default: { child: vi.fn().mockReturnValue({ error: vi.fn() }) },
}));

import {
  deleteIdentificationsByOccurrenceUris,
  insertIdentification,
} from '$lib/server/db/identifications';
import {
  deleteOccurrenceByUri,
  getOccurrenceByRkeyAndDid,
  getOccurrenceDetachment,
  updateOccurrenceRecord,
} from '$lib/server/db/occurrences';
import {
  clearOccurrenceDetached,
  insertOccurrence,
} from '$lib/server/db/surveys';
import {
  createRecord,
  deleteRecord,
  fetchAtRecord,
  PdsScopeInsufficientError,
  PdsSessionExpiredError,
  putRecord,
} from '$lib/server/pds';
import { deleteMedia } from '$lib/server/survey-records';
import { DELETE, PATCH } from './+server';

const DID = 'did:test:occ-spec';
const RKEY = 'testrkey';
const FAKE_CID = 'bafyreids4hmf6hmplkmcvjn57gqxq3gj2lspkutktkj4w53hnnqavtcr34';
const OCC_URI = `at://${DID}/bio.lexicons.temp.v0-1.occurrence/${RKEY}`;
const TARGET_URI = `at://${DID}/bio.cuanto.protocolTarget/tgtA`;
// Relinking stores the surveyor's own surveyTarget (same rkey as the
// protocolTarget the client sent) as surveyTargetID.
const SURVEY_TARGET_URI = `at://${DID}/bio.cuanto.surveyTarget/tgtA`;
const OLD_TARGET_URI = `at://${DID}/bio.cuanto.protocolTarget/oldTgt`;

const BASE_OCCURRENCE = {
  at_uri: OCC_URI,
  did: DID,
  rkey: RKEY,
  record: {
    $type: 'bio.lexicons.temp.v0-1.occurrence' as const,
    eventID: `at://${DID}/bio.cuanto.survey/svy1` as `at://${string}`,
    surveyTargetID: OLD_TARGET_URI as `at://${string}`,
    organismQuantity: '2',
  },
};

const INAT_OCCURRENCE = {
  ...BASE_OCCURRENCE,
  record: {
    ...BASE_OCCURRENCE.record,
    taxonID: 'https://www.inaturalist.org/taxa/48662',
  },
};

function makeRequest(method: string, body: unknown): Request {
  return new Request(`http://localhost/api/occurrences/${RKEY}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function callPatch(body: unknown, authenticated = true) {
  return PATCH({
    request: makeRequest('PATCH', body),
    locals: authenticated ? { did: DID } : {},
    params: { rkey: RKEY },
  } as never);
}

async function callDelete(authenticated = true) {
  return DELETE({
    request: makeRequest('DELETE', {}),
    locals: authenticated ? { did: DID } : {},
    params: { rkey: RKEY },
  } as never);
}

describe('PATCH /api/occurrences/[rkey]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(putRecord).mockResolvedValue({ uri: OCC_URI, cid: FAKE_CID });
    vi.mocked(createRecord).mockResolvedValue({
      uri: `at://${DID}/bio.lexicons.temp.v0-1.identification/identA`,
      cid: FAKE_CID,
    });
    vi.mocked(fetchAtRecord).mockResolvedValue({
      uri: OCC_URI,
      cid: FAKE_CID,
      value: {},
    });
    vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValue(
      BASE_OCCURRENCE as never,
    );
  });

  test('returns 401 when not authenticated', async () => {
    const res = await callPatch(
      { action: 'relink', surveyTargetID: TARGET_URI },
      false,
    );
    expect(res.status).toBe(401);
  });

  test('returns 404 when occurrence not found for this user', async () => {
    vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValue(null);
    const res = await callPatch({
      action: 'relink',
      surveyTargetID: TARGET_URI,
    });
    expect(res.status).toBe(404);
  });

  test('returns 422 for unknown action', async () => {
    const res = await callPatch({ action: 'unknown' });
    expect(res.status).toBe(422);
  });

  describe('relink', () => {
    test('calls putRecord with updated surveyTargetID', async () => {
      await callPatch({ action: 'relink', surveyTargetID: TARGET_URI });
      expect(putRecord).toHaveBeenCalledWith(
        DID,
        'bio.lexicons.temp.v0-1.occurrence',
        RKEY,
        expect.objectContaining({ surveyTargetID: SURVEY_TARGET_URI }),
      );
    });

    test('calls updateOccurrenceRecord with updated record', async () => {
      await callPatch({ action: 'relink', surveyTargetID: TARGET_URI });
      expect(updateOccurrenceRecord).toHaveBeenCalledWith(
        OCC_URI,
        expect.objectContaining({ surveyTargetID: SURVEY_TARGET_URI }),
      );
    });

    test('returns 200 on success', async () => {
      const res = await callPatch({
        action: 'relink',
        surveyTargetID: TARGET_URI,
      });
      expect(res.status).toBe(200);
    });

    test('returns 422 when surveyTargetID is missing', async () => {
      const res = await callPatch({ action: 'relink' });
      expect(res.status).toBe(422);
    });

    test('returns 401 pds_session_expired when putRecord throws PdsSessionExpiredError', async () => {
      vi.mocked(putRecord).mockRejectedValueOnce(new PdsSessionExpiredError());
      const res = await callPatch({
        action: 'relink',
        surveyTargetID: TARGET_URI,
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: 'pds_session_expired' });
    });

    test('returns 403 permissionRequired when putRecord throws PdsScopeInsufficientError', async () => {
      vi.mocked(putRecord).mockRejectedValueOnce(
        new PdsScopeInsufficientError(),
      );
      const res = await callPatch({
        action: 'relink',
        surveyTargetID: TARGET_URI,
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        error: 'pds_permission_required',
        permissionRequired: true,
      });
    });
  });

  describe('convert-to-incidental — with iNat taxonID', () => {
    beforeEach(() => {
      vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValue(
        INAT_OCCURRENCE as never,
      );
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () =>
            Promise.resolve({
              results: [
                {
                  id: 48662,
                  name: 'Danaus plexippus',
                  rank: 'species',
                  preferred_common_name: 'Monarch',
                  ancestors: [{ rank: 'kingdom', name: 'Animalia' }],
                },
              ],
            }),
        }),
      );
    });

    test('fetches taxon details from iNat', async () => {
      await callPatch({ action: 'convert-to-incidental' });
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining('inaturalist.org/v2/taxa/48662'),
        expect.anything(),
      );
    });

    test('creates an identification record on PDS', async () => {
      await callPatch({ action: 'convert-to-incidental' });
      expect(createRecord).toHaveBeenCalledWith(
        DID,
        'bio.lexicons.temp.v0-1.identification',
        expect.objectContaining({
          scientificName: 'Danaus plexippus',
          vernacularName: 'Monarch',
          taxonID: 'https://www.inaturalist.org/taxa/48662',
        }),
      );
    });

    test('inserts identification into DB', async () => {
      await callPatch({ action: 'convert-to-incidental' });
      expect(insertIdentification).toHaveBeenCalled();
    });

    test('clears surveyTargetID and sets acceptedIdentificationID on occurrence', async () => {
      await callPatch({ action: 'convert-to-incidental' });
      expect(putRecord).toHaveBeenCalledWith(
        DID,
        'bio.lexicons.temp.v0-1.occurrence',
        RKEY,
        expect.objectContaining({
          acceptedIdentificationID: expect.objectContaining({ cid: FAKE_CID }),
        }),
      );
      const call = vi.mocked(putRecord).mock.calls[0][3] as Record<
        string,
        unknown
      >;
      expect(call).not.toHaveProperty('surveyTargetID');
    });
  });

  describe('convert-to-incidental — no taxonID', () => {
    test('clears surveyTargetID without creating identification', async () => {
      await callPatch({ action: 'convert-to-incidental' });
      expect(createRecord).not.toHaveBeenCalled();
      const call = vi.mocked(putRecord).mock.calls[0][3] as Record<
        string,
        unknown
      >;
      expect(call).not.toHaveProperty('surveyTargetID');
    });
  });

  describe('convert-to-incidental — non-iNat taxonID', () => {
    beforeEach(() => {
      vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValue({
        ...BASE_OCCURRENCE,
        record: {
          ...BASE_OCCURRENCE.record,
          taxonID: 'https://www.gbif.org/species/12345',
        },
      } as never);
    });

    test('does not create identification for non-iNat taxonID', async () => {
      await callPatch({ action: 'convert-to-incidental' });
      expect(createRecord).not.toHaveBeenCalled();
    });

    test('still clears surveyTargetID', async () => {
      await callPatch({ action: 'convert-to-incidental' });
      const call = vi.mocked(putRecord).mock.calls[0][3] as Record<
        string,
        unknown
      >;
      expect(call).not.toHaveProperty('surveyTargetID');
    });
  });

  describe('convert-to-incidental — iNat lookup fails', () => {
    beforeEach(() => {
      vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValue(
        INAT_OCCURRENCE as never,
      );
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    });

    test('still saves occurrence without identification', async () => {
      const res = await callPatch({ action: 'convert-to-incidental' });
      expect(createRecord).not.toHaveBeenCalledWith(
        DID,
        'bio.lexicons.temp.v0-1.identification',
        expect.anything(),
      );
      expect(putRecord).toHaveBeenCalledWith(
        DID,
        'bio.lexicons.temp.v0-1.occurrence',
        RKEY,
        expect.not.objectContaining({ surveyTargetID: expect.anything() }),
      );
      expect(res.status).toBe(200);
    });
  });

  describe('convert-to-incidental — iNat unreachable', () => {
    beforeEach(() => {
      vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValue(
        INAT_OCCURRENCE as never,
      );
      vi.stubGlobal(
        'fetch',
        vi.fn().mockRejectedValue(new TypeError('fetch failed')),
      );
    });

    test('fails without converting, so the user can try again', async () => {
      await expect(
        callPatch({ action: 'convert-to-incidental' }),
      ).rejects.toThrow('fetch failed');
      expect(putRecord).not.toHaveBeenCalled();
    });
  });

  describe('convert-to-incidental — iNat rate limits', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValue(
        INAT_OCCURRENCE as never,
      );
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    test('retries the iNat lookup on a 429', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              results: [
                { id: 48662, name: 'Danaus plexippus', rank: 'species' },
              ],
            }),
          ),
        );
      vi.stubGlobal('fetch', mockFetch);
      const promise = callPatch({ action: 'convert-to-incidental' });
      await vi.runAllTimersAsync();
      expect((await promise).status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(createRecord).toHaveBeenCalledWith(
        DID,
        'bio.lexicons.temp.v0-1.identification',
        expect.objectContaining({ scientificName: 'Danaus plexippus' }),
      );
    });

    test('still saves the occurrence when iNat keeps answering 429', async () => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockImplementation(
            async () => new Response('rate limited', { status: 429 }),
          ),
      );
      const promise = callPatch({ action: 'convert-to-incidental' });
      await vi.runAllTimersAsync();
      expect((await promise).status).toBe(200);
      expect(putRecord).toHaveBeenCalled();
    });
  });
});

describe('DELETE /api/occurrences/[rkey]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValue(
      BASE_OCCURRENCE as never,
    );
  });

  test('returns 401 when not authenticated', async () => {
    const res = await callDelete(false);
    expect(res.status).toBe(401);
  });

  test('returns 404 when occurrence not found for this user', async () => {
    vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValue(null);
    const res = await callDelete();
    expect(res.status).toBe(404);
  });

  test('calls deleteRecord on PDS', async () => {
    await callDelete();
    expect(deleteRecord).toHaveBeenCalledWith(OCC_URI);
  });

  test('calls deleteOccurrenceByUri in DB', async () => {
    await callDelete();
    expect(deleteOccurrenceByUri).toHaveBeenCalledWith(OCC_URI);
  });

  describe('with photos', () => {
    const MINE = `at://${DID}/bio.lexicons.temp.v0-1.media/m1`;
    const THEIRS = 'at://did:plc:other/bio.lexicons.temp.v0-1.media/m2';

    beforeEach(() => {
      vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValue({
        ...BASE_OCCURRENCE,
        record: {
          ...BASE_OCCURRENCE.record,
          media: [
            { uri: MINE, cid: 'a' },
            { uri: THEIRS, cid: 'b' },
          ],
        },
      } as never);
    });

    test('deletes its own photos after the occurrence, never another repo’s', async () => {
      await callDelete();
      expect(deleteMedia).toHaveBeenCalledTimes(1);
      expect(deleteMedia).toHaveBeenCalledWith(MINE);
      expect(vi.mocked(deleteRecord).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(deleteMedia).mock.invocationCallOrder[0],
      );
    });

    test('keeps the photos when the occurrence could not be deleted', async () => {
      vi.mocked(deleteRecord).mockRejectedValueOnce(new Error('PDS down'));
      await callDelete();
      expect(deleteMedia).not.toHaveBeenCalled();
    });

    test('reports success when only a photo failed to delete', async () => {
      vi.mocked(deleteMedia).mockRejectedValueOnce(new Error('PDS down'));
      const res = await callDelete();
      expect(res.status).toBe(200);
    });
  });

  test('returns 200 on success', async () => {
    const res = await callDelete();
    expect(res.status).toBe(200);
  });

  test('returns 403 permissionRequired when deleteRecord throws PdsScopeInsufficientError', async () => {
    vi.mocked(deleteRecord).mockRejectedValueOnce(
      new PdsScopeInsufficientError(),
    );
    const res = await callDelete();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: 'pds_permission_required',
      permissionRequired: true,
    });
  });
});

// https://tangled.org/cuanto.bio/cuanto.bio/issues/121
describe('PATCH /api/occurrences/[rkey] — detached occurrences', () => {
  const SURVEY_URI = `at://${DID}/bio.cuanto.survey/svy1`;
  // What another client left on the PDS: eventID and surveyTargetID removed.
  const {
    eventID: _e,
    surveyTargetID: _t,
    ...detachedRecord
  } = BASE_OCCURRENCE.record;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(putRecord).mockResolvedValue({ uri: OCC_URI, cid: FAKE_CID });
    vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValue({
      ...BASE_OCCURRENCE,
      record: detachedRecord,
    } as never);
    vi.mocked(getOccurrenceDetachment).mockResolvedValue({
      reason: 'event_id_removed',
      eventID: SURVEY_URI,
      surveyTargetID: OLD_TARGET_URI,
    });
    vi.mocked(fetchAtRecord).mockResolvedValue({
      uri: OCC_URI,
      cid: FAKE_CID,
      value: { ...detachedRecord, organismQuantity: '5' },
    });
  });

  describe('reattach', () => {
    test('restores eventID and a missing surveyTargetID onto the PDS record', async () => {
      const res = await callPatch({ action: 'reattach' });
      expect(res.status).toBe(200);
      // Built from the PDS's current record, which may be newer than ours.
      const expected = {
        ...detachedRecord,
        organismQuantity: '5',
        eventID: SURVEY_URI,
        surveyTargetID: OLD_TARGET_URI,
      };
      expect(putRecord).toHaveBeenCalledWith(
        DID,
        'bio.lexicons.temp.v0-1.occurrence',
        RKEY,
        expected,
      );
      expect(insertOccurrence).toHaveBeenCalledWith(
        DID,
        RKEY,
        expected,
        OCC_URI,
      );
      expect(clearOccurrenceDetached).toHaveBeenCalledWith(OCC_URI);
    });

    test('keeps a surveyTargetID the record still has', async () => {
      const otherTarget = `at://${DID}/bio.cuanto.surveyTarget/other`;
      vi.mocked(fetchAtRecord).mockResolvedValue({
        uri: OCC_URI,
        cid: FAKE_CID,
        value: { ...detachedRecord, surveyTargetID: otherTarget },
      });
      await callPatch({ action: 'reattach' });
      expect(vi.mocked(putRecord).mock.calls[0][3]).toMatchObject({
        eventID: SURVEY_URI,
        surveyTargetID: otherTarget,
      });
    });

    test("restores its own target over one from another user's survey", async () => {
      // Moved to someone else's survey elsewhere, target and all: that target
      // is theirs, so it can't count toward this survey.
      vi.mocked(getOccurrenceDetachment).mockResolvedValue({
        reason: 'foreign_survey',
        eventID: SURVEY_URI,
        surveyTargetID: OLD_TARGET_URI,
      });
      vi.mocked(fetchAtRecord).mockResolvedValue({
        uri: OCC_URI,
        cid: FAKE_CID,
        value: {
          ...detachedRecord,
          eventID: 'at://did:test:someone-else/bio.cuanto.survey/theirs',
          surveyTargetID:
            'at://did:test:someone-else/bio.cuanto.surveyTarget/theirs',
        },
      });
      await callPatch({ action: 'reattach' });
      expect(vi.mocked(putRecord).mock.calls[0][3]).toMatchObject({
        eventID: SURVEY_URI,
        surveyTargetID: OLD_TARGET_URI,
      });
    });

    test('leaves an incidental without a surveyTargetID', async () => {
      vi.mocked(getOccurrenceDetachment).mockResolvedValue({
        reason: 'event_id_removed',
        eventID: SURVEY_URI,
      });
      await callPatch({ action: 'reattach' });
      expect(vi.mocked(putRecord).mock.calls[0][3]).not.toHaveProperty(
        'surveyTargetID',
      );
    });

    test('returns 409 for an occurrence that is not detached', async () => {
      vi.mocked(getOccurrenceDetachment).mockResolvedValue(null);
      const res = await callPatch({ action: 'reattach' });
      expect(res.status).toBe(409);
      expect(putRecord).not.toHaveBeenCalled();
    });

    test('returns 404 when the record is gone from the PDS', async () => {
      vi.mocked(fetchAtRecord).mockResolvedValue(null);
      const res = await callPatch({ action: 'reattach' });
      expect(res.status).toBe(404);
      expect(putRecord).not.toHaveBeenCalled();
    });

    test('keeps the flag when the PDS write fails', async () => {
      vi.mocked(putRecord).mockRejectedValue(new PdsSessionExpiredError());
      const res = await callPatch({ action: 'reattach' });
      expect(res.status).toBe(401);
      expect(clearOccurrenceDetached).not.toHaveBeenCalled();
    });
  });

  describe('remove-from-survey', () => {
    test('drops the index row and its identifications without touching the PDS', async () => {
      const res = await callPatch({ action: 'remove-from-survey' });
      expect(res.status).toBe(200);
      expect(deleteIdentificationsByOccurrenceUris).toHaveBeenCalledWith([
        OCC_URI,
      ]);
      expect(deleteOccurrenceByUri).toHaveBeenCalledWith(OCC_URI);
      expect(putRecord).not.toHaveBeenCalled();
      expect(deleteRecord).not.toHaveBeenCalled();
    });

    test('returns 409 for an occurrence that is not detached', async () => {
      vi.mocked(getOccurrenceDetachment).mockResolvedValue(null);
      const res = await callPatch({ action: 'remove-from-survey' });
      expect(res.status).toBe(409);
      expect(deleteOccurrenceByUri).not.toHaveBeenCalled();
    });
  });
});
