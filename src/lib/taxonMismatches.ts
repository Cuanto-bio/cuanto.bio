// Display helpers for occurrences whose accepted taxon no longer fits their
// survey target (https://tangled.org/cuanto.bio/cuanto.bio/issues/122).
import type { OccurrenceTaxonMismatch } from '$lib/offline/db';

export function taxonMismatchSummary(
  reason: OccurrenceTaxonMismatch['reason'],
): string {
  return reason === 'taxon_removed'
    ? 'Its accepted taxon was removed outside cuanto'
    : 'Its taxon was changed outside cuanto to one outside this target';
}

// What the owner can resolve a flagged occurrence to; see
// getTaxonMismatchOptions.
export interface IdentificationOption {
  identificationUri: string;
  scientificName: string;
  vernacularName?: string;
}

export interface CandidateTarget {
  surveyTargetUri: string;
  protocolTargetUri: string;
}

export interface TaxonMismatchOptions {
  // Present when the taxon the occurrence had can be restored.
  original?: { scientificName?: string };
  // Identifications whose taxon is or falls within one or more of the
  // surveyor's targets in force on the survey date, with those targets.
  candidates: (IdentificationOption & { targets: CandidateTarget[] })[];
  // Every identification, for choosing which to accept when made incidental.
  identifications: IdentificationOption[];
  canKeep: boolean;
}
