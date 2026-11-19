import { didFromAtUri } from '$lib/atUri';
import type { Main as AtProtocolTarget } from '$lib/lexicons/bio/cuanto/protocolTarget.defs.js';
import type { Main as AtSurvey } from '$lib/lexicons/bio/cuanto/survey.defs.js';
import type { Main as AtOccurrence } from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence.defs.js';
import type {
  DetachedOccurrence,
  Occurrence,
  OccurrenceDetachment,
  OccurrenceTaxonMismatch,
  Survey,
} from '$lib/offline/db';
import type { SurveyParams } from '$lib/surveys.js';
import { getIdentificationsForOccurrences } from './identifications.js';
import sql from './index.js';
import { attachMedia } from './media.js';
import { getRemarksByUris } from './remarks.js';

function extractSurveyCoords(
  record: AtSurvey,
): { lat: number; lon: number } | null {
  const locations = record.location?.locations;
  if (!locations) return null;
  for (const loc of locations) {
    if ('latitude' in loc && 'longitude' in loc) {
      return parseCoords(loc.latitude as string, loc.longitude as string);
    }
  }
  return null;
}

interface SurveyRow {
  at_uri: string;
  did: string;
  rkey: string;
  handle: string;
  avatar_url: string | null;
  protocol_handle: string;
  protocol_rkey: string;
  protocol_title: string;
  record: AtSurvey;
}

interface OccurrenceRowForSurvey {
  at_uri: string;
  survey_uri: string;
  record: AtOccurrence;
  // Resolved from the surveyor's surveyTarget; the canonical protocolTarget URI
  // used to relate occurrences to a protocol's targets. Not part of the lexicon
  // record (an app-level convenience). Optional so test fixtures can omit it.
  protocol_target_uri?: string | null;
  // Set when the occurrence is flagged as no longer fitting its target
  // (https://tangled.org/cuanto.bio/cuanto.bio/issues/122). Optional for the
  // same reason.
  taxon_mismatch?: OccurrenceTaxonMismatch | null;
  taxon_mismatch_at?: Date | null;
}

interface ProtocolTargetRow {
  at_uri: string;
  record: AtProtocolTarget;
}

const surveysFromJoin = sql`
  SELECT
    s.at_uri,
    s.did,
    s.rkey,
    u.handle,
    u.avatar_url,
    pu.handle           AS protocol_handle,
    sp.rkey             AS protocol_rkey,
    sp.record->>'title' AS protocol_title,
    s.record
  FROM surveys s
  JOIN survey_protocols sp ON sp.at_uri = s.protocol_uri
  JOIN users pu ON pu.did = sp.did
  JOIN users u  ON u.did  = s.did
`;

export async function getSurveysByDid(
  did: string,
  limit?: number,
): Promise<SurveyRow[]> {
  return sql<SurveyRow[]>`
    ${surveysFromJoin}
    WHERE s.did = ${did}
    ORDER BY s.created_at DESC NULLS LAST
    ${limit != null ? sql`LIMIT ${limit}` : sql``}
  `;
}

async function getSurveyByDidAndRkey(
  did: string,
  rkey: string,
): Promise<SurveyRow | null> {
  const [row] = await sql<SurveyRow[]>`
    ${surveysFromJoin}
    WHERE s.did = ${did} AND s.rkey = ${rkey}
    LIMIT 1
  `;
  return row ?? null;
}

export async function getOccurrencesForSurveys(
  surveyUris: string[],
): Promise<OccurrenceRowForSurvey[]> {
  if (surveyUris.length === 0) return [];
  return sql<OccurrenceRowForSurvey[]>`
    SELECT
      o.at_uri,
      o.survey_uri,
      o.record,
      st.protocol_target_uri,
      ri.details AS taxon_mismatch,
      ri.detected_at AS taxon_mismatch_at
    FROM survey_occurrences o
    LEFT JOIN survey_targets st ON st.at_uri = o.record->>'surveyTargetID'
    -- Kept and pending flags are hidden; see TaxonMismatchDetails.
    LEFT JOIN record_issues ri
      ON ri.at_uri = o.at_uri
      AND ri.kind = 'occurrence_taxon_mismatch'
      AND NOT ri.details ?| array['keptTaxonID', 'pendingIdentification']
    WHERE o.survey_uri = ANY(${surveyUris})
  `;
}

export interface LastSurveyRow {
  target_uri: string;
  survey_date: Date;
  survey_handle: string;
  survey_rkey: string;
}

export type LastSurveyByTargetUri = Record<
  string,
  { date: string; handle: string; rkey: string }
>;

// Most recent survey (across all users) with an occurrence linked to each
// target. Display and ordering both use COALESCE(event_date, created_at) so
// they can never diverge.
export async function getLastSurveyByTargetUris(
  targetUris: string[],
): Promise<LastSurveyRow[]> {
  if (targetUris.length === 0) return [];
  // Occurrences reference each surveyor's own surveyTarget; resolve to the shared
  // protocolTarget URI via survey_targets.protocol_target_uri so callers can key
  // results by protocolTarget.
  return sql<LastSurveyRow[]>`
    SELECT DISTINCT ON (st.protocol_target_uri)
      st.protocol_target_uri               AS target_uri,
      COALESCE(s.event_date, s.created_at) AS survey_date,
      u.handle                             AS survey_handle,
      s.rkey                               AS survey_rkey
    FROM survey_occurrences o
    JOIN survey_targets st ON st.at_uri = o.record->>'surveyTargetID'
    JOIN surveys s ON s.at_uri = o.survey_uri
    JOIN users u   ON u.did    = s.did
    WHERE st.protocol_target_uri = ANY(${targetUris})
    ORDER BY
      st.protocol_target_uri,
      COALESCE(s.event_date, s.created_at) DESC NULLS LAST
  `;
}

export function toLastSurveyMap(rows: LastSurveyRow[]): LastSurveyByTargetUri {
  const map: LastSurveyByTargetUri = {};
  for (const r of rows) {
    map[r.target_uri] = {
      date: r.survey_date.toISOString(),
      handle: r.survey_handle,
      rkey: r.survey_rkey,
    };
  }
  return map;
}

export async function countSurveysByDidAndProtocol(
  did: string,
  protocolUri: string,
): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT COUNT(*)::int AS count FROM surveys
    WHERE did = ${did} AND protocol_uri = ${protocolUri}
  `;
  return row?.count ?? 0;
}

export async function countSurveysByDid(did: string): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT COUNT(*)::int AS count FROM surveys WHERE did = ${did}
  `;
  return row?.count ?? 0;
}

// Across every surveyor, not just one — used to warn a protocol author before
// they delete it (issue #25) how many surveys already reference it.
export async function countSurveysByProtocolUri(
  protocolUri: string,
): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT COUNT(*)::int AS count FROM surveys WHERE protocol_uri = ${protocolUri}
  `;
  return row?.count ?? 0;
}

export function groupOccurrencesBySurvey(
  occurrences: (OccurrenceRowForSurvey & {
    identification?: Occurrence['identification'];
  })[],
): Map<string, Occurrence[]> {
  const map = new Map<string, Occurrence[]>();
  for (const o of occurrences) {
    const list = map.get(o.survey_uri) ?? [];
    list.push({
      atUri: o.at_uri,
      record: o.record,
      protocolTargetUri: o.protocol_target_uri ?? undefined,
      identification: o.identification,
      ...(o.taxon_mismatch && o.taxon_mismatch_at
        ? {
            taxonMismatch: {
              ...o.taxon_mismatch,
              detectedAt: o.taxon_mismatch_at.toISOString(),
            },
          }
        : {}),
    });
    map.set(o.survey_uri, list);
  }
  return map;
}

export function toSurveyResponse(
  surveys: SurveyRow[],
  occurrencesBySurvey: Map<string, Occurrence[]>,
): Survey[] {
  return surveys.map((s) => ({
    atUri: s.at_uri,
    did: s.did,
    rkey: s.rkey,
    handle: s.handle,
    avatarUrl: s.avatar_url ?? undefined,
    protocolHandle: s.protocol_handle,
    protocolRkey: s.protocol_rkey,
    protocolTitle: s.protocol_title,
    record: s.record,
    occurrences: occurrencesBySurvey.get(s.at_uri) ?? [],
  }));
}

export async function getSurveyDetailByHandleAndRkey(
  handle: string,
  rkey: string,
): Promise<Survey | null> {
  const [user] = await sql<{ did: string }[]>`
    SELECT did FROM users WHERE handle = ${handle.toLowerCase()}
  `;
  if (!user) return null;
  const survey = await getSurveyByDidAndRkey(user.did, rkey);
  if (!survey) return null;
  const occurrences = await getOccurrencesForSurveys([survey.at_uri]);
  const incidentalUris = occurrences
    .filter((o) => !o.record.surveyTargetID)
    .map((o) => o.at_uri);
  const identsByOccurrence =
    await getIdentificationsForOccurrences(incidentalUris);
  const occurrencesWithIdents = occurrences.map((o) => ({
    ...o,
    identification: identsByOccurrence.get(o.at_uri),
  }));
  const [detail] = await attachMedia(
    await attachRemarks(
      toSurveyResponse(
        [survey],
        groupOccurrencesBySurvey(occurrencesWithIdents),
      ),
    ),
  );
  const [withDetached] = await attachDetachedOccurrences([detail]);
  return withDetached;
}

interface DetachedOccurrenceRow {
  survey_uri: string;
  at_uri: string;
  record: AtOccurrence;
  protocol_target_uri: string | null;
  details: OccurrenceDetachment;
  detected_at: Date;
}

/**
 * Adds each survey's detachedOccurrences: occurrences indexed under it that
 * were edited elsewhere so they no longer belong to it
 * (https://tangled.org/cuanto.bio/cuanto.bio/issues/121). Their record may have
 * lost its surveyTargetID too, so the target is resolved from the one they had
 * when detached.
 *
 * Every endpoint whose surveys the client caches has to call this, for the
 * reason given at attachRemarks: a payload without them replaces a cached copy
 * that had them, and the owner's survey page renders from that cache.
 */
export async function attachDetachedOccurrences(
  surveys: Survey[],
): Promise<Survey[]> {
  if (surveys.length === 0) return surveys;
  const rows = await sql<DetachedOccurrenceRow[]>`
    SELECT
      o.survey_uri,
      o.at_uri,
      o.record,
      st.protocol_target_uri,
      ri.details,
      ri.detected_at
    FROM occurrences o
    JOIN record_issues ri
      ON ri.at_uri = o.at_uri AND ri.kind = 'occurrence_detached'
    LEFT JOIN survey_targets st ON st.at_uri = ri.details->>'surveyTargetID'
    WHERE o.survey_uri = ANY(${surveys.map((s) => s.atUri)})
    ORDER BY ri.detected_at, o.at_uri
  `;
  const idents = await getIdentificationsForOccurrences(
    rows.map((r) => r.at_uri),
  );
  const bySurvey = new Map<string, DetachedOccurrence[]>();
  for (const r of rows) {
    const list = bySurvey.get(r.survey_uri) ?? [];
    list.push({
      atUri: r.at_uri,
      record: r.record,
      protocolTargetUri: r.protocol_target_uri ?? undefined,
      identification: idents.get(r.at_uri),
      detachment: { ...r.details, detectedAt: r.detected_at.toISOString() },
    });
    bySurvey.set(r.survey_uri, list);
  }
  return surveys.map((s) => ({
    ...s,
    detachedOccurrences: bySurvey.get(s.atUri) ?? [],
  }));
}

/**
 * Hydrates each survey's remark from the remark record its eventRemarksID
 * names, and each of its occurrences' remarks from their occurrenceRemarksID.
 *
 * Every endpoint whose surveys the client caches has to call this, not just the
 * detail route: syncOfflineData runs on each /app navigation and cacheSurvey
 * replaces the whole IndexedDB entry, so one payload missing the remark strips it
 * from a copy another route had already cached in full.
 *
 * Follows the forward references rather than looking remarks up by subject,
 * because the lexicon makes them authoritative: a remark that names a survey
 * or occurrence but is not pointed at from it fills no Darwin Core term.
 */
export async function attachRemarks(surveys: Survey[]): Promise<Survey[]> {
  const uris = surveys
    .flatMap((s) => [
      s.record.eventRemarksID,
      ...s.occurrences.map((o) => o.record.occurrenceRemarksID),
    ])
    .filter((uri): uri is NonNullable<typeof uri> => !!uri);
  if (uris.length === 0) return surveys;
  const remarks = await getRemarksByUris(uris);
  // Anyone can write any AT-URI into a remarks reference, so only accept a
  // remark the surveyor wrote about this subject's term. Someone else's record
  // would be shown, and licensed, under the surveyor's name.
  const remarkFor = (
    did: string,
    subject: string,
    dwcTerm: string,
    uri: string | undefined,
  ) => {
    const remark = uri ? remarks.get(uri) : undefined;
    if (
      !remark ||
      didFromAtUri(remark.atUri) !== did ||
      remark.subject !== subject ||
      remark.dwcTerm !== dwcTerm
    ) {
      return undefined;
    }
    const { atUri, body, license } = remark;
    return { atUri, body, license };
  };
  for (const survey of surveys) {
    const eventRemark = remarkFor(
      survey.did,
      survey.atUri,
      'eventRemarks',
      survey.record.eventRemarksID,
    );
    if (eventRemark) survey.eventRemark = eventRemark;
    for (const occ of survey.occurrences) {
      const remark = remarkFor(
        survey.did,
        occ.atUri,
        'occurrenceRemarks',
        occ.record.occurrenceRemarksID,
      );
      if (remark) occ.remark = remark;
    }
  }
  return surveys;
}

export async function getSurveysPage(
  limit: number = 100,
  offset: number = 0,
  params: SurveyParams = {},
) {
  const wheres = [];
  if (params.protocolUris && params.protocolUris.length > 0) {
    wheres.push(sql`s.protocol_uri IN ${sql(params.protocolUris)}`);
  }
  if (params.surveyedBy) {
    wheres.push(sql`s.did = ${params.surveyedBy}`);
  }
  if (params.taxonID) {
    wheres.push(sql`EXISTS (
      SELECT 1
      FROM survey_occurrences o
      JOIN survey_targets st ON st.at_uri = o.record->>'surveyTargetID'
      JOIN protocol_targets pt ON pt.at_uri = st.protocol_target_uri
      CROSS JOIN LATERAL jsonb_array_elements(pt.record->'scope') AS scope
      WHERE o.survey_uri = s.at_uri
        AND scope->>'taxonID' = ${params.taxonID}
    )`);
  }
  if (params.startDate) {
    wheres.push(
      sql`COALESCE(s.event_date, s.created_at) >= ${`${params.startDate}T00:00:00Z`}::timestamptz`,
    );
  }
  if (params.stopDate) {
    wheres.push(
      sql`COALESCE(s.event_date, s.created_at) <= ${`${params.stopDate}T23:59:59.999Z`}::timestamptz`,
    );
  }
  const { north, south, east, west } = params.bbox ?? {};
  if (north && south && east && west) {
    wheres.push(
      sql`ST_Within(s.geom, ST_MakeEnvelope(${parseFloat(west)}, ${parseFloat(south)}, ${parseFloat(east)}, ${parseFloat(north)}, 4326))`,
    );
  }
  const surveyRows = await sql<SurveyRow[]>`
    SELECT
      s.at_uri,
      s.did,
      s.rkey,
      u.handle,
      u.avatar_url,
      spu.handle                              AS protocol_handle,
      sp.rkey                                 AS protocol_rkey,
      sp.record->>'title'                     AS protocol_title,
      s.record
    FROM surveys s
    JOIN survey_protocols sp ON sp.at_uri = s.protocol_uri
    JOIN users u ON u.did = s.did
    JOIN users spu ON spu.did = sp.did
    ${
      wheres.length > 0
        ? sql`WHERE ${wheres.reduce((acc, w) => sql`${acc} AND ${w}`)}`
        : sql``
    }
    ORDER BY s.created_at DESC NULLS LAST
    LIMIT ${limit}
    OFFSET ${offset}
  `;
  const occurrences = await getOccurrencesForSurveys(
    surveyRows.map((s) => s.at_uri),
  );
  return toSurveyResponse(surveyRows, groupOccurrencesBySurvey(occurrences));
}

export async function getSurveysPageByDid(
  did: string,
  limit: number = 100,
  offset: number = 0,
) {
  const surveyRows = await sql<SurveyRow[]>`
    SELECT
      s.at_uri,
      s.did,
      s.rkey,
      u.handle,
      u.avatar_url,
      spu.handle                              AS protocol_handle,
      sp.rkey                                 AS protocol_rkey,
      sp.record->>'title'                     AS protocol_title,
      s.record
    FROM surveys s
    JOIN survey_protocols sp ON sp.at_uri = s.protocol_uri
    JOIN users u ON u.did = s.did
    JOIN users spu ON spu.did = sp.did
    WHERE s.did = ${did}
    ORDER BY s.event_date DESC NULLS LAST, s.indexed_at DESC
    LIMIT ${limit}
    OFFSET ${offset}
  `;
  const occurrences = await getOccurrencesForSurveys(
    surveyRows.map((s) => s.at_uri),
  );
  return toSurveyResponse(surveyRows, groupOccurrencesBySurvey(occurrences));
}

export function parseCoords(
  lat?: string,
  lon?: string,
): { lat: number; lon: number } | null {
  if (!lat || !lon) return null;
  const latN = parseFloat(lat);
  const lonN = parseFloat(lon);
  if (!Number.isFinite(latN) || !Number.isFinite(lonN)) return null;
  return { lat: latN, lon: lonN };
}

export async function insertSurvey(
  did: string,
  rkey: string,
  record: AtSurvey,
  atUri: string,
): Promise<void> {
  const eventDate = (() => {
    if (!record.eventDate) return null;
    const d = new Date(record.eventDate);
    return Number.isNaN(d.getTime()) ? null : d;
  })();

  const coords = extractSurveyCoords(record);
  const geomExpr = coords
    ? sql`ST_SetSRID(ST_MakePoint(${coords.lon}, ${coords.lat}), 4326)`
    : sql`NULL`;

  // event_date and created_at are stored separately for ORDER BY; record contains the full lexicon record.
  await sql`
    INSERT INTO surveys (at_uri, did, rkey, protocol_uri, event_date, created_at, record, geom, indexed_at)
    VALUES (
      ${atUri},
      ${did},
      ${rkey},
      ${record.protocol.uri},
      ${eventDate},
      ${new Date(record.createdAt)},
      ${sql.json(record as Parameters<typeof sql.json>[0])},
      ${geomExpr},
      now()
    )
    ON CONFLICT (at_uri) DO UPDATE SET
      protocol_uri = EXCLUDED.protocol_uri,
      event_date = EXCLUDED.event_date,
      created_at = EXCLUDED.created_at,
      record = EXCLUDED.record,
      geom = EXCLUDED.geom
  `;
}

export interface SurveyExportRow {
  at_uri: string;
  did: string;
  handle: string;
  record: AtSurvey;
  protocol_title: string;
  // Body of the remark the survey's eventRemarksID names, as stored (with any
  // markdown markers).
  event_remarks: string | null;
}

export interface OccurrenceExportRow {
  occurrence_at_uri: string | null;
  survey_at_uri: string;
  survey_target_at_uri: string | null;
  occurrence_did: string | null;
  survey_did: string;
  occurrence_record: AtOccurrence | null;
  scientific_name: string | null;
  taxon_rank: string | null;
  taxon_id: string | null;
  is_presence: boolean;
  // Body of the remark the occurrence's occurrenceRemarksID names, as stored
  // (with any markdown markers). Always null for synthesized absence rows.
  occurrence_remarks: string | null;
}

// Joins, as r, the remark that fills dwcTerm on the row aliased as subject, in
// a query whose surveys are aliased s. This is the export's copy of the rule in
// attachRemarks, and the two must agree: follow the subject's forward reference
// (the term's name plus "ID"), and only take a remark the surveyor wrote about
// that subject's term, so nobody else's prose is published under their name.
function exportRemarkJoin(
  subject: ReturnType<typeof sql>,
  dwcTerm: 'eventRemarks' | 'occurrenceRemarks',
) {
  return sql`
    LEFT JOIN remarks r
      ON r.at_uri = ${subject}.record->>${`${dwcTerm}ID`}
      AND r.did = s.did
      AND r.subject_uri = ${subject}.at_uri
      AND r.dwc_term = ${dwcTerm}
  `;
}

// Note: handle is captured at export time. ATProto handles are mutable — a
// user who changes their handle after a survey is exported will appear under
// the old handle in that export.
export function streamSurveysByProtocolUri(protocolUri: string) {
  return sql<SurveyExportRow[]>`
    SELECT
      s.at_uri,
      s.did,
      u.handle,
      s.record,
      sp.record->>'title' AS protocol_title,
      r.record->>'body' AS event_remarks
    FROM surveys s
    JOIN survey_protocols sp ON sp.at_uri = s.protocol_uri
    JOIN users u ON u.did = s.did
    ${exportRemarkJoin(sql`s`, 'eventRemarks')}
    WHERE s.protocol_uri = ${protocolUri}
    ORDER BY s.event_date ASC NULLS LAST, s.indexed_at ASC
  `.cursor(50);
}

export interface SurveyTargetExportRow {
  survey_at_uri: string;
  survey_target_at_uri: string;
  scientific_name: string | null;
  taxon_id: string | null;
  verbatim_scope: string | null;
}

// One row per (survey × surveyor target) pair, ordered by survey then target.
// Sources from the surveyor's own survey_targets (durable copies of the
// protocol's targets) so the export survives the protocol author deleting the
// protocol, and reflects exactly what each surveyor sought. DwC-DP's
// survey-target table links individual surveys to their targets, hence the
// per-survey expansion.
export function streamSurveyTargetsByProtocolUri(protocolUri: string) {
  return sql<SurveyTargetExportRow[]>`
    SELECT
      s.at_uri                                    AS survey_at_uri,
      st.at_uri                                   AS survey_target_at_uri,
      st.record->'scope'->0->>'scientificName'       AS scientific_name,
      st.record->'scope'->0->>'taxonID'              AS taxon_id,
      st.record->'scope'->0->>'verbatimTargetScope'  AS verbatim_scope
    FROM surveys s
    JOIN survey_targets st ON st.did = s.did AND st.protocol_uri = s.protocol_uri
    WHERE s.protocol_uri = ${protocolUri}
    ORDER BY s.at_uri, st.at_uri
  `.cursor(100);
}

// Presence rows for occurrences explicitly linked to a survey target.
export function streamTargetedOccurrencesByProtocolUri(protocolUri: string) {
  return sql<OccurrenceExportRow[]>`
    SELECT
      o.at_uri           AS occurrence_at_uri,
      s.at_uri           AS survey_at_uri,
      st.at_uri          AS survey_target_at_uri,
      o.did              AS occurrence_did,
      s.did              AS survey_did,
      o.record           AS occurrence_record,
      COALESCE(
        i.record->>'scientificName',
        st.record->'scope'->0->>'scientificName'
      )                  AS scientific_name,
      COALESCE(
        i.record->>'taxonRank',
        st.record->'scope'->0->>'taxonRank'
      )                  AS taxon_rank,
      COALESCE(
        i.record->>'taxonID',
        o.record->>'taxonID',
        st.record->'scope'->0->>'taxonID'
      )                  AS taxon_id,
      true               AS is_presence,
      r.record->>'body'  AS occurrence_remarks
    FROM surveys s
    JOIN survey_targets st ON st.did = s.did AND st.protocol_uri = s.protocol_uri
    JOIN survey_occurrences o
      ON o.survey_uri = s.at_uri
      AND o.record->>'surveyTargetID' = st.at_uri
    LEFT JOIN identifications i
      ON i.occurrence_uri = o.at_uri
      AND i.at_uri = o.record->'acceptedIdentificationID'->>'uri'
    ${exportRemarkJoin(sql`o`, 'occurrenceRemarks')}
    WHERE s.protocol_uri = ${protocolUri}
    ORDER BY s.at_uri, o.at_uri
  `.cursor(100);
}

// Synthesized absence rows: one per (survey × target) pair where no occurrence was recorded.
export function streamAbsencesByProtocolUri(protocolUri: string) {
  return sql<OccurrenceExportRow[]>`
    SELECT
      NULL               AS occurrence_at_uri,
      s.at_uri           AS survey_at_uri,
      st.at_uri          AS survey_target_at_uri,
      NULL               AS occurrence_did,
      s.did              AS survey_did,
      NULL               AS occurrence_record,
      st.record->'scope'->0->>'scientificName' AS scientific_name,
      st.record->'scope'->0->>'taxonRank'      AS taxon_rank,
      st.record->'scope'->0->>'taxonID'        AS taxon_id,
      false              AS is_presence,
      NULL               AS occurrence_remarks
    FROM surveys s
    JOIN survey_targets st ON st.did = s.did AND st.protocol_uri = s.protocol_uri
    LEFT JOIN survey_occurrences o
      ON o.survey_uri = s.at_uri
      AND o.record->>'surveyTargetID' = st.at_uri
    WHERE s.protocol_uri = ${protocolUri}
      AND o.at_uri IS NULL
      AND (
        st.created_at IS NULL
        OR st.created_at <= COALESCE(s.event_date, s.created_at)
      )
      AND (
        st.retired_at IS NULL
        OR COALESCE(s.event_date, s.created_at) < st.retired_at
      )
    ORDER BY s.at_uri, st.at_uri
  `.cursor(100);
}

// Incidental occurrences: linked to a survey in this protocol but without a surveyTargetID.
// survey_target_at_uri is NULL for these rows.
export function streamIncidentalOccurrencesByProtocolUri(protocolUri: string) {
  return sql<OccurrenceExportRow[]>`
    SELECT
      o.at_uri           AS occurrence_at_uri,
      s.at_uri           AS survey_at_uri,
      NULL               AS survey_target_at_uri,
      o.did              AS occurrence_did,
      s.did              AS survey_did,
      o.record           AS occurrence_record,
      COALESCE(
        i.record->>'scientificName',
        o.record->>'scientificName'
      )                  AS scientific_name,
      COALESCE(
        i.record->>'taxonRank',
        o.record->>'taxonRank'
      )                  AS taxon_rank,
      COALESCE(
        i.record->>'taxonID',
        o.record->>'taxonID'
      )                  AS taxon_id,
      true               AS is_presence,
      r.record->>'body'  AS occurrence_remarks
    FROM surveys s
    JOIN survey_occurrences o
      ON o.survey_uri = s.at_uri
      AND (o.record->>'surveyTargetID' IS NULL OR o.record->>'surveyTargetID' = '')
    LEFT JOIN identifications i
      ON i.occurrence_uri = o.at_uri
      AND i.at_uri = o.record->'acceptedIdentificationID'->>'uri'
    ${exportRemarkJoin(sql`o`, 'occurrenceRemarks')}
    WHERE s.protocol_uri = ${protocolUri}
    ORDER BY s.at_uri, o.at_uri
  `.cursor(100);
}

export async function getSurveyOwnerDid(atUri: string): Promise<string | null> {
  const [row] = await sql<{ did: string }[]>`
    SELECT did FROM surveys WHERE at_uri = ${atUri}
  `;
  return row?.did ?? null;
}

// Whether an indexed survey's track names this GPX blob, so the GPX proxy can
// refuse to serve or fetch anything else.
export async function isIndexedTrackBlob(
  did: string,
  cid: string,
): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM surveys
    WHERE did = ${did} AND record->'track'->'gpx'->'ref'->>'$link' = ${cid}
    LIMIT 1
  `;
  return rows.length > 0;
}

export async function deleteSurveyByAtUri(atUri: string): Promise<void> {
  await sql`DELETE FROM surveys WHERE at_uri = ${atUri}`;
}

export async function deleteOccurrencesBySurveyUri(
  surveyUri: string,
): Promise<{ at_uri: string }[]> {
  return sql<{ at_uri: string }[]>`
    DELETE FROM occurrences WHERE survey_uri = ${surveyUri} RETURNING at_uri
  `;
}

export async function deleteOccurrenceByAtUri(atUri: string): Promise<void> {
  await sql`DELETE FROM occurrences WHERE at_uri = ${atUri}`;
}

// Counts the detections that point at a surveyTarget. Used to tell a routine
// surveyTarget deletion apart from one that would have severed real recorded
// data if the row were not tombstoned (issue #41).
export async function countOccurrencesBySurveyTargetUri(
  atUri: string,
): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT COUNT(*)::int AS count
    FROM occurrences
    WHERE record->>'surveyTargetID' = ${atUri}
  `;
  return row?.count ?? 0;
}

export async function insertOccurrence(
  did: string,
  rkey: string,
  record: AtOccurrence,
  atUri: string,
): Promise<void> {
  const surveyUri = record.eventID ?? null;
  if (!surveyUri) return;
  // Surveys are single-user: only the survey's author can record occurrences
  // in it. Multi-user surveys may come later, but until then an occurrence
  // pointing at someone else's survey is not part of it
  // (https://tangled.org/cuanto.bio/cuanto.bio/issues/119).
  if (didFromAtUri(surveyUri) !== did) return;

  const coords = parseCoords(record.decimalLatitude, record.decimalLongitude);
  const geomExpr = coords
    ? sql`ST_SetSRID(ST_MakePoint(${coords.lon}, ${coords.lat}), 4326)`
    : sql`NULL`;

  await sql`
    INSERT INTO occurrences (at_uri, did, rkey, survey_uri, record, geom, indexed_at)
    VALUES (
      ${atUri},
      ${did},
      ${rkey},
      ${surveyUri},
      ${sql.json(record as Parameters<typeof sql.json>[0])},
      ${geomExpr},
      now()
    )
    ON CONFLICT (at_uri) DO UPDATE SET
      survey_uri = EXCLUDED.survey_uri,
      record = EXCLUDED.record,
      geom = EXCLUDED.geom
  `;
}

export type DetachReason = OccurrenceDetachment['reason'];

/**
 * Records that an indexed occurrence was edited outside cuanto so it no longer
 * belongs to the survey it's indexed under
 * (https://tangled.org/cuanto.bio/cuanto.bio/issues/121).
 *
 * The row takes the current record so it's never stale, but keeps survey_uri,
 * so the survey's owner can see what left and re-link it. The first detection
 * stores the eventID and surveyTargetID the occurrence had; a later detached
 * update only changes the reason, since its record has already lost them.
 * detected_at moves with the reason, since the UI shows them together; a
 * repeat of the same reason (some unrelated edit) keeps the original date.
 *
 * Returns false, writing nothing, when the occurrence was never indexed: then
 * it never belonged to a survey here and there's nothing to flag.
 */
export async function detachOccurrence(
  atUri: string,
  record: AtOccurrence,
  reason: DetachReason,
): Promise<boolean> {
  const coords = parseCoords(record.decimalLatitude, record.decimalLongitude);
  const geomExpr = coords
    ? sql`ST_SetSRID(ST_MakePoint(${coords.lon}, ${coords.lat}), 4326)`
    : sql`NULL`;

  const rows = await sql<{ at_uri: string }[]>`
    WITH prior AS (
      SELECT at_uri, survey_uri, record->>'surveyTargetID' AS survey_target_id
      FROM occurrences
      WHERE at_uri = ${atUri}
    ), issue AS (
      INSERT INTO record_issues (at_uri, kind, details)
      SELECT
        at_uri,
        'occurrence_detached',
        jsonb_strip_nulls(jsonb_build_object(
          'reason', ${reason}::text,
          'eventID', survey_uri,
          'surveyTargetID', survey_target_id
        ))
      FROM prior
      ON CONFLICT (at_uri, kind) DO UPDATE SET
        details = record_issues.details
          || jsonb_build_object('reason', EXCLUDED.details->>'reason'),
        detected_at = CASE
          WHEN record_issues.details->>'reason'
            IS DISTINCT FROM EXCLUDED.details->>'reason'
          THEN now()
          ELSE record_issues.detected_at
        END
    )
    UPDATE occurrences o SET
      record = ${sql.json(record as Parameters<typeof sql.json>[0])},
      geom = ${geomExpr}
    FROM prior
    WHERE o.at_uri = prior.at_uri
    RETURNING o.at_uri
  `;
  return rows.length > 0;
}

// Called whenever an occurrence is (re)linked to a survey, which undoes any
// earlier detachment.
export async function clearOccurrenceDetached(atUri: string): Promise<void> {
  await sql`
    DELETE FROM record_issues
    WHERE at_uri = ${atUri} AND kind = 'occurrence_detached'
  `;
}

export async function getTaxonName(taxonId: string): Promise<string | null> {
  const rows = await sql<{ scientific_name: string }[]>`
    (
      SELECT record->'scope'->0->>'scientificName' AS scientific_name
      FROM protocol_targets
      WHERE record->'scope'->0->>'taxonID' = ${taxonId}
        AND record->'scope'->0->>'scientificName' IS NOT NULL
      LIMIT 1
    )
    UNION ALL
    (
      SELECT record->>'scientificName' AS scientific_name
      FROM identifications
      WHERE record->>'taxonID' = ${taxonId}
        AND record->>'scientificName' IS NOT NULL
      LIMIT 1
    )
    LIMIT 1
  `;
  return rows[0]?.scientific_name ?? null;
}

export async function getProtocolTargetsByUri(uris: string[]) {
  return sql<ProtocolTargetRow[]>`
    SELECT at_uri, record FROM protocol_targets WHERE at_uri = ANY(${uris})
  `;
}
