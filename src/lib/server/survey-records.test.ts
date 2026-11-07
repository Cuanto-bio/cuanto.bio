import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/pds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$lib/server/pds')>();
  return {
    MAX_WRITES_PER_CALL: actual.MAX_WRITES_PER_CALL,
    PdsSessionExpiredError: actual.PdsSessionExpiredError,
    applyWrites: vi.fn(),
    deleteRecord: vi.fn(),
    fetchAtRecord: vi.fn(),
  };
});

vi.mock('$lib/server/db/remarks', () => ({
  insertRemark: vi.fn(),
  deleteRemarkByAtUri: vi.fn(),
}));

vi.mock('$lib/server/db/media', () => ({
  insertMedia: vi.fn(),
  deleteMediaByAtUri: vi.fn(),
}));

vi.mock('$lib/server/db/users', () => ({
  getDefaultRemarkLicense: vi.fn(),
}));

vi.mock('$lib/server/db/identifications', () => ({
  insertIdentification: vi.fn(),
  deleteIdentificationsByOccurrenceUris: vi.fn(),
}));

vi.mock('$lib/server/db/surveys', () => ({
  insertOccurrence: vi.fn(),
  deleteOccurrenceByAtUri: vi.fn(),
}));

vi.mock('$lib/server/logger', () => ({
  default: {
    child: vi.fn().mockReturnValue({ error: vi.fn(), warn: vi.fn() }),
  },
}));

import type { l } from '@atproto/lex';
import type { TaxonScope } from '$lib/lexicons/bio/cuanto/protocolTarget.defs';
import * as Occurrence from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence';
import {
  deleteIdentificationsByOccurrenceUris,
  insertIdentification,
} from '$lib/server/db/identifications';
import { deleteMediaByAtUri, insertMedia } from '$lib/server/db/media';
import { deleteRemarkByAtUri, insertRemark } from '$lib/server/db/remarks';
import {
  deleteOccurrenceByAtUri,
  insertOccurrence,
} from '$lib/server/db/surveys';
import { getDefaultRemarkLicense } from '$lib/server/db/users';
import {
  applyWrites,
  deleteRecord,
  PdsSessionExpiredError,
  type RepoWrite,
} from '$lib/server/pds';
import { recordCid } from './record-cid';
import {
  deleteRemark,
  planDeleteOccurrence,
  planOccurrence,
  planOccurrenceMedia,
  planRemark,
  remarkLicenseResolver,
} from './survey-records';
import { SurveyWritePlan } from './survey-write-plan';

const DID = 'did:test:survey-records-spec';
const SURVEY_URI = `at://${DID}/bio.cuanto.survey/svy1`;
const OCC_NSID = 'bio.lexicons.temp.v0-1.occurrence';
const IDENT_NSID = 'bio.lexicons.temp.v0-1.identification';
const REMARK_NSID = 'bio.lexicons.temp.v0-1.remark';
const MEDIA_NSID = 'bio.lexicons.temp.v0-1.media';
const OCC_RKEY = 'occ1';
const OCC_URI = `at://${DID}/${OCC_NSID}/${OCC_RKEY}`;
const IDENT_URI = `at://${DID}/${IDENT_NSID}/${OCC_RKEY}`;
const SURVEY_RKEY = 'svy1';
const REMARK_URI = `at://${DID}/${REMARK_NSID}/${SURVEY_RKEY}`;
const CC_BY = 'https://creativecommons.org/licenses/by/4.0/';
const CC0 = 'https://creativecommons.org/publicdomain/zero/1.0/';
const BLOB = {
  $type: 'blob' as const,
  ref: {
    $link: 'bafkreicnhxwso4zwgun75yijrqgyuj3d6df4aytgz5idr6jnwuvocir7rq',
  },
  mimeType: 'image/jpeg',
  size: 100,
};

const TAXON_SCOPE: TaxonScope = {
  $type: 'bio.cuanto.protocolTarget#taxonScope',
  scientificName: 'Quercus agrifolia',
  taxonRank: 'species',
  vernacularName: 'Coast Live Oak',
  taxonID: 'https://www.inaturalist.org/taxa/47126' as l.UriString,
};

function makeOccRecord() {
  return Occurrence.$build({
    eventID: SURVEY_URI as l.AtUriString,
    taxonID: TAXON_SCOPE.taxonID,
    organismQuantity: '1',
    organismQuantityType: 'individuals',
  });
}

// Every write the plan sent, across calls.
function sent(): RepoWrite[] {
  return vi.mocked(applyWrites).mock.calls.flatMap(([, writes]) => writes);
}

function sentTo(collection: string) {
  return sent().filter((w) => w.collection === collection);
}

function recordOf(write: RepoWrite | undefined) {
  if (!write || write.action === 'delete') throw new Error('not a put');
  return write.record;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(applyWrites).mockImplementation(async (_did, writes) =>
    writes.map(() => ({})),
  );
  vi.mocked(insertIdentification).mockResolvedValue(undefined);
  vi.mocked(insertOccurrence).mockResolvedValue(undefined);
  vi.mocked(insertRemark).mockResolvedValue(undefined);
  vi.mocked(insertMedia).mockResolvedValue(undefined);
  vi.mocked(deleteRemarkByAtUri).mockResolvedValue(undefined);
  vi.mocked(deleteMediaByAtUri).mockResolvedValue(undefined);
  vi.mocked(deleteOccurrenceByAtUri).mockResolvedValue(undefined);
  vi.mocked(deleteIdentificationsByOccurrenceUris).mockResolvedValue([]);
  vi.mocked(getDefaultRemarkLicense).mockResolvedValue(null);
});

describe('planOccurrence', () => {
  test('writes the occurrence alone when its target has no taxon scope', async () => {
    const plan = new SurveyWritePlan(DID);
    const record = makeOccRecord();
    await planOccurrence(plan, OCC_RKEY, record, { exists: false });
    await plan.commit();

    expect(sent()).toEqual([
      { action: 'create', collection: OCC_NSID, rkey: OCC_RKEY, record },
    ]);
    expect(insertOccurrence).toHaveBeenCalledWith(
      DID,
      OCC_RKEY,
      record,
      OCC_URI,
    );
  });

  test('updates an occurrence that already exists', async () => {
    const plan = new SurveyWritePlan(DID);
    await planOccurrence(plan, OCC_RKEY, makeOccRecord(), { exists: true });
    await plan.commit();

    expect(sentTo(OCC_NSID)[0].action).toBe('update');
  });

  test('writes an identification at the occurrence rkey in the same batch, and names it from the occurrence', async () => {
    const plan = new SurveyWritePlan(DID);
    const record = makeOccRecord();
    await planOccurrence(plan, OCC_RKEY, record, {
      exists: false,
      taxonScope: TAXON_SCOPE,
    });
    await plan.commit();

    expect(applyWrites).toHaveBeenCalledOnce();
    const [ident] = sentTo(IDENT_NSID);
    // Same rkey as the occurrence, different collection, so a retried save
    // lands on the same identification (#13).
    expect(ident).toMatchObject({ action: 'create', rkey: OCC_RKEY });
    // The identification names the occurrence as it was before it named the
    // identification back, as it did when they were written one at a time.
    expect(recordOf(ident)).toMatchObject({
      occurrence: { uri: OCC_URI, cid: await recordCid(OCC_NSID, record) },
      scientificName: 'Quercus agrifolia',
      taxonRank: 'species',
      vernacularName: 'Coast Live Oak',
      taxonID: TAXON_SCOPE.taxonID,
    });
    expect(recordOf(sentTo(OCC_NSID)[0])).toEqual({
      ...record,
      acceptedIdentificationID: {
        uri: IDENT_URI,
        cid: await recordCid(IDENT_NSID, recordOf(ident)),
      },
    });
  });

  test('indexes the occurrence before its identification, which names it', async () => {
    const order: string[] = [];
    vi.mocked(insertOccurrence).mockImplementation(async () => {
      order.push('occurrence');
    });
    vi.mocked(insertIdentification).mockImplementation(async () => {
      order.push('identification');
    });
    const plan = new SurveyWritePlan(DID);
    await planOccurrence(plan, OCC_RKEY, makeOccRecord(), {
      exists: false,
      taxonScope: TAXON_SCOPE,
    });
    await plan.commit();

    expect(order).toEqual(['occurrence', 'identification']);
    expect(insertIdentification).toHaveBeenCalledWith(
      DID,
      OCC_RKEY,
      expect.objectContaining({ scientificName: 'Quercus agrifolia' }),
      IDENT_URI,
    );
    expect(insertOccurrence).toHaveBeenCalledWith(
      DID,
      OCC_RKEY,
      expect.objectContaining({
        acceptedIdentificationID: expect.objectContaining({ uri: IDENT_URI }),
      }),
      OCC_URI,
    );
  });

  test('indexes nothing when the batch fails', async () => {
    vi.mocked(applyWrites).mockRejectedValue(new PdsSessionExpiredError());
    const plan = new SurveyWritePlan(DID);
    await planOccurrence(plan, OCC_RKEY, makeOccRecord(), {
      exists: false,
      taxonScope: TAXON_SCOPE,
    });

    await expect(plan.commit()).rejects.toBeInstanceOf(PdsSessionExpiredError);
    expect(insertOccurrence).not.toHaveBeenCalled();
    expect(insertIdentification).not.toHaveBeenCalled();
  });
});

describe('planRemark', () => {
  test('writes the remark at the survey rkey, pointing back at the survey', async () => {
    const plan = new SurveyWritePlan(DID);
    const uri = await planRemark(
      plan,
      'eventRemarks',
      SURVEY_RKEY,
      SURVEY_URI,
      'Foggy.',
      CC0,
      false,
    );
    await plan.commit();

    expect(uri).toBe(REMARK_URI);
    // Same rkey as the survey, different collection, so a retried POST
    // lands on the same remark instead of creating a second one.
    expect(sent()).toEqual([
      {
        action: 'create',
        collection: REMARK_NSID,
        rkey: SURVEY_RKEY,
        record: expect.objectContaining({
          subject: SURVEY_URI,
          dwcTerm: 'eventRemarks',
          body: 'Foggy.',
          license: CC0,
        }),
      },
    ]);
    expect(insertRemark).toHaveBeenCalledWith(
      DID,
      SURVEY_RKEY,
      expect.objectContaining({ body: 'Foggy.' }),
      REMARK_URI,
    );
  });

  test('writes an occurrence remark at the occurrence rkey, pointing back at the occurrence', async () => {
    const plan = new SurveyWritePlan(DID);
    const uri = await planRemark(
      plan,
      'occurrenceRemarks',
      OCC_RKEY,
      OCC_URI,
      'Calling from the creek.',
      CC_BY,
      false,
    );
    await plan.commit();

    expect(uri).toBe(`at://${DID}/${REMARK_NSID}/${OCC_RKEY}`);
    expect(sentTo(REMARK_NSID)[0]).toMatchObject({
      rkey: OCC_RKEY,
      record: {
        subject: OCC_URI,
        dwcTerm: 'occurrenceRemarks',
        body: 'Calling from the creek.',
        license: CC_BY,
      },
    });
  });

  test('updates a remark that already exists', async () => {
    const plan = new SurveyWritePlan(DID);
    await planRemark(
      plan,
      'eventRemarks',
      SURVEY_RKEY,
      SURVEY_URI,
      'Foggy.',
      CC0,
      true,
    );
    await plan.commit();

    expect(sentTo(REMARK_NSID)[0].action).toBe('update');
  });

  test('does not index the remark when the batch fails', async () => {
    vi.mocked(applyWrites).mockRejectedValue(new PdsSessionExpiredError());
    const plan = new SurveyWritePlan(DID);
    await planRemark(
      plan,
      'eventRemarks',
      SURVEY_RKEY,
      SURVEY_URI,
      'Foggy.',
      CC0,
      false,
    );

    await expect(plan.commit()).rejects.toBeInstanceOf(PdsSessionExpiredError);
    expect(insertRemark).not.toHaveBeenCalled();
  });
});

describe('planOccurrenceMedia', () => {
  test('writes a media record per new photo and returns strong refs in order', async () => {
    const existing = {
      uri: `at://${DID}/${MEDIA_NSID}/kept`,
      cid: 'bafykept',
    };
    const plan = new SurveyWritePlan(DID);
    const refs = await planOccurrenceMedia(plan, SURVEY_RKEY, [
      {
        localId: 'p1',
        image: BLOB,
        alt: 'Bark',
        aspectRatio: { width: 4, height: 3 },
      },
      existing,
    ]);
    await plan.commit();

    // The ref passes through: no write for a photo already on the PDS.
    expect(sentTo(MEDIA_NSID)).toHaveLength(1);
    const [write] = sentTo(MEDIA_NSID);
    expect(write.action).toBe('create');
    const record = recordOf(write);
    expect(record).toMatchObject({
      image: BLOB,
      alt: 'Bark',
      aspectRatio: { width: 4, height: 3 },
      license: CC_BY,
    });
    expect(refs).toEqual([
      {
        uri: `at://${DID}/${MEDIA_NSID}/${write.rkey}`,
        cid: await recordCid(MEDIA_NSID, record),
      },
      existing,
    ]);
    expect(insertMedia).toHaveBeenCalledWith(
      DID,
      write.rkey,
      record,
      refs[0].uri,
      refs[0].cid,
    );
  });

  test('gives a retried photo the same key', async () => {
    const keyFor = async () => {
      const plan = new SurveyWritePlan(DID);
      const [ref] = await planOccurrenceMedia(plan, SURVEY_RKEY, [
        { localId: 'p1', image: BLOB },
      ]);
      return ref.uri;
    };
    expect(await keyFor()).toBe(await keyFor());
  });
});

describe('planDeleteOccurrence', () => {
  test('deletes the occurrence, its identifications, remark, and photos in one batch', async () => {
    const remarkUri = `at://${DID}/${REMARK_NSID}/${OCC_RKEY}`;
    const mediaUri = `at://${DID}/${MEDIA_NSID}/m1`;
    const plan = new SurveyWritePlan(DID);
    planDeleteOccurrence(plan, OCC_URI, {
      identificationUris: [IDENT_URI],
      remarkUri,
      mediaUris: [mediaUri],
    });
    await plan.commit();

    expect(applyWrites).toHaveBeenCalledOnce();
    expect(sent().map((w) => `${w.action} ${w.collection}/${w.rkey}`)).toEqual([
      // The occurrence first: it never names a record already deleted.
      `delete ${OCC_NSID}/${OCC_RKEY}`,
      `delete ${IDENT_NSID}/${OCC_RKEY}`,
      `delete ${REMARK_NSID}/${OCC_RKEY}`,
      `delete ${MEDIA_NSID}/m1`,
    ]);
    expect(deleteRemarkByAtUri).toHaveBeenCalledWith(remarkUri);
    expect(deleteMediaByAtUri).toHaveBeenCalledWith(mediaUri);
  });

  test("drops the identification rows before the occurrence's, which they reference", async () => {
    const order: string[] = [];
    vi.mocked(deleteIdentificationsByOccurrenceUris).mockImplementation(
      async () => {
        order.push('identifications');
        return [];
      },
    );
    vi.mocked(deleteOccurrenceByAtUri).mockImplementation(async () => {
      order.push('occurrence');
    });
    const plan = new SurveyWritePlan(DID);
    planDeleteOccurrence(plan, OCC_URI, { identificationUris: [] });
    await plan.commit();

    expect(deleteIdentificationsByOccurrenceUris).toHaveBeenCalledWith([
      OCC_URI,
    ]);
    expect(order).toEqual(['identifications', 'occurrence']);
  });

  test("leaves another user's identification of the occurrence on their PDS", async () => {
    const foreign = `at://did:plc:other/${IDENT_NSID}/x`;
    const plan = new SurveyWritePlan(DID);
    planDeleteOccurrence(plan, OCC_URI, { identificationUris: [foreign] });
    await plan.commit();

    expect(sentTo(IDENT_NSID)).toEqual([]);
  });

  test('keeps the index when the batch fails', async () => {
    vi.mocked(applyWrites).mockRejectedValue(new PdsSessionExpiredError());
    const plan = new SurveyWritePlan(DID);
    planDeleteOccurrence(plan, OCC_URI, {
      identificationUris: [IDENT_URI],
      remarkUri: REMARK_URI,
    });

    await expect(plan.commit()).rejects.toBeInstanceOf(PdsSessionExpiredError);
    expect(deleteOccurrenceByAtUri).not.toHaveBeenCalled();
    expect(deleteIdentificationsByOccurrenceUris).not.toHaveBeenCalled();
    expect(deleteRemarkByAtUri).not.toHaveBeenCalled();
  });
});

describe('remarkLicenseResolver', () => {
  test('uses the license the surveyor picked', async () => {
    const licenseFor = remarkLicenseResolver(DID);
    expect(await licenseFor(CC_BY)).toBe(CC_BY);
    expect(getDefaultRemarkLicense).not.toHaveBeenCalled();
  });

  test('falls back to the account default', async () => {
    vi.mocked(getDefaultRemarkLicense).mockResolvedValue(CC_BY);
    expect(await remarkLicenseResolver(DID)()).toBe(CC_BY);
  });

  test('falls back to CC0 when the user has never chosen a license', async () => {
    vi.mocked(getDefaultRemarkLicense).mockResolvedValue(null);
    expect(await remarkLicenseResolver(DID)()).toBe(CC0);
  });

  test('ignores a stored license that is no longer one we offer', async () => {
    // Guards against a value written by an older build, or hand-edited in the
    // database, reaching the PDS unchecked.
    vi.mocked(getDefaultRemarkLicense).mockResolvedValue('CC-BY-4.0');
    expect(await remarkLicenseResolver(DID)()).toBe(CC0);
  });

  test('looks the account default up at most once', async () => {
    // A survey can carry a remark per target; each one without a picked
    // license would otherwise repeat the same query.
    vi.mocked(getDefaultRemarkLicense).mockResolvedValue(CC_BY);
    const licenseFor = remarkLicenseResolver(DID);
    await Promise.all([licenseFor(), licenseFor(), licenseFor()]);
    await licenseFor();
    expect(getDefaultRemarkLicense).toHaveBeenCalledTimes(1);
  });
});

describe('deleteRemark', () => {
  test('deletes the PDS record and the mirror row', async () => {
    await deleteRemark(REMARK_URI);

    expect(deleteRecord).toHaveBeenCalledWith(REMARK_URI);
    expect(deleteRemarkByAtUri).toHaveBeenCalledWith(REMARK_URI);
  });

  test('still clears the mirror row when the PDS record is already gone', async () => {
    vi.mocked(deleteRecord).mockRejectedValueOnce(new Error('RecordNotFound'));

    await deleteRemark(REMARK_URI);

    expect(deleteRemarkByAtUri).toHaveBeenCalledWith(REMARK_URI);
  });

  test('rethrows an auth failure', async () => {
    vi.mocked(deleteRecord).mockRejectedValueOnce(new PdsSessionExpiredError());

    await expect(deleteRemark(REMARK_URI)).rejects.toBeInstanceOf(
      PdsSessionExpiredError,
    );
  });
});
