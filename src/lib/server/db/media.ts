import { didFromAtUri } from '$lib/atUri';
import type { Main as AtMedia } from '$lib/lexicons/bio/lexicons/temp/v0-1/media.defs.js';
import { mediaImageUrl, mediaRefs } from '$lib/media';
import type { OccurrenceMedia, Survey } from '$lib/offline/db';
import sql from './index.js';

export async function insertMedia(
  did: string,
  rkey: string,
  record: unknown,
  atUri: string,
  cid: string | null,
): Promise<void> {
  await sql`
    INSERT INTO media (at_uri, did, rkey, cid, record, indexed_at)
    VALUES (
      ${atUri},
      ${did},
      ${rkey},
      ${cid},
      ${sql.json(record as Parameters<typeof sql.json>[0])},
      now()
    )
    ON CONFLICT (at_uri) DO UPDATE SET
      cid = EXCLUDED.cid,
      record = EXCLUDED.record,
      indexed_at = now()
  `;
}

/**
 * Whether an indexed media record by `did` holds the blob `cid`. The image proxy
 * serves only those, so it can't be used to host or fetch arbitrary blobs.
 */
export async function isIndexedMediaBlob(
  did: string,
  cid: string,
): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM media
    WHERE did = ${did} AND record->'image'->'ref'->>'$link' = ${cid}
    LIMIT 1
  `;
  return rows.length > 0;
}

export async function deleteMediaByAtUri(atUri: string): Promise<void> {
  await sql`DELETE FROM media WHERE at_uri = ${atUri}`;
}

export interface MediaExportRow {
  at_uri: string;
  did: string;
  record: AtMedia;
}

/**
 * The indexed media records among `uris` whose image blob has a CID, for the
 * DwC-DP export. Which URIs to ask for (the surveyor's own photos of exported
 * occurrences) is the caller's rule; see exportedMediaUris.
 */
export async function getExportMediaByUris(
  uris: string[],
): Promise<MediaExportRow[]> {
  if (uris.length === 0) return [];
  return sql<MediaExportRow[]>`
    SELECT at_uri, did, record FROM media
    WHERE at_uri = ANY(${uris})
      AND record->'image'->'ref'->>'$link' IS NOT NULL
  `;
}

// A blob ref's CID, as stored from a JSON record.
function blobCid(record: AtMedia): string | undefined {
  const image = record.image as unknown as { ref?: { $link?: string } };
  return image?.ref?.$link;
}

/**
 * Hydrates each occurrence's photos from the media records its `media` strong
 * refs name, in the order the occurrence lists them.
 *
 * As with attachRemarks, every endpoint whose surveys the client caches has to
 * call this, or one payload missing the photos strips them from a copy another
 * route had already cached in full.
 *
 * Anyone can put any AT-URI in a strong ref, so only a record in the surveyor's
 * own repo counts: someone else's would be shown, and licensed, under their
 * name.
 */
export async function attachMedia(surveys: Survey[]): Promise<Survey[]> {
  const uris = surveys.flatMap((s) =>
    s.occurrences.flatMap((o) => mediaRefs(o.record.media).map((m) => m.uri)),
  );
  if (uris.length === 0) return surveys;
  const rows = await sql<{ at_uri: string; cid: string; record: AtMedia }[]>`
    SELECT at_uri, cid, record FROM media WHERE at_uri = ANY(${uris})
  `;
  const byUri = new Map(rows.map((row) => [row.at_uri, row]));
  for (const survey of surveys) {
    for (const occ of survey.occurrences) {
      const media: OccurrenceMedia[] = [];
      for (const ref of mediaRefs(occ.record.media)) {
        const row = byUri.get(ref.uri);
        const cid = row && blobCid(row.record);
        if (!row || !cid || didFromAtUri(ref.uri) !== survey.did) continue;
        media.push({
          atUri: ref.uri,
          cid: ref.cid,
          url: mediaImageUrl(survey.did, cid),
          mimeType: (row.record.image as unknown as { mimeType: string })
            .mimeType,
          alt: row.record.alt,
          aspectRatio: row.record.aspectRatio
            ? {
                width: row.record.aspectRatio.width,
                height: row.record.aspectRatio.height,
              }
            : undefined,
          license: row.record.license,
        });
      }
      if (media.length > 0) occ.media = media;
    }
  }
  return surveys;
}
