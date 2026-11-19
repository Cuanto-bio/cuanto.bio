// record_issues of kind occurrence_taxon_mismatch: an occurrence whose
// accepted taxon no longer fits the survey target it counts toward
// (https://tangled.org/cuanto.bio/cuanto.bio/issues/122). Unlike a detached
// occurrence, a flagged one still counts in its survey.
import type { Main as AtOccurrence } from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence.defs.js';
import type { OccurrenceTaxonMismatch } from '$lib/offline/db';
import sql from './index.js';

export const TAXON_MISMATCH_KIND = 'occurrence_taxon_mismatch';

/**
 * What's stored in details. Two markers hide a flag from the owner without
 * forgetting what the occurrence had before:
 *   keptTaxonID            the owner chose to keep this taxon; a later change
 *                          to another out-of-scope taxon flags it again
 *   pendingIdentification  the taxon can only be checked by its accepted
 *                          identification's name, which isn't indexed yet
 */
export interface TaxonMismatchDetails extends OccurrenceTaxonMismatch {
  keptTaxonID?: string;
  pendingIdentification?: boolean;
}

// The accepted taxon an occurrence had, as indexed.
export type IndexedTaxon = Pick<
  OccurrenceTaxonMismatch,
  'taxonID' | 'acceptedIdentificationID'
>;

export async function getIndexedTaxon(
  atUri: string,
): Promise<IndexedTaxon | null> {
  const [row] = await sql<{ record: AtOccurrence }[]>`
    SELECT record FROM occurrences WHERE at_uri = ${atUri}
  `;
  if (!row) return null;
  const { taxonID, acceptedIdentificationID } = row.record;
  return {
    ...(taxonID ? { taxonID } : {}),
    ...(acceptedIdentificationID ? { acceptedIdentificationID } : {}),
  };
}

export async function getTaxonMismatch(
  atUri: string,
): Promise<TaxonMismatchDetails | null> {
  const [row] = await sql<{ details: TaxonMismatchDetails }[]>`
    SELECT details FROM record_issues
    WHERE at_uri = ${atUri} AND kind = ${TAXON_MISMATCH_KIND}
  `;
  return row?.details ?? null;
}

/**
 * The taxonID of the protocol target a surveyTarget stands for: undefined if
 * the surveyTarget isn't indexed, null if its target has no taxon (a verbatim
 * target).
 */
export async function getTargetTaxonID(
  surveyTargetUri: string,
): Promise<string | null | undefined> {
  const [row] = await sql<{ taxon_id: string | null }[]>`
    SELECT
      CASE WHEN pt.record->'scope'->0->>'$type' LIKE '%#taxonScope'
        THEN pt.record->'scope'->0->>'taxonID'
      END AS taxon_id
    FROM survey_targets st
    JOIN protocol_targets pt ON pt.at_uri = st.protocol_target_uri
    WHERE st.at_uri = ${surveyTargetUri}
  `;
  return row ? row.taxon_id : undefined;
}

/**
 * Flags an occurrence. The first detection stores the accepted taxon it had
 * before (prior); a later one only changes the reason, since by then its
 * record has already lost them. Flagging again un-hides a kept or pending
 * flag. detected_at moves when the reason changes or the flag reappears, since
 * the UI shows the date with the reason.
 */
export async function flagTaxonMismatch(
  atUri: string,
  reason: OccurrenceTaxonMismatch['reason'],
  prior: IndexedTaxon | null,
  { pending = false }: { pending?: boolean } = {},
): Promise<void> {
  const details: TaxonMismatchDetails = {
    reason,
    ...prior,
    ...(pending ? { pendingIdentification: true } : {}),
  };
  const update = {
    reason,
    ...(pending ? { pendingIdentification: true } : {}),
  };
  await sql`
    INSERT INTO record_issues (at_uri, kind, details)
    VALUES (
      ${atUri},
      ${TAXON_MISMATCH_KIND},
      ${sql.json(details as unknown as Parameters<typeof sql.json>[0])}
    )
    ON CONFLICT (at_uri, kind) DO UPDATE SET
      details = (record_issues.details - 'keptTaxonID' - 'pendingIdentification')
        || ${sql.json(update)},
      detected_at = CASE
        WHEN record_issues.details->>'reason' IS DISTINCT FROM ${reason}::text
          OR record_issues.details ?| array['keptTaxonID', 'pendingIdentification']
        THEN now()
        ELSE record_issues.detected_at
      END
  `;
}

// The owner chose to keep the occurrence's current taxon.
export async function keepTaxonMismatch(
  atUri: string,
  taxonID: string,
): Promise<void> {
  await sql`
    UPDATE record_issues
    SET details = details || ${sql.json({ keptTaxonID: taxonID })}
    WHERE at_uri = ${atUri} AND kind = ${TAXON_MISMATCH_KIND}
  `;
}

export async function clearTaxonMismatch(atUri: string): Promise<void> {
  await sql`
    DELETE FROM record_issues
    WHERE at_uri = ${atUri} AND kind = ${TAXON_MISMATCH_KIND}
  `;
}

// Occurrences whose flag waits on this identification being indexed.
export async function getOccurrencesAwaitingIdentification(
  identificationUri: string,
): Promise<{ at_uri: string; record: AtOccurrence }[]> {
  return sql<{ at_uri: string; record: AtOccurrence }[]>`
    SELECT o.at_uri, o.record
    FROM record_issues ri
    JOIN occurrences o ON o.at_uri = ri.at_uri
    WHERE ri.kind = ${TAXON_MISMATCH_KIND}
      AND ri.details ? 'pendingIdentification'
      AND o.record->'acceptedIdentificationID'->>'uri' = ${identificationUri}
  `;
}

export interface TargetInForce {
  survey_target_uri: string;
  protocol_target_uri: string;
  taxon_id: string;
}

/**
 * The surveyor's taxon targets in force on the survey's date, by the same
 * [created_at, retired_at) window synthesized absences use.
 */
export async function getTaxonTargetsInForce(
  surveyUri: string,
): Promise<TargetInForce[]> {
  return sql<TargetInForce[]>`
    SELECT
      st.at_uri AS survey_target_uri,
      st.protocol_target_uri,
      pt.record->'scope'->0->>'taxonID' AS taxon_id
    FROM surveys s
    JOIN survey_targets st
      ON st.did = s.did AND st.protocol_uri = s.protocol_uri
    JOIN protocol_targets pt ON pt.at_uri = st.protocol_target_uri
    WHERE s.at_uri = ${surveyUri}
      AND pt.record->'scope'->0->>'$type' LIKE '%#taxonScope'
      AND pt.record->'scope'->0->>'taxonID' IS NOT NULL
      AND (
        st.created_at IS NULL
        OR st.created_at <= COALESCE(s.event_date, s.created_at)
      )
      AND (
        st.retired_at IS NULL
        OR COALESCE(s.event_date, s.created_at) < st.retired_at
      )
    ORDER BY st.at_uri
  `;
}
