// Flags, at ingest, occurrences whose accepted taxon no longer fits the survey
// target they count toward (https://tangled.org/cuanto.bio/cuanto.bio/issues/122).
//
// Only the occurrence's own taxonID / acceptedIdentificationID say which taxon
// its owner accepts. Identification records are never taken as the accepted
// taxon; one only supplies the name of a non-iNat taxonID it accepts.
import type { Main as AtOccurrence } from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence.defs';
import { getIdentificationRecord } from '$lib/server/db/identifications';
import {
  clearTaxonMismatch,
  flagTaxonMismatch,
  getOccurrencesAwaitingIdentification,
  getTargetTaxonID,
  getTaxonMismatch,
  type IndexedTaxon,
} from '$lib/server/db/taxon-mismatches';
import { isWithinTarget, type TaxonToResolve } from '$lib/server/taxon-scope';
import { inatTaxonNumber } from '$lib/targets.svelte';

/**
 * Checks an occurrence just indexed with record. prior is the accepted taxon
 * its indexed row had before, or null if it wasn't indexed.
 */
export async function checkOccurrenceTaxon(
  atUri: string,
  record: AtOccurrence,
  prior: IndexedTaxon | null,
): Promise<void> {
  if (!record.surveyTargetID) {
    await clearTaxonMismatch(atUri);
    return;
  }
  const { taxonID } = record;
  if (!taxonID) {
    // Absence alone isn't a signal: observ.ing-created occurrences often never
    // had a taxonID. Removing one is.
    if (prior?.taxonID) await flagTaxonMismatch(atUri, 'taxon_removed', prior);
    return;
  }

  const targetTaxonID = await getTargetTaxonID(record.surveyTargetID);
  // Not indexed yet: nothing to compare against, so leave things as they are.
  if (targetTaxonID === undefined) return;
  // Every targeted occurrence cuanto writes carries its target's exact taxonID,
  // so this is the usual case and needs no lookup.
  if (targetTaxonID === null || taxonID === targetTaxonID) {
    await clearTaxonMismatch(atUri);
    return;
  }

  const existing = await getTaxonMismatch(atUri);
  if (existing?.keptTaxonID === taxonID) return;

  const taxon: TaxonToResolve = { taxonID };
  const accepted = record.acceptedIdentificationID?.uri;
  // An iNat taxon is looked up by id; any other is matched to one by the name
  // its accepted identification gives it.
  if (!inatTaxonNumber(taxonID) && accepted) {
    const ident = await getIdentificationRecord(accepted);
    if (!ident) {
      await flagTaxonMismatch(atUri, 'out_of_scope', prior, { pending: true });
      return;
    }
    if (!ident.taxonID || ident.taxonID === taxonID) {
      taxon.scientificName = ident.scientificName;
      taxon.taxonRank = ident.taxonRank;
      taxon.kingdom = ident.kingdom;
    }
  }

  // A failed or ambiguous lookup is flagged too; the owner can keep it.
  if (await isWithinTarget(taxon, targetTaxonID)) {
    await clearTaxonMismatch(atUri);
  } else {
    await flagTaxonMismatch(atUri, 'out_of_scope', prior);
  }
}

// Finishes checks that were waiting on this identification being indexed.
export async function recheckOccurrencesForIdentification(
  identificationUri: string,
): Promise<void> {
  const occurrences =
    await getOccurrencesAwaitingIdentification(identificationUri);
  for (const o of occurrences) {
    const { taxonID, acceptedIdentificationID } = o.record;
    await checkOccurrenceTaxon(o.at_uri, o.record, {
      ...(taxonID ? { taxonID } : {}),
      ...(acceptedIdentificationID ? { acceptedIdentificationID } : {}),
    });
  }
}
