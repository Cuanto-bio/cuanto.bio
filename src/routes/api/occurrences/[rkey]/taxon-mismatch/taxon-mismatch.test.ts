import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/db/occurrences', () => ({
  getOccurrenceByRkeyAndDid: vi.fn(),
  deleteOccurrenceByUri: vi.fn(),
}));

vi.mock('$lib/server/db/identifications', () => ({
  deleteIdentificationsByOccurrenceUris: vi.fn(),
}));

vi.mock('$lib/server/db/surveys', () => ({
  insertOccurrence: vi.fn(),
}));

vi.mock('$lib/server/db/taxon-mismatches', () => ({
  getTaxonMismatch: vi.fn(),
  clearTaxonMismatch: vi.fn(),
  keepTaxonMismatch: vi.fn(),
}));

vi.mock('$lib/server/taxon-mismatch-options', () => ({
  getTaxonMismatchOptions: vi.fn(),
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
    PdsSessionExpiredError,
    PdsScopeInsufficientError,
  };
});

vi.mock('$lib/logger', () => ({
  default: { child: vi.fn().mockReturnValue({ error: vi.fn() }) },
}));

import { deleteIdentificationsByOccurrenceUris } from '$lib/server/db/identifications';
import {
  deleteOccurrenceByUri,
  getOccurrenceByRkeyAndDid,
} from '$lib/server/db/occurrences';
import { insertOccurrence } from '$lib/server/db/surveys';
import {
  clearTaxonMismatch,
  getTaxonMismatch,
  keepTaxonMismatch,
} from '$lib/server/db/taxon-mismatches';
import {
  fetchAtRecord,
  PdsSessionExpiredError,
  putRecord,
} from '$lib/server/pds';
import { getTaxonMismatchOptions } from '$lib/server/taxon-mismatch-options';
import { GET, POST } from './+server';

const DID = 'did:test:mismatch-spec';
const RKEY = 'occ1';
const OCC_URI = `at://${DID}/bio.lexicons.temp.v0-1.occurrence/${RKEY}`;
const SURVEY_URI = `at://${DID}/bio.cuanto.survey/s1`;
const TARGET_A = `at://${DID}/bio.cuanto.surveyTarget/a`;
const TARGET_B = `at://${DID}/bio.cuanto.surveyTarget/b`;
const IDENT_A = `at://${DID}/bio.lexicons.temp.v0-1.identification/ia`;
const IDENT_B = `at://${DID}/bio.lexicons.temp.v0-1.identification/ib`;
const A = 'https://www.inaturalist.org/taxa/1';
const B = 'https://www.inaturalist.org/taxa/2';
const OCC_CID = 'bafyocc';
const IDENT_CID = 'bafyidentcurrent';

// As on the PDS after an observ.ing re-ID: accepted taxon cleared.
const PDS_RECORD = {
  $type: 'bio.lexicons.temp.v0-1.occurrence',
  eventID: SURVEY_URI,
  surveyTargetID: TARGET_A,
  organismQuantity: '2',
};

const OCCURRENCE = {
  at_uri: OCC_URI,
  did: DID,
  rkey: RKEY,
  record: { ...PDS_RECORD, organismQuantity: '1' },
};

const REMOVED = {
  reason: 'taxon_removed' as const,
  taxonID: A,
  acceptedIdentificationID: { uri: IDENT_A, cid: 'bafyold' },
};

const OPTIONS = {
  candidates: [
    {
      identificationUri: IDENT_B,
      scientificName: 'Species b',
      targets: [
        {
          surveyTargetUri: TARGET_B,
          protocolTargetUri: 'at://did:plc:author/bio.cuanto.protocolTarget/b',
        },
      ],
    },
  ],
  identifications: [
    { identificationUri: IDENT_A, scientificName: 'Species a' },
    { identificationUri: IDENT_B, scientificName: 'Species b' },
  ],
  canKeep: false,
};

function event(
  method: 'GET' | 'POST',
  body?: unknown,
  did: string | null = DID,
) {
  return {
    request: new Request(
      `http://localhost/api/occurrences/${RKEY}/taxon-mismatch`,
      {
        method,
        ...(body
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            }
          : {}),
      },
    ),
    locals: { did },
    params: { rkey: RKEY },
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValue(OCCURRENCE as never);
  vi.mocked(getTaxonMismatch).mockResolvedValue(REMOVED);
  vi.mocked(getTaxonMismatchOptions).mockResolvedValue(OPTIONS);
  vi.mocked(fetchAtRecord).mockImplementation(async (uri) => {
    if (uri === OCC_URI) return { cid: OCC_CID, value: PDS_RECORD } as never;
    if (uri === IDENT_A)
      return {
        cid: IDENT_CID,
        value: { scientificName: 'Species a', taxonID: A },
      } as never;
    if (uri === IDENT_B)
      return {
        cid: IDENT_CID,
        value: { scientificName: 'Species b', taxonID: B },
      } as never;
    return null;
  });
});

describe('GET', () => {
  test('requires sign-in', async () => {
    expect((await GET(event('GET', undefined, null))).status).toBe(401);
  });

  test("404s on an occurrence that isn't the visitor's", async () => {
    vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValueOnce(null);
    expect((await GET(event('GET'))).status).toBe(404);
  });

  test('409s on an occurrence that is not flagged', async () => {
    vi.mocked(getTaxonMismatch).mockResolvedValueOnce(null);
    expect((await GET(event('GET'))).status).toBe(409);
  });

  test('409s on a flag the owner kept', async () => {
    vi.mocked(getTaxonMismatch).mockResolvedValueOnce({
      reason: 'out_of_scope',
      keptTaxonID: B,
    });
    expect((await GET(event('GET'))).status).toBe(409);
  });

  test('returns the options', async () => {
    const resp = await GET(event('GET'));
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual(OPTIONS);
    expect(getTaxonMismatchOptions).toHaveBeenCalledWith(OCCURRENCE, REMOVED);
  });
});

describe('POST', () => {
  function putRecordArg() {
    return vi.mocked(putRecord).mock.calls[0][3] as Record<string, unknown>;
  }

  function expectIndexedAndCleared(record: Record<string, unknown>) {
    expect(insertOccurrence).toHaveBeenCalledWith(DID, RKEY, record, OCC_URI);
    expect(clearTaxonMismatch).toHaveBeenCalledWith(OCC_URI);
  }

  test('409s on an occurrence that is not flagged', async () => {
    vi.mocked(getTaxonMismatch).mockResolvedValueOnce(null);
    const resp = await POST(event('POST', { action: 'relink-original' }));
    expect(resp.status).toBe(409);
    expect(putRecord).not.toHaveBeenCalled();
  });

  test('relinks the original taxon onto the current PDS record', async () => {
    const resp = await POST(event('POST', { action: 'relink-original' }));
    expect(resp.status).toBe(200);
    const record = putRecordArg();
    expect(record).toEqual({
      ...PDS_RECORD,
      taxonID: A,
      // The CID is the identification's current one, from its PDS.
      acceptedIdentificationID: { uri: IDENT_A, cid: IDENT_CID },
    });
    expectIndexedAndCleared(record);
  });

  test('will not relink an original identification that no longer exists', async () => {
    vi.mocked(getTaxonMismatch).mockResolvedValueOnce({
      ...REMOVED,
      acceptedIdentificationID: { uri: `${IDENT_A}gone`, cid: 'bafyold' },
    });
    const resp = await POST(event('POST', { action: 'relink-original' }));
    expect(resp.status).toBe(409);
    expect(putRecord).not.toHaveBeenCalled();
  });

  test('relinks to another identification and its target', async () => {
    const resp = await POST(
      event('POST', {
        action: 'relink-identification',
        identificationUri: IDENT_B,
        surveyTargetUri: TARGET_B,
      }),
    );
    expect(resp.status).toBe(200);
    const record = putRecordArg();
    expect(record).toEqual({
      ...PDS_RECORD,
      taxonID: B,
      acceptedIdentificationID: { uri: IDENT_B, cid: IDENT_CID },
      surveyTargetID: TARGET_B,
    });
    expectIndexedAndCleared(record);
  });

  test('rejects an identification and target that do not match', async () => {
    const resp = await POST(
      event('POST', {
        action: 'relink-identification',
        identificationUri: IDENT_B,
        surveyTargetUri: TARGET_A,
      }),
    );
    expect(resp.status).toBe(422);
    expect(putRecord).not.toHaveBeenCalled();
  });

  test('makes it incidental, accepting the chosen identification', async () => {
    const resp = await POST(
      event('POST', { action: 'make-incidental', identificationUri: IDENT_A }),
    );
    expect(resp.status).toBe(200);
    const { surveyTargetID: _, ...rest } = PDS_RECORD;
    const record = putRecordArg();
    expect(record).toEqual({
      ...rest,
      taxonID: A,
      acceptedIdentificationID: { uri: IDENT_A, cid: IDENT_CID },
    });
    expectIndexedAndCleared(record);
  });

  test("rejects an identification that isn't of this occurrence", async () => {
    const resp = await POST(
      event('POST', {
        action: 'make-incidental',
        identificationUri: `${IDENT_A}other`,
      }),
    );
    expect(resp.status).toBe(422);
  });

  test('removes it from the survey and from the index', async () => {
    const resp = await POST(event('POST', { action: 'remove-from-survey' }));
    expect(resp.status).toBe(200);
    const { eventID: _, ...rest } = PDS_RECORD;
    expect(putRecordArg()).toEqual(rest);
    // Dropped like #121's removal, not left to read as detached outside cuanto.
    expect(deleteIdentificationsByOccurrenceUris).toHaveBeenCalledWith([
      OCC_URI,
    ]);
    expect(deleteOccurrenceByUri).toHaveBeenCalledWith(OCC_URI);
    expect(insertOccurrence).not.toHaveBeenCalled();
  });

  test('keeps an out_of_scope taxon as it is', async () => {
    vi.mocked(getTaxonMismatch).mockResolvedValueOnce({
      reason: 'out_of_scope',
      taxonID: A,
    });
    vi.mocked(getOccurrenceByRkeyAndDid).mockResolvedValueOnce({
      ...OCCURRENCE,
      record: { ...OCCURRENCE.record, taxonID: B },
    } as never);
    const resp = await POST(event('POST', { action: 'keep' }));
    expect(resp.status).toBe(200);
    expect(keepTaxonMismatch).toHaveBeenCalledWith(OCC_URI, B);
    expect(putRecord).not.toHaveBeenCalled();
  });

  test('will not keep a removed taxon', async () => {
    const resp = await POST(event('POST', { action: 'keep' }));
    expect(resp.status).toBe(422);
    expect(keepTaxonMismatch).not.toHaveBeenCalled();
  });

  test('passes PDS auth failures through', async () => {
    vi.mocked(putRecord).mockRejectedValueOnce(new PdsSessionExpiredError());
    const resp = await POST(event('POST', { action: 'relink-original' }));
    expect(resp.status).toBe(401);
    expect(clearTaxonMismatch).not.toHaveBeenCalled();
  });

  test('rejects an unknown action', async () => {
    const resp = await POST(event('POST', { action: 'nope' }));
    expect(resp.status).toBe(422);
  });
});
