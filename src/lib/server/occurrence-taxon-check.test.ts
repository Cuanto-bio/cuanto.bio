import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/db/taxon-mismatches', () => ({
  clearTaxonMismatch: vi.fn(),
  flagTaxonMismatch: vi.fn(),
  getTargetTaxonID: vi.fn(),
  getTaxonMismatch: vi.fn(() => Promise.resolve(null)),
  getFlaggedOccurrencesAccepting: vi.fn(() => Promise.resolve([])),
  getTargetedOccurrencesWithTaxon: vi.fn(() => Promise.resolve([])),
}));

vi.mock('$lib/server/pds', () => ({
  fetchAtRecord: vi.fn(() => Promise.resolve(null)),
}));

vi.mock('$lib/server/db/identifications', () => ({
  getIdentificationRecord: vi.fn(() => Promise.resolve(null)),
}));

vi.mock('$lib/server/taxon-scope', () => ({
  isWithinTarget: vi.fn(() => Promise.resolve(false)),
}));

import type { Main as AtOccurrence } from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence.defs';
import { getIdentificationRecord } from '$lib/server/db/identifications';
import {
  clearTaxonMismatch,
  flagTaxonMismatch,
  getFlaggedOccurrencesAccepting,
  getTargetedOccurrencesWithTaxon,
  getTargetTaxonID,
  getTaxonMismatch,
} from '$lib/server/db/taxon-mismatches';
import { fetchAtRecord } from '$lib/server/pds';
import { isWithinTarget } from '$lib/server/taxon-scope';
import {
  checkOccurrenceTaxon,
  recheckAllOccurrenceTaxa,
  recheckOccurrencesForIdentification,
} from './occurrence-taxon-check';

const OCC = 'at://did:plc:alice/bio.lexicons.temp.v0-1.occurrence/o1';
const TARGET = 'at://did:plc:alice/bio.cuanto.surveyTarget/t1';
const IDENT = 'at://did:plc:alice/bio.lexicons.temp.v0-1.identification/i1';
const A = 'https://www.inaturalist.org/taxa/1001';
const B = 'https://www.inaturalist.org/taxa/1002';
const GBIF_B = 'https://www.gbif.org/species/5002';
const ACCEPTED = { uri: IDENT, cid: 'bafyident' };

function occurrence(fields: Record<string, unknown> = {}): AtOccurrence {
  return {
    $type: 'bio.lexicons.temp.v0-1.occurrence',
    eventID: 'at://did:plc:alice/bio.cuanto.survey/s1',
    surveyTargetID: TARGET,
    ...fields,
  } as unknown as AtOccurrence;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getTargetTaxonID).mockResolvedValue(A);
});

describe('checkOccurrenceTaxon', () => {
  test('clears the flag on an occurrence that counts toward no target', async () => {
    await checkOccurrenceTaxon(
      OCC,
      occurrence({ surveyTargetID: undefined, taxonID: B }),
      { taxonID: A },
    );
    expect(clearTaxonMismatch).toHaveBeenCalledWith(OCC);
    expect(flagTaxonMismatch).not.toHaveBeenCalled();
  });

  test('flags an update that removes the taxonID the indexed record had', async () => {
    const prior = { taxonID: A, acceptedIdentificationID: ACCEPTED };
    await checkOccurrenceTaxon(OCC, occurrence(), prior);
    expect(flagTaxonMismatch).toHaveBeenCalledWith(OCC, 'taxon_removed', prior);
  });

  test('leaves an occurrence that never had a taxonID alone', async () => {
    await checkOccurrenceTaxon(OCC, occurrence(), {});
    await checkOccurrenceTaxon(OCC, occurrence(), null);
    expect(flagTaxonMismatch).not.toHaveBeenCalled();
    expect(clearTaxonMismatch).not.toHaveBeenCalled();
  });

  test("clears the flag without a lookup when the taxon is the target's", async () => {
    await checkOccurrenceTaxon(OCC, occurrence({ taxonID: A }), {});
    expect(clearTaxonMismatch).toHaveBeenCalledWith(OCC);
    expect(isWithinTarget).not.toHaveBeenCalled();
  });

  test("flags a taxon outside the target's scope", async () => {
    const prior = { taxonID: A, acceptedIdentificationID: ACCEPTED };
    await checkOccurrenceTaxon(OCC, occurrence({ taxonID: B }), prior);
    expect(isWithinTarget).toHaveBeenCalledWith({ taxonID: B }, A);
    expect(flagTaxonMismatch).toHaveBeenCalledWith(OCC, 'out_of_scope', prior);
  });

  test("clears the flag for a taxon within the target's scope", async () => {
    vi.mocked(isWithinTarget).mockResolvedValueOnce(true);
    await checkOccurrenceTaxon(OCC, occurrence({ taxonID: B }), {
      taxonID: B,
    });
    expect(clearTaxonMismatch).toHaveBeenCalledWith(OCC);
    expect(flagTaxonMismatch).not.toHaveBeenCalled();
  });

  test('does not flag again a taxon the owner chose to keep', async () => {
    vi.mocked(getTaxonMismatch).mockResolvedValueOnce({
      reason: 'out_of_scope',
      taxonID: A,
      keptTaxonID: B,
    });
    await checkOccurrenceTaxon(OCC, occurrence({ taxonID: B }), {
      taxonID: B,
    });
    expect(isWithinTarget).not.toHaveBeenCalled();
    expect(flagTaxonMismatch).not.toHaveBeenCalled();
    expect(clearTaxonMismatch).not.toHaveBeenCalled();
  });

  test('flags a kept occurrence whose taxon changed again', async () => {
    vi.mocked(getTaxonMismatch).mockResolvedValueOnce({
      reason: 'out_of_scope',
      taxonID: A,
      keptTaxonID: B,
    });
    const C = 'https://www.inaturalist.org/taxa/1003';
    await checkOccurrenceTaxon(OCC, occurrence({ taxonID: C }), {
      taxonID: B,
    });
    expect(flagTaxonMismatch).toHaveBeenCalledWith(OCC, 'out_of_scope', {
      taxonID: B,
    });
  });

  test('resolves a GBIF taxon by its accepted identification', async () => {
    vi.mocked(getIdentificationRecord).mockResolvedValueOnce({
      taxonID: GBIF_B,
      scientificName: 'Taxon b',
      taxonRank: 'species',
      kingdom: 'Animalia',
    } as never);
    await checkOccurrenceTaxon(
      OCC,
      occurrence({ taxonID: GBIF_B, acceptedIdentificationID: ACCEPTED }),
      { taxonID: A },
    );
    expect(getIdentificationRecord).toHaveBeenCalledWith(IDENT);
    expect(isWithinTarget).toHaveBeenCalledWith(
      {
        taxonID: GBIF_B,
        scientificName: 'Taxon b',
        taxonRank: 'species',
        kingdom: 'Animalia',
      },
      A,
    );
  });

  test('does not name a GBIF taxon after an identification of another taxon', async () => {
    vi.mocked(getIdentificationRecord).mockResolvedValueOnce({
      taxonID: 'https://www.gbif.org/species/1',
      scientificName: 'Something else',
      taxonRank: 'species',
    } as never);
    await checkOccurrenceTaxon(
      OCC,
      occurrence({ taxonID: GBIF_B, acceptedIdentificationID: ACCEPTED }),
      { taxonID: A },
    );
    expect(isWithinTarget).toHaveBeenCalledWith({ taxonID: GBIF_B }, A);
  });

  test("fetches a GBIF taxon's accepted identification that isn't indexed", async () => {
    vi.mocked(fetchAtRecord).mockResolvedValueOnce({
      cid: 'bafyident',
      value: {
        taxonID: GBIF_B,
        scientificName: 'Taxon b',
        taxonRank: 'species',
      },
    } as never);
    await checkOccurrenceTaxon(
      OCC,
      occurrence({ taxonID: GBIF_B, acceptedIdentificationID: ACCEPTED }),
      { taxonID: A },
    );
    expect(fetchAtRecord).toHaveBeenCalledWith(IDENT);
    expect(isWithinTarget).toHaveBeenCalledWith(
      { taxonID: GBIF_B, scientificName: 'Taxon b', taxonRank: 'species' },
      A,
    );
  });

  test('flags a GBIF taxon whose accepted identification cannot be fetched', async () => {
    vi.mocked(fetchAtRecord).mockRejectedValueOnce(new Error('PDS down'));
    const prior = { taxonID: A };
    await checkOccurrenceTaxon(
      OCC,
      occurrence({ taxonID: GBIF_B, acceptedIdentificationID: ACCEPTED }),
      prior,
    );
    // Unresolvable, like a failed lookup: shown, so the owner can keep it.
    expect(isWithinTarget).toHaveBeenCalledWith({ taxonID: GBIF_B }, A);
    expect(flagTaxonMismatch).toHaveBeenCalledWith(OCC, 'out_of_scope', prior);
  });

  test('leaves the flag alone when the target is not indexed', async () => {
    vi.mocked(getTargetTaxonID).mockResolvedValueOnce(undefined);
    await checkOccurrenceTaxon(OCC, occurrence({ taxonID: B }), {});
    expect(flagTaxonMismatch).not.toHaveBeenCalled();
    expect(clearTaxonMismatch).not.toHaveBeenCalled();
  });

  test('clears the flag for a target with no taxon to compare against', async () => {
    vi.mocked(getTargetTaxonID).mockResolvedValueOnce(null);
    await checkOccurrenceTaxon(OCC, occurrence({ taxonID: B }), {});
    expect(clearTaxonMismatch).toHaveBeenCalledWith(OCC);
  });
});

describe('recheckOccurrencesForIdentification', () => {
  test('rechecks flagged occurrences that accept the identification', async () => {
    const record = occurrence({
      taxonID: GBIF_B,
      acceptedIdentificationID: ACCEPTED,
    });
    vi.mocked(getFlaggedOccurrencesAccepting).mockResolvedValueOnce([
      { at_uri: OCC, record },
    ]);
    vi.mocked(getIdentificationRecord).mockResolvedValueOnce({
      taxonID: GBIF_B,
      scientificName: 'Taxon b',
      taxonRank: 'species',
    } as never);
    vi.mocked(isWithinTarget).mockResolvedValueOnce(true);
    await recheckOccurrencesForIdentification(IDENT);
    expect(getFlaggedOccurrencesAccepting).toHaveBeenCalledWith(IDENT);
    expect(isWithinTarget).toHaveBeenCalledWith(
      { taxonID: GBIF_B, scientificName: 'Taxon b', taxonRank: 'species' },
      A,
    );
    expect(clearTaxonMismatch).toHaveBeenCalledWith(OCC);
  });
});

describe('recheckAllOccurrenceTaxa', () => {
  const OCC2 = 'at://did:plc:bob/bio.lexicons.temp.v0-1.occurrence/o2';

  test('flags an indexed occurrence whose taxon is outside its target', async () => {
    vi.mocked(getTargetedOccurrencesWithTaxon).mockResolvedValueOnce([
      { at_uri: OCC, record: occurrence({ taxonID: B }) },
    ]);
    const result = await recheckAllOccurrenceTaxa();
    expect(isWithinTarget).toHaveBeenCalledWith({ taxonID: B }, A);
    // The taxon it had before the re-identification isn't known.
    expect(flagTaxonMismatch).toHaveBeenCalledWith(OCC, 'out_of_scope', null);
    expect(result).toEqual({ checked: 1, failed: 0 });
  });

  test('keeps going when one check fails', async () => {
    vi.mocked(getTargetedOccurrencesWithTaxon).mockResolvedValueOnce([
      { at_uri: OCC, record: occurrence({ taxonID: B }) },
      { at_uri: OCC2, record: occurrence({ taxonID: B }) },
    ]);
    vi.mocked(isWithinTarget).mockRejectedValueOnce(new Error('iNat down'));
    const result = await recheckAllOccurrenceTaxa();
    expect(flagTaxonMismatch).toHaveBeenCalledTimes(1);
    expect(flagTaxonMismatch).toHaveBeenCalledWith(OCC2, 'out_of_scope', null);
    expect(result).toEqual({ checked: 1, failed: 1 });
  });
});
