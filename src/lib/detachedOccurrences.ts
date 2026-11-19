// Display helpers for occurrences edited outside cuanto so they no longer
// belong to their survey (https://tangled.org/cuanto.bio/cuanto.bio/issues/121).
import type { TaxonProp } from '$lib/components/Taxon.svelte';
import type {
  Occurrence,
  OccurrenceDetachment,
  Target,
  TaxonScope,
  VerbatimScope,
} from '$lib/offline/db';

/**
 * What to call a detached occurrence: the target it used to count toward, since
 * that's how the survey listed it, or else its identification. Also names a
 * flagged one (issue #122) by the target it counts toward.
 */
export function detachedOccurrenceTaxon(
  occurrence: Occurrence,
  targets: Target[],
): { taxon?: TaxonProp; verbatimTargetScope?: string } {
  const target = occurrence.protocolTargetUri
    ? targets.find((t) => t.atUri === occurrence.protocolTargetUri)
    : undefined;
  const scope = target?.record.scope ?? [];
  const taxonScope = scope.find((s) => s.$type?.endsWith('#taxonScope')) as
    | TaxonScope
    | undefined;
  if (taxonScope) return { taxon: taxonScope };
  const verbatimScope = scope.find((s) =>
    s.$type?.endsWith('#verbatimScope'),
  ) as VerbatimScope | undefined;
  if (verbatimScope)
    return { verbatimTargetScope: verbatimScope.verbatimTargetScope };
  if (occurrence.identification) return { taxon: occurrence.identification };
  return {};
}

export function detachmentSummary(
  reason: OccurrenceDetachment['reason'],
): string {
  return reason === 'foreign_survey'
    ? "Moved to another user's survey outside cuanto"
    : 'Removed from this survey outside cuanto';
}
