// Flags, at ingest, occurrences whose accepted taxon no longer fits the survey
// target they count toward (https://tangled.org/cuanto.bio/cuanto.bio/issues/122).
//
// Only the occurrence's own taxonID / acceptedIdentificationID say which taxon
// its owner accepts. Identification records are never taken as the accepted
// taxon; one only supplies the name of a non-iNat taxonID it accepts.
import type { Main as AtIdentification } from '$lib/lexicons/bio/lexicons/temp/v0-1/identification.defs';
import type { Main as AtOccurrence } from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence.defs';
import { getIdentificationRecord } from '$lib/server/db/identifications';
import {
  clearTaxonMismatch,
  flagTaxonMismatch,
  getFlaggedOccurrencesAccepting,
  getTargetedOccurrencesWithTaxon,
  getTargetTaxonID,
  getTaxonMismatch,
  type IndexedTaxon,
} from '$lib/server/db/taxon-mismatches';
import logger from '$lib/server/logger';
import { fetchAtRecord } from '$lib/server/pds';
import { isWithinTarget, type TaxonToResolve } from '$lib/server/taxon-scope';
import { inatTaxonNumber } from '$lib/targets.svelte';

const log = logger.child({ component: 'occurrence-taxon-check' });

type IdentificationNames = Pick<
  AtIdentification,
  'taxonID' | 'scientificName' | 'taxonRank' | 'kingdom'
>;

/**
 * The accepted identification, from the index or else its author's PDS: it
 * may not have been delivered yet, or ever, if tap doesn't follow its repo.
 * Null if neither has it.
 */
async function acceptedIdentification(
  uri: string,
): Promise<IdentificationNames | null> {
  const indexed = await getIdentificationRecord(uri);
  if (indexed) return indexed;
  try {
    const fetched = await fetchAtRecord(uri);
    return (fetched?.value as IdentificationNames | undefined) ?? null;
  } catch (err) {
    log.warn({ err, uri }, 'failed to fetch accepted identification');
    return null;
  }
}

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
    const ident = await acceptedIdentification(accepted);
    // Without its name the taxon can't be resolved, and is flagged like any
    // failed lookup; it's checked again if the identification arrives.
    if (ident && (!ident.taxonID || ident.taxonID === taxonID)) {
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

/**
 * Checks again flagged occurrences that accept an identification just
 * indexed, whose name may resolve a taxon an earlier check couldn't.
 */
export async function recheckOccurrencesForIdentification(
  identificationUri: string,
): Promise<void> {
  const occurrences = await getFlaggedOccurrencesAccepting(identificationUri);
  for (const o of occurrences) {
    // Already flagged, so the taxon it had before is stored; no prior needed.
    await checkOccurrenceTaxon(o.at_uri, o.record, null);
  }
}

/**
 * Checks every indexed targeted occurrence that has a taxonID, catching
 * re-identifications indexed before ingest checked them. One without a
 * taxonID can't be judged: its index row no longer says whether it ever had
 * one. Each is checked with no prior, since the taxon it had before isn't
 * known; an occurrence already flagged keeps what its flag stored.
 */
export async function recheckAllOccurrenceTaxa(): Promise<{
  checked: number;
  failed: number;
}> {
  const occurrences = await getTargetedOccurrencesWithTaxon();
  let checked = 0;
  let failed = 0;
  // One at a time, to go easy on iNat and GBIF.
  for (const o of occurrences) {
    try {
      await checkOccurrenceTaxon(o.at_uri, o.record, null);
      checked++;
    } catch (err) {
      log.error({ err, atUri: o.at_uri }, 'taxon recheck failed');
      failed++;
    }
  }
  return { checked, failed };
}
