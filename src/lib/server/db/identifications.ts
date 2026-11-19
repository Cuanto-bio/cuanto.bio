import type { Main as AtIdentification } from '$lib/lexicons/bio/lexicons/temp/v0-1/identification.defs.js';
import sql from './index.js';

export interface IdentificationRow {
  scientificName: string;
  vernacularName?: string;
  taxonRank?: string;
}

export async function getIdentificationsForOccurrences(
  occurrenceUris: string[],
): Promise<Map<string, { scientificName: string; vernacularName?: string }>> {
  if (occurrenceUris.length === 0) return new Map();
  const rows = await sql<
    { occurrence_uri: string; record: AtIdentification }[]
  >`
    SELECT occurrence_uri, record FROM identifications
    WHERE occurrence_uri = ANY(${occurrenceUris})
  `;
  const map = new Map<string, IdentificationRow>();
  for (const row of rows) {
    map.set(row.occurrence_uri, {
      scientificName: row.record.scientificName,
      vernacularName: row.record.vernacularName,
      taxonRank: row.record.taxonRank,
    });
  }
  return map;
}

export async function deleteIdentificationsByOccurrenceUris(
  occurrenceUris: string[],
): Promise<{ at_uri: string }[]> {
  if (occurrenceUris.length === 0) return [];
  return sql<{ at_uri: string }[]>`
    DELETE FROM identifications
    WHERE occurrence_uri = ANY(${occurrenceUris})
    RETURNING at_uri
  `;
}

// The AT-URIs of each occurrence's identifications, from any repo, keyed by
// occurrence URI.
export async function getIdentificationUrisByOccurrenceUris(
  occurrenceUris: string[],
): Promise<Map<string, string[]>> {
  const byOccurrence = new Map<string, string[]>();
  if (occurrenceUris.length === 0) return byOccurrence;
  const rows = await sql<{ at_uri: string; occurrence_uri: string }[]>`
    SELECT at_uri, occurrence_uri FROM identifications
    WHERE occurrence_uri = ANY(${occurrenceUris})
  `;
  for (const row of rows) {
    const uris = byOccurrence.get(row.occurrence_uri) ?? [];
    uris.push(row.at_uri);
    byOccurrence.set(row.occurrence_uri, uris);
  }
  return byOccurrence;
}

export async function deleteIdentificationByAtUri(
  atUri: string,
): Promise<void> {
  await sql`DELETE FROM identifications WHERE at_uri = ${atUri}`;
}

export async function insertIdentification(
  did: string,
  rkey: string,
  record: AtIdentification,
  atUri: string,
): Promise<void> {
  await sql`
    INSERT INTO identifications (at_uri, did, rkey, occurrence_uri, record, indexed_at)
    VALUES (
      ${atUri},
      ${did},
      ${rkey},
      ${record.occurrence.uri},
      ${sql.json(record as Parameters<typeof sql.json>[0])},
      now()
    )
    ON CONFLICT (at_uri) DO UPDATE SET
      record = EXCLUDED.record
  `;
}

export async function getIdentificationRecord(
  atUri: string,
): Promise<AtIdentification | null> {
  const [row] = await sql<{ record: AtIdentification }[]>`
    SELECT record FROM identifications WHERE at_uri = ${atUri}
  `;
  return row?.record ?? null;
}

// Every identification of an occurrence, by anyone, oldest first.
export async function getIdentificationsByOccurrenceUri(
  occurrenceUri: string,
): Promise<{ at_uri: string; did: string; record: AtIdentification }[]> {
  return sql<{ at_uri: string; did: string; record: AtIdentification }[]>`
    SELECT at_uri, did, record FROM identifications
    WHERE occurrence_uri = ${occurrenceUri}
    ORDER BY indexed_at, at_uri
  `;
}
