// What a survey's owner can do about an occurrence whose accepted taxon no
// longer fits its target (https://tangled.org/cuanto.bio/cuanto.bio/issues/122).
// Computed when the owner asks rather than at ingest, since only they need it.
import type { Main as AtOccurrence } from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence.defs';
import { getIdentificationsByOccurrenceUri } from '$lib/server/db/identifications';
import {
  getTaxonTargetsInForce,
  type TaxonMismatchDetails,
} from '$lib/server/db/taxon-mismatches';
import { resolveInatAncestry } from '$lib/server/taxon-scope';
import { inatTaxonNumber } from '$lib/targets.svelte';
import type {
  CandidateTarget,
  IdentificationOption,
  TaxonMismatchOptions,
} from '$lib/taxonMismatches';

export async function getTaxonMismatchOptions(
  occurrence: { at_uri: string; record: AtOccurrence },
  details: TaxonMismatchDetails,
): Promise<TaxonMismatchOptions> {
  const idents = await getIdentificationsByOccurrenceUri(occurrence.at_uri);
  const identifications: IdentificationOption[] = idents.map((i) => ({
    identificationUri: i.at_uri,
    scientificName: i.record.scientificName,
    ...(i.record.vernacularName
      ? { vernacularName: i.record.vernacularName }
      : {}),
  }));

  let original: TaxonMismatchOptions['original'];
  // One indexed without a check and flagged on a later edit has its current
  // taxon stored as the one it had before; relinking to that changes nothing.
  if (details.taxonID && details.taxonID !== occurrence.record.taxonID) {
    const acceptedUri = details.acceptedIdentificationID?.uri;
    const acceptedIdent = acceptedUri
      ? idents.find((i) => i.at_uri === acceptedUri)
      : undefined;
    // An identification can't be accepted again once it's gone.
    if (!acceptedUri || acceptedIdent) {
      original = acceptedIdent
        ? { scientificName: acceptedIdent.record.scientificName }
        : {};
    }
  }

  const targets = occurrence.record.eventID
    ? await getTaxonTargetsInForce(occurrence.record.eventID)
    : [];
  // Each identification's lookup is independent, so they run together.
  const matchedByIdent = await Promise.all(
    idents.map(async (i) => {
      const { taxonID } = i.record;
      if (!taxonID) return [];
      // Kept as the promise so a failed (null) lookup isn't repeated per target.
      let ancestry: Promise<number[] | null> | undefined;
      const matched: CandidateTarget[] = [];
      for (const t of targets) {
        if (t.taxon_id !== taxonID) {
          const targetInatId = inatTaxonNumber(t.taxon_id);
          if (!targetInatId) continue;
          ancestry ??= resolveInatAncestry({
            taxonID,
            scientificName: i.record.scientificName,
            taxonRank: i.record.taxonRank,
            kingdom: i.record.kingdom,
          });
          if (!(await ancestry)?.includes(targetInatId)) continue;
        }
        matched.push({
          surveyTargetUri: t.survey_target_uri,
          protocolTargetUri: t.protocol_target_uri,
        });
      }
      return matched;
    }),
  );
  const candidates: TaxonMismatchOptions['candidates'] = [];
  for (const [index, all] of matchedByIdent.entries()) {
    // Accepting the original identification toward the target the occurrence
    // already counts toward is what relinking the original does, so it isn't
    // offered twice.
    const matched = original
      ? all.filter(
          (t) =>
            !(
              idents[index].at_uri === details.acceptedIdentificationID?.uri &&
              t.surveyTargetUri === occurrence.record.surveyTargetID
            ),
        )
      : all;
    if (matched.length > 0) {
      candidates.push({ ...identifications[index], targets: matched });
    }
  }

  return {
    ...(original ? { original } : {}),
    candidates,
    identifications,
    // A taxon_removed occurrence counting toward a target with no accepted
    // taxon isn't a state worth keeping.
    canKeep: details.reason === 'out_of_scope',
  };
}
