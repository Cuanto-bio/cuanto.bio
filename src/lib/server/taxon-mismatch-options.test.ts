import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/db/identifications', () => ({
  getIdentificationsByOccurrenceUri: vi.fn(() => Promise.resolve([])),
}));

vi.mock('$lib/server/db/taxon-mismatches', () => ({
  getTaxonTargetsInForce: vi.fn(() => Promise.resolve([])),
}));

vi.mock('$lib/server/taxon-scope', () => ({
  resolveInatAncestry: vi.fn(() => Promise.resolve(null)),
}));

import type { Main as AtOccurrence } from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence.defs';
import { getIdentificationsByOccurrenceUri } from '$lib/server/db/identifications';
import { getTaxonTargetsInForce } from '$lib/server/db/taxon-mismatches';
import { resolveInatAncestry } from '$lib/server/taxon-scope';
import { getTaxonMismatchOptions } from './taxon-mismatch-options';

const DID = 'did:plc:alice';
const OCC = `at://${DID}/bio.lexicons.temp.v0-1.occurrence/o1`;
const SURVEY = `at://${DID}/bio.cuanto.survey/s1`;
const INAT = (id: number) => `https://www.inaturalist.org/taxa/${id}`;
const identUri = (rkey: string) =>
  `at://${DID}/bio.lexicons.temp.v0-1.identification/${rkey}`;

const occurrence = {
  at_uri: OCC,
  record: {
    $type: 'bio.lexicons.temp.v0-1.occurrence',
    eventID: SURVEY,
    surveyTargetID: `at://${DID}/bio.cuanto.surveyTarget/a`,
    taxonID: INAT(30),
  } as unknown as AtOccurrence,
};

function ident(rkey: string, taxonID: string | undefined, name: string) {
  return {
    at_uri: identUri(rkey),
    did: DID,
    record: {
      $type: 'bio.lexicons.temp.v0-1.identification',
      occurrence: { uri: OCC, cid: 'bafy' },
      scientificName: name,
      taxonRank: 'species',
      ...(taxonID ? { taxonID } : {}),
    },
  } as never;
}

function candidateTarget(rkey: string) {
  return {
    surveyTargetUri: `at://${DID}/bio.cuanto.surveyTarget/${rkey}`,
    protocolTargetUri: `at://${DID}/bio.cuanto.protocolTarget/${rkey}`,
  };
}

function target(rkey: string, taxonId: number) {
  return {
    survey_target_uri: `at://${DID}/bio.cuanto.surveyTarget/${rkey}`,
    protocol_target_uri: `at://${DID}/bio.cuanto.protocolTarget/${rkey}`,
    taxon_id: INAT(taxonId),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('getTaxonMismatchOptions', () => {
  test('offers each identification matching a target in force', async () => {
    vi.mocked(getIdentificationsByOccurrenceUri).mockResolvedValueOnce([
      ident('i1', INAT(10), 'Species a'),
      ident('i2', INAT(21), 'Species b1'),
      ident('i3', INAT(30), 'Species c'),
    ]);
    vi.mocked(getTaxonTargetsInForce).mockResolvedValueOnce([
      target('a', 10),
      target('genusB', 20),
      target('b1', 21),
    ]);
    // Species b1 (21) is in genus B (20); Species c (30) is in neither.
    vi.mocked(resolveInatAncestry).mockImplementation(async ({ taxonID }) =>
      taxonID === INAT(21) ? [1, 20, 21] : [1, 99, 30],
    );

    const options = await getTaxonMismatchOptions(occurrence, {
      reason: 'out_of_scope',
    });

    expect(getTaxonTargetsInForce).toHaveBeenCalledWith(SURVEY);
    expect(options.candidates).toEqual([
      {
        identificationUri: identUri('i1'),
        scientificName: 'Species a',
        targets: [candidateTarget('a')],
      },
      {
        identificationUri: identUri('i2'),
        scientificName: 'Species b1',
        targets: [candidateTarget('genusB'), candidateTarget('b1')],
      },
    ]);
  });

  test('needs no lookup for an identification of a target taxon', async () => {
    vi.mocked(getIdentificationsByOccurrenceUri).mockResolvedValueOnce([
      ident('i1', INAT(10), 'Species a'),
    ]);
    vi.mocked(getTaxonTargetsInForce).mockResolvedValueOnce([target('a', 10)]);
    const options = await getTaxonMismatchOptions(occurrence, {
      reason: 'out_of_scope',
    });
    expect(options.candidates).toHaveLength(1);
    expect(resolveInatAncestry).not.toHaveBeenCalled();
  });

  test("looks up an identification's taxon once, even when it fails", async () => {
    vi.mocked(getIdentificationsByOccurrenceUri).mockResolvedValueOnce([
      ident('i1', INAT(30), 'Species c'),
    ]);
    vi.mocked(getTaxonTargetsInForce).mockResolvedValueOnce([
      target('a', 10),
      target('b', 20),
      target('c', 40),
    ]);
    vi.mocked(resolveInatAncestry).mockResolvedValue(null);
    const options = await getTaxonMismatchOptions(occurrence, {
      reason: 'out_of_scope',
    });
    expect(options.candidates).toEqual([]);
    expect(resolveInatAncestry).toHaveBeenCalledTimes(1);
  });

  test('offers every identification for making it incidental', async () => {
    vi.mocked(getIdentificationsByOccurrenceUri).mockResolvedValueOnce([
      ident('i1', INAT(10), 'Species a'),
      ident('i2', undefined, 'Unnamed thing'),
    ]);
    const options = await getTaxonMismatchOptions(occurrence, {
      reason: 'out_of_scope',
    });
    expect(options.identifications).toEqual([
      { identificationUri: identUri('i1'), scientificName: 'Species a' },
      { identificationUri: identUri('i2'), scientificName: 'Unnamed thing' },
    ]);
    expect(options.candidates).toEqual([]);
  });

  test('does not offer relinking the original as a candidate too', async () => {
    const orig = ident('orig', INAT(10), 'Species a');
    vi.mocked(getIdentificationsByOccurrenceUri).mockResolvedValueOnce([orig]);
    vi.mocked(getTaxonTargetsInForce).mockResolvedValueOnce([
      target('a', 10),
      target('genusA', 9),
    ]);
    vi.mocked(resolveInatAncestry).mockResolvedValue([1, 9, 10]);
    const options = await getTaxonMismatchOptions(
      {
        ...occurrence,
        record: {
          ...occurrence.record,
          surveyTargetID: target('a', 10).survey_target_uri,
        } as AtOccurrence,
      },
      {
        reason: 'taxon_removed',
        taxonID: INAT(10),
        acceptedIdentificationID: { uri: identUri('orig'), cid: 'bafy' },
      },
    );
    expect(options.original).toEqual({ scientificName: 'Species a' });
    // Its own target is what "relink the original" restores; another target
    // it fits is still a distinct choice.
    expect(options.candidates).toEqual([
      {
        identificationUri: identUri('orig'),
        scientificName: 'Species a',
        targets: [candidateTarget('genusA')],
      },
    ]);
  });

  test('offers the original taxon while its identification exists', async () => {
    vi.mocked(getIdentificationsByOccurrenceUri).mockResolvedValue([
      ident('orig', INAT(10), 'Species a'),
    ]);
    const original = {
      reason: 'taxon_removed' as const,
      taxonID: INAT(10),
      acceptedIdentificationID: { uri: identUri('orig'), cid: 'bafy' },
    };
    expect(
      (await getTaxonMismatchOptions(occurrence, original)).original,
    ).toEqual({ scientificName: 'Species a' });
    expect(
      (
        await getTaxonMismatchOptions(occurrence, {
          ...original,
          acceptedIdentificationID: { uri: identUri('gone'), cid: 'bafy' },
        })
      ).original,
    ).toBeUndefined();
    expect(
      (await getTaxonMismatchOptions(occurrence, { reason: 'out_of_scope' }))
        .original,
    ).toBeUndefined();
  });

  test('does not offer an original taxon the occurrence still has', async () => {
    // As when it was indexed without a check and flagged on a later edit.
    expect(
      (
        await getTaxonMismatchOptions(occurrence, {
          reason: 'out_of_scope',
          taxonID: occurrence.record.taxonID,
        })
      ).original,
    ).toBeUndefined();
  });

  test('only lets an out_of_scope flag be kept', async () => {
    expect(
      (await getTaxonMismatchOptions(occurrence, { reason: 'out_of_scope' }))
        .canKeep,
    ).toBe(true);
    expect(
      (await getTaxonMismatchOptions(occurrence, { reason: 'taxon_removed' }))
        .canKeep,
    ).toBe(false);
  });
});
