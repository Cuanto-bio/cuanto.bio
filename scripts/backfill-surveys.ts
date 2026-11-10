// Backfills survey data from PDS repos into the local index. tap only streams
// new events, so a dev database that was offline (or never had tap enabled)
// stays missing everything written in the meantime; this pulls it from the
// source of truth instead.
//
//   pnpm backfill-surveys                 # every DID in the users table
//   pnpm backfill-surveys did:plc:abc123  # just that repo
//
// Against production (the database is only reachable from Railway's private
// network, so this runs inside the app container):
//
//   pnpm railway:backfill-surveys did:plc:abc123
//
// Records are written in FK order: surveys and surveyTargets, then occurrences,
// then identifications, then remarks and media (which have no FK of their own).
//
// Occurrences already indexed under a survey whose PDS record no longer names
// it (eventID removed, or pointing at another user's survey) are flagged as
// detached for their owner, as the webhook does for new edits
// (https://tangled.org/cuanto.bio/cuanto.bio/issues/121). Re-running is safe:
// a repeat keeps the stored details, and an occurrence linked again is cleared.
// surveys.protocol_uri references survey_protocols, so a survey whose protocol
// is not indexed locally is skipped and counted; run
// `pnpm reindex-protocol <protocol-uri>` for those and re-run.
//
// NOTE: the INSERTs here duplicate insertSurvey/insertSurveyTarget/
// insertOccurrence/insertIdentification in src/lib/server/db/. Those import
// $env/dynamic/private (a SvelteKit virtual module) and so cannot be loaded by
// tsx, which is why every script in this directory opens its own connection.
// The webhook path remains the source of truth; if a column is added there, add
// it here too.
import { IdResolver } from '@atproto/identity';
import postgres, { type Sql } from 'postgres';

const SURVEY_NSID = 'bio.cuanto.survey';
const SURVEY_TARGET_NSID = 'bio.cuanto.surveyTarget';
const OCCURRENCE_NSID = 'bio.lexicons.temp.v0-1.occurrence';
const IDENTIFICATION_NSID = 'bio.lexicons.temp.v0-1.identification';
const REMARK_NSID = 'bio.lexicons.temp.v0-1.remark';
const MEDIA_NSID = 'bio.lexicons.temp.v0-1.media';

interface AtRecord {
  uri: string;
  cid: string;
  value: Record<string, unknown>;
}

const idResolver = new IdResolver();

function parseAtUri(uri: string): { did: string; rkey: string } {
  const match = /^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(uri);
  if (!match) throw new Error(`Invalid AT-URI: ${uri}`);
  return { did: match[1], rkey: match[3] };
}

function parseCoords(
  lat: unknown,
  lon: unknown,
): { lat: number; lon: number } | null {
  if (typeof lat !== 'string' || typeof lon !== 'string') return null;
  const latNum = Number(lat);
  const lonNum = Number(lon);
  if (!Number.isFinite(latNum) || !Number.isFinite(lonNum)) return null;
  return { lat: latNum, lon: lonNum };
}

// Mirrors extractSurveyCoords in src/lib/server/db/surveys.ts.
function extractSurveyCoords(
  record: Record<string, unknown>,
): { lat: number; lon: number } | null {
  const location = record.location as Record<string, unknown> | undefined;
  const locations = location?.locations as
    | Record<string, unknown>[]
    | undefined;
  if (!locations) return null;
  for (const loc of locations) {
    if ('latitude' in loc && 'longitude' in loc) {
      return parseCoords(loc.latitude, loc.longitude);
    }
  }
  return null;
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function listAtRecords(
  did: string,
  collection: string,
  pdsUrl: string,
): Promise<AtRecord[]> {
  const all: AtRecord[] = [];
  let cursor: string | undefined;

  do {
    const url = new URL(`${pdsUrl}/xrpc/com.atproto.repo.listRecords`);
    url.searchParams.set('repo', did);
    url.searchParams.set('collection', collection);
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);

    const resp = await fetch(url);
    // A repo with no records of a collection 400s rather than returning an
    // empty list, which is not an error worth aborting the whole backfill for.
    if (resp.status === 400) return all;
    if (!resp.ok) {
      throw new Error(
        `Failed to list ${collection} for ${did}: ${resp.status}`,
      );
    }
    const body = (await resp.json()) as {
      records: AtRecord[];
      cursor?: string;
    };
    all.push(...body.records);
    cursor = body.cursor;
  } while (cursor);

  return all;
}

type Counts = {
  surveys: number;
  surveyTargets: number;
  occurrences: number;
  identifications: number;
  remarks: number;
  media: number;
  skippedNoProtocol: number;
  skippedNoSurvey: number;
  skippedForeignSurvey: number;
  skippedNoOccurrence: number;
  detached: number;
};

// Distinct protocol URIs that surveys referenced but that are not indexed
// locally, so the summary can name them rather than just count them.
const missingProtocols = new Set<string>();

// A repo listing should never repeat a URI, but ON CONFLICT DO UPDATE aborts
// the whole statement if one does ("cannot affect row a second time"), where
// the previous row-at-a-time loop would simply have upserted twice. Last write
// wins, matching the loop's behaviour.
function dedupeByUri<T extends { at_uri: string }>(rows: T[]): T[] {
  const byUri = new Map<string, T>();
  for (const row of rows) byUri.set(row.at_uri, row);
  return [...byUri.values()];
}

// Which of the given URIs the index already holds. Scoped to the URIs the
// records in hand actually reference: the unfiltered `SELECT at_uri FROM <t>`
// this replaces pulled every row of the table into memory, and did so once per
// DID, so a run over N users read the whole occurrences table N times.
// Undefined entries are dropped, so callers can pass a raw `.map()` of an
// optional field.
async function knownUris(
  sql: Sql,
  table: 'survey_protocols' | 'surveys' | 'occurrences',
  uris: (string | undefined)[],
): Promise<Set<string>> {
  const wanted = [...new Set(uris.filter((u): u is string => Boolean(u)))];
  if (wanted.length === 0) return new Set();
  const rows = await sql<{ at_uri: string }[]>`
    SELECT at_uri FROM ${sql(table)} WHERE at_uri = ANY(${wanted}::text[])
  `;
  return new Set(rows.map((r) => r.at_uri));
}

type DetachReason = 'event_id_removed' | 'foreign_survey';

interface DetachCandidate {
  at_uri: string;
  reason: DetachReason;
  record: string;
  lat: number | null;
  lon: number | null;
}

function detachCandidate(
  rec: AtRecord,
  reason: DetachReason,
  record: Record<string, unknown>,
  coords: { lat: number; lon: number } | null,
): DetachCandidate {
  return {
    at_uri: rec.uri,
    reason,
    record: JSON.stringify(record),
    lat: coords?.lat ?? null,
    lon: coords?.lon ?? null,
  };
}

// Flags occurrences we index under a survey whose PDS record no longer names
// it, catching edits made before the webhook started flagging them
// (https://tangled.org/cuanto.bio/cuanto.bio/issues/121). Mirrors
// detachOccurrence in src/lib/server/db/surveys.ts, batched: the row takes the
// current record but keeps survey_uri, and the first detection stores the
// eventID and surveyTargetID it had. Candidates we never indexed match no row
// and are left alone. Flagged ones are taken out of the skip counts, since
// they're accounted for.
async function flagDetached(
  sql: Sql,
  did: string,
  candidates: DetachCandidate[],
  counts: Counts,
): Promise<void> {
  if (candidates.length === 0) return;
  const flagged = await sql<{ at_uri: string }[]>`
    WITH u AS (
      SELECT * FROM UNNEST(
        ${candidates.map((c) => c.at_uri)}::text[],
        ${candidates.map((c) => c.reason)}::text[],
        ${candidates.map((c) => c.record)}::text[],
        ${candidates.map((c) => c.lat)}::float8[],
        ${candidates.map((c) => c.lon)}::float8[]
      ) AS u(at_uri, reason, record, lat, lon)
    ), prior AS (
      SELECT
        o.at_uri,
        o.survey_uri,
        o.record->>'surveyTargetID' AS survey_target_id,
        u.reason,
        u.record,
        u.lat,
        u.lon
      FROM occurrences o
      JOIN u ON u.at_uri = o.at_uri
      WHERE o.did = ${did}
    ), issue AS (
      INSERT INTO record_issues (at_uri, kind, details)
      SELECT
        at_uri,
        'occurrence_detached',
        jsonb_strip_nulls(jsonb_build_object(
          'reason', reason,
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
      record = prior.record::jsonb,
      geom = CASE
        WHEN prior.lat IS NOT NULL
        THEN ST_SetSRID(ST_MakePoint(prior.lon, prior.lat), 4326)
      END
    FROM prior
    WHERE o.at_uri = prior.at_uri
    RETURNING o.at_uri
  `;
  const reasonByUri = new Map(candidates.map((c) => [c.at_uri, c.reason]));
  for (const { at_uri } of flagged) {
    counts.detached++;
    if (reasonByUri.get(at_uri) === 'foreign_survey') {
      counts.skippedForeignSurvey--;
    } else {
      counts.skippedNoSurvey--;
    }
  }
}

async function backfillDid(sql: Sql, did: string): Promise<Counts> {
  const counts: Counts = {
    surveys: 0,
    surveyTargets: 0,
    occurrences: 0,
    identifications: 0,
    remarks: 0,
    media: 0,
    skippedNoProtocol: 0,
    skippedNoSurvey: 0,
    skippedForeignSurvey: 0,
    skippedNoOccurrence: 0,
    detached: 0,
  };

  const atProtoData = await idResolver.did.resolveAtprotoData(did);
  const pdsUrl = atProtoData.pds;

  const [surveys, surveyTargets, occurrences, identifications, remarks, media] =
    await Promise.all([
      listAtRecords(did, SURVEY_NSID, pdsUrl),
      listAtRecords(did, SURVEY_TARGET_NSID, pdsUrl),
      listAtRecords(did, OCCURRENCE_NSID, pdsUrl),
      listAtRecords(did, IDENTIFICATION_NSID, pdsUrl),
      listAtRecords(did, REMARK_NSID, pdsUrl),
      listAtRecords(did, MEDIA_NSID, pdsUrl),
    ]);

  // Which protocols this index already knows about; surveys referencing
  // anything else would violate surveys_protocol_uri_fkey.
  const knownProtocols = await knownUris(
    sql,
    'survey_protocols',
    surveys.map(
      (rec) => (rec.value.protocol as { uri?: string } | undefined)?.uri,
    ),
  );

  // Rows are gathered and written in one statement per table rather than one
  // per record. A repo with 10k occurrences previously paid 10k sequential
  // round-trips, each waiting a full network latency, for work with no
  // cross-record dependency.
  const surveyRows = dedupeByUri(
    surveys.flatMap((rec) => {
      const record = rec.value;
      const protocolUri = (record.protocol as { uri?: string } | undefined)
        ?.uri;
      if (!protocolUri || !knownProtocols.has(protocolUri)) {
        counts.skippedNoProtocol++;
        if (protocolUri) missingProtocols.add(protocolUri);
        return [];
      }
      const coords = extractSurveyCoords(record);
      return [
        {
          at_uri: rec.uri,
          rkey: parseAtUri(rec.uri).rkey,
          protocol_uri: protocolUri,
          // Timestamps travel as text and are cast per element below: a JS
          // Date[] parameter is inferred as a scalar timestamptz, and the
          // array cast then fails.
          event_date: parseDate(record.eventDate)?.toISOString() ?? null,
          created_at: (parseDate(record.createdAt) ?? new Date()).toISOString(),
          record: JSON.stringify(record),
          lat: coords?.lat ?? null,
          lon: coords?.lon ?? null,
        },
      ];
    }),
  );

  if (surveyRows.length > 0) {
    await sql`
      INSERT INTO surveys (at_uri, did, rkey, protocol_uri, event_date, created_at, record, geom, indexed_at)
      SELECT
        u.at_uri, ${did}, u.rkey, u.protocol_uri,
        u.event_date::timestamptz, u.created_at::timestamptz, u.record::jsonb,
        CASE
          WHEN u.lat IS NOT NULL
          THEN ST_SetSRID(ST_MakePoint(u.lon, u.lat), 4326)
        END,
        now()
      FROM UNNEST(
        ${surveyRows.map((r) => r.at_uri)}::text[],
        ${surveyRows.map((r) => r.rkey)}::text[],
        ${surveyRows.map((r) => r.protocol_uri)}::text[],
        ${surveyRows.map((r) => r.event_date)}::text[],
        ${surveyRows.map((r) => r.created_at)}::text[],
        ${surveyRows.map((r) => r.record)}::text[],
        ${surveyRows.map((r) => r.lat)}::float8[],
        ${surveyRows.map((r) => r.lon)}::float8[]
      ) AS u(at_uri, rkey, protocol_uri, event_date, created_at, record, lat, lon)
      ON CONFLICT (at_uri) DO UPDATE SET
        protocol_uri = EXCLUDED.protocol_uri,
        event_date = EXCLUDED.event_date,
        created_at = EXCLUDED.created_at,
        record = EXCLUDED.record,
        geom = EXCLUDED.geom
    `;
    counts.surveys += surveyRows.length;
  }

  const targetRows = dedupeByUri(
    surveyTargets.flatMap((rec) => {
      const record = rec.value;
      const protocolUri = record.protocol as string | undefined;
      const protocolTargetUri = record.protocolTargetID as string | undefined;
      if (!protocolUri || !protocolTargetUri) return [];
      return [
        {
          at_uri: rec.uri,
          rkey: parseAtUri(rec.uri).rkey,
          protocol_uri: protocolUri,
          protocol_target_uri: protocolTargetUri,
          record: JSON.stringify(record),
          created_at: parseDate(record.createdAt)?.toISOString() ?? null,
          retired_at: parseDate(record.retiredAt)?.toISOString() ?? null,
        },
      ];
    }),
  );

  if (targetRows.length > 0) {
    // rev is left NULL: there is no firehose commit behind a backfill, and a
    // NULL rev always applies, matching materializeSurveyTargets. The guard on
    // DO UPDATE is unchanged from the row-at-a-time form.
    await sql`
      INSERT INTO survey_targets (
        at_uri, did, rkey, protocol_uri, protocol_target_uri, record,
        indexed_at, created_at, retired_at, rev
      )
      SELECT
        u.at_uri, ${did}, u.rkey, u.protocol_uri, u.protocol_target_uri,
        u.record::jsonb, now(),
        u.created_at::timestamptz, u.retired_at::timestamptz, NULL
      FROM UNNEST(
        ${targetRows.map((r) => r.at_uri)}::text[],
        ${targetRows.map((r) => r.rkey)}::text[],
        ${targetRows.map((r) => r.protocol_uri)}::text[],
        ${targetRows.map((r) => r.protocol_target_uri)}::text[],
        ${targetRows.map((r) => r.record)}::text[],
        ${targetRows.map((r) => r.created_at)}::text[],
        ${targetRows.map((r) => r.retired_at)}::text[]
      ) AS u(
        at_uri, rkey, protocol_uri, protocol_target_uri, record,
        created_at, retired_at
      )
      ON CONFLICT (at_uri) DO UPDATE SET
        protocol_uri = EXCLUDED.protocol_uri,
        protocol_target_uri = EXCLUDED.protocol_target_uri,
        record = EXCLUDED.record,
        created_at = EXCLUDED.created_at,
        retired_at = EXCLUDED.retired_at,
        rev = EXCLUDED.rev
      WHERE EXCLUDED.rev IS NULL
         OR survey_targets.rev IS NULL
         OR EXCLUDED.rev > survey_targets.rev
    `;
    counts.surveyTargets += targetRows.length;
  }

  // Read after the survey inserts above, so surveys written by this same run
  // count as known.
  const knownSurveys = await knownUris(
    sql,
    'surveys',
    occurrences.map((rec) => rec.value.eventID as string | undefined),
  );

  // Occurrences that no longer name one of this user's surveys. Any we already
  // index under a survey get flagged below rather than left stale
  // (https://tangled.org/cuanto.bio/cuanto.bio/issues/121).
  const detachCandidates: DetachCandidate[] = [];

  const occurrenceRows = dedupeByUri(
    occurrences.flatMap((rec) => {
      const record = rec.value;
      const surveyUri = record.eventID as string | undefined;
      // Surveys are single-user; mirrors the guard in insertOccurrence
      // (https://tangled.org/cuanto.bio/cuanto.bio/issues/119).
      // Only a well-formed AT-URI counts as foreign; a malformed or non-string
      // eventID (the cast above is unchecked) falls through to skippedNoSurvey,
      // since knownSurveys can't hold it. Not parseAtUri, which throws.
      const surveyDid =
        typeof surveyUri === 'string'
          ? /^at:\/\/([^/]+)\/[^/]+\/[^/]+$/.exec(surveyUri)?.[1]
          : undefined;
      const coords = parseCoords(
        record.decimalLatitude,
        record.decimalLongitude,
      );
      if (surveyDid && surveyDid !== did) {
        counts.skippedForeignSurvey++;
        detachCandidates.push(
          detachCandidate(rec, 'foreign_survey', record, coords),
        );
        return [];
      }
      // Mirrors the webhook: a missing eventID detaches, a malformed one
      // doesn't.
      if (surveyUri === undefined) {
        detachCandidates.push(
          detachCandidate(rec, 'event_id_removed', record, coords),
        );
      }
      if (!surveyUri || !knownSurveys.has(surveyUri)) {
        counts.skippedNoSurvey++;
        return [];
      }
      return [
        {
          at_uri: rec.uri,
          rkey: parseAtUri(rec.uri).rkey,
          survey_uri: surveyUri,
          record: JSON.stringify(record),
          lat: coords?.lat ?? null,
          lon: coords?.lon ?? null,
        },
      ];
    }),
  );

  if (occurrenceRows.length > 0) {
    await sql`
      INSERT INTO occurrences (at_uri, did, rkey, survey_uri, record, geom, indexed_at)
      SELECT
        u.at_uri, ${did}, u.rkey, u.survey_uri, u.record::jsonb,
        CASE
          WHEN u.lat IS NOT NULL
          THEN ST_SetSRID(ST_MakePoint(u.lon, u.lat), 4326)
        END,
        now()
      FROM UNNEST(
        ${occurrenceRows.map((r) => r.at_uri)}::text[],
        ${occurrenceRows.map((r) => r.rkey)}::text[],
        ${occurrenceRows.map((r) => r.survey_uri)}::text[],
        ${occurrenceRows.map((r) => r.record)}::text[],
        ${occurrenceRows.map((r) => r.lat)}::float8[],
        ${occurrenceRows.map((r) => r.lon)}::float8[]
      ) AS u(at_uri, rkey, survey_uri, record, lat, lon)
      ON CONFLICT (at_uri) DO UPDATE SET
        survey_uri = EXCLUDED.survey_uri,
        record = EXCLUDED.record,
        geom = EXCLUDED.geom
    `;
    counts.occurrences += occurrenceRows.length;
    // Linked to a survey again, which undoes any earlier detachment; mirrors
    // clearOccurrenceDetached.
    await sql`
      DELETE FROM record_issues
      WHERE kind = 'occurrence_detached'
        AND at_uri = ANY(${occurrenceRows.map((r) => r.at_uri)}::text[])
    `;
  }

  await flagDetached(sql, did, dedupeByUri(detachCandidates), counts);

  const knownOccurrences = await knownUris(
    sql,
    'occurrences',
    identifications.map(
      (rec) => (rec.value.occurrence as { uri?: string } | undefined)?.uri,
    ),
  );

  const identificationRows = dedupeByUri(
    identifications.flatMap((rec) => {
      const record = rec.value;
      const occurrenceUri = (record.occurrence as { uri?: string } | undefined)
        ?.uri;
      if (!occurrenceUri || !knownOccurrences.has(occurrenceUri)) {
        counts.skippedNoOccurrence++;
        return [];
      }
      return [
        {
          at_uri: rec.uri,
          rkey: parseAtUri(rec.uri).rkey,
          occurrence_uri: occurrenceUri,
          record: JSON.stringify(record),
        },
      ];
    }),
  );

  if (identificationRows.length > 0) {
    await sql`
      INSERT INTO identifications (at_uri, did, rkey, occurrence_uri, record, indexed_at)
      SELECT u.at_uri, ${did}, u.rkey, u.occurrence_uri, u.record::jsonb, now()
      FROM UNNEST(
        ${identificationRows.map((r) => r.at_uri)}::text[],
        ${identificationRows.map((r) => r.rkey)}::text[],
        ${identificationRows.map((r) => r.occurrence_uri)}::text[],
        ${identificationRows.map((r) => r.record)}::text[]
      ) AS u(at_uri, rkey, occurrence_uri, record)
      ON CONFLICT (at_uri) DO UPDATE SET
        record = EXCLUDED.record
    `;
    counts.identifications += identificationRows.length;
  }

  // Remarks last, though the order is arbitrary: the table deliberately has no
  // foreign key to its subject, so nothing here can be skipped for a missing
  // parent the way surveys, occurrences and identifications can.
  const remarkRows = dedupeByUri(
    remarks.flatMap((rec) => {
      const record = rec.value as {
        subject?: string;
        dwcTerm?: string;
      };
      if (!record.subject || !record.dwcTerm) return [];
      return [
        {
          at_uri: rec.uri,
          rkey: parseAtUri(rec.uri).rkey,
          subject_uri: record.subject,
          dwc_term: record.dwcTerm,
          record: JSON.stringify(record),
        },
      ];
    }),
  );

  if (remarkRows.length > 0) {
    await sql`
      INSERT INTO remarks (at_uri, did, rkey, subject_uri, dwc_term, record, indexed_at)
      SELECT u.at_uri, ${did}, u.rkey, u.subject_uri, u.dwc_term, u.record::jsonb, now()
      FROM UNNEST(
        ${remarkRows.map((r) => r.at_uri)}::text[],
        ${remarkRows.map((r) => r.rkey)}::text[],
        ${remarkRows.map((r) => r.subject_uri)}::text[],
        ${remarkRows.map((r) => r.dwc_term)}::text[],
        ${remarkRows.map((r) => r.record)}::text[]
      ) AS u(at_uri, rkey, subject_uri, dwc_term, record)
      ON CONFLICT (at_uri) DO UPDATE SET
        subject_uri = EXCLUDED.subject_uri,
        dwc_term = EXCLUDED.dwc_term,
        record = EXCLUDED.record
    `;
    counts.remarks += remarkRows.length;
  }

  // An occurrence's refs carry no blob CID, alt text or license, so without
  // these rows its photos have nothing to hydrate from.
  const mediaRows = dedupeByUri(
    media.flatMap((rec) => {
      if (!rec.value.image) return [];
      return [
        {
          at_uri: rec.uri,
          rkey: parseAtUri(rec.uri).rkey,
          cid: rec.cid,
          record: JSON.stringify(rec.value),
        },
      ];
    }),
  );

  if (mediaRows.length > 0) {
    await sql`
      INSERT INTO media (at_uri, did, rkey, cid, record, indexed_at)
      SELECT u.at_uri, ${did}, u.rkey, u.cid, u.record::jsonb, now()
      FROM UNNEST(
        ${mediaRows.map((r) => r.at_uri)}::text[],
        ${mediaRows.map((r) => r.rkey)}::text[],
        ${mediaRows.map((r) => r.cid)}::text[],
        ${mediaRows.map((r) => r.record)}::text[]
      ) AS u(at_uri, rkey, cid, record)
      ON CONFLICT (at_uri) DO UPDATE SET
        cid = EXCLUDED.cid,
        record = EXCLUDED.record,
        indexed_at = now()
    `;
    counts.media += mediaRows.length;
  }

  return counts;
}

async function main() {
  const argDid = process.argv[2];

  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    console.error('DATABASE_URL environment variable is not set');
    process.exit(1);
  }

  const sql = postgres(dbUrl);
  try {
    const dids = argDid
      ? [argDid]
      : (await sql<{ did: string }[]>`SELECT did FROM users ORDER BY did`).map(
          (r) => r.did,
        );

    if (dids.length === 0) {
      console.log('No DIDs to backfill.');
      return;
    }
    console.log(`Backfilling ${dids.length} repo(s)...`);

    const totals: Counts = {
      surveys: 0,
      surveyTargets: 0,
      occurrences: 0,
      identifications: 0,
      remarks: 0,
      media: 0,
      skippedNoProtocol: 0,
      skippedNoSurvey: 0,
      skippedForeignSurvey: 0,
      skippedNoOccurrence: 0,
      detached: 0,
    };

    for (const did of dids) {
      try {
        const counts = await backfillDid(sql, did);
        for (const key of Object.keys(totals) as (keyof Counts)[]) {
          totals[key] += counts[key];
        }
        console.log(
          `  ${did}: ${counts.surveys} survey(s), ${counts.surveyTargets} target(s), ` +
            `${counts.occurrences} occurrence(s), ${counts.identifications} identification(s), ` +
            `${counts.remarks} remark(s), ${counts.media} photo(s)` +
            (counts.detached > 0 ? `, ${counts.detached} detached` : ''),
        );
      } catch (err) {
        // One unreachable PDS should not abandon the remaining repos.
        console.error(`  ${did}: FAILED — ${(err as Error).message}`);
      }
    }

    console.log(
      `\nIndexed ${totals.surveys} survey(s), ${totals.surveyTargets} surveyTarget(s), ` +
        `${totals.occurrences} occurrence(s), ${totals.identifications} identification(s), ` +
        `${totals.remarks} remark(s), ${totals.media} photo(s).`,
    );
    if (totals.detached > 0) {
      console.log(
        `Flagged ${totals.detached} occurrence(s) edited outside cuanto so they no ` +
          'longer belong to their survey; their owners will see them on the survey.',
      );
    }
    if (totals.skippedNoProtocol > 0) {
      console.log(
        `\nSkipped ${totals.skippedNoProtocol} survey(s) under ${missingProtocols.size} ` +
          'protocol(s) that are not indexed locally. Reindex them, then re-run this:',
      );
      for (const uri of missingProtocols) {
        console.log(`  pnpm reindex-protocol ${uri}`);
      }
    }
    if (totals.skippedNoSurvey > 0) {
      console.log(
        `Skipped ${totals.skippedNoSurvey} occurrence(s) with no indexed survey.`,
      );
    }
    if (totals.skippedForeignSurvey > 0) {
      console.log(
        `Skipped ${totals.skippedForeignSurvey} occurrence(s) in another user's survey.`,
      );
    }
    if (totals.skippedNoOccurrence > 0) {
      console.log(
        `Skipped ${totals.skippedNoOccurrence} identification(s) with no indexed occurrence.`,
      );
    }
  } finally {
    await sql.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
