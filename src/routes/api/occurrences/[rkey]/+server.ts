import type { l } from '@atproto/lex';
import { json } from '@sveltejs/kit';
import { didFromAtUri } from '$lib/atUri';
import * as Identification from '$lib/lexicons/bio/lexicons/temp/v0-1/identification';
import type { Main as AtOccurrence } from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence.defs';
import logger from '$lib/logger';
import { ownMediaUris } from '$lib/media';
import {
  deleteIdentificationsByOccurrenceUris,
  insertIdentification,
} from '$lib/server/db/identifications';
import {
  deleteOccurrenceByUri,
  getOccurrenceByRkeyAndDid,
  getOccurrenceDetachment,
  updateOccurrenceRecord,
} from '$lib/server/db/occurrences';
import {
  clearOccurrenceDetached,
  insertOccurrence,
} from '$lib/server/db/surveys';
import { inatFetch } from '$lib/server/inat';
import {
  createRecord,
  deleteRecord,
  fetchAtRecord,
  putRecord,
} from '$lib/server/pds';
import { pdsAuthErrorResponse } from '$lib/server/pds-error-response';
import { deleteMedia } from '$lib/server/survey-records';
import { surveyTargetUriFor } from '$lib/surveyTargets';
import type { RequestHandler } from './$types';

const log = logger.child({ component: 'occurrences-api' });

type InatTaxon = {
  id: number;
  name: string;
  rank: string;
  preferred_common_name?: string;
  ancestors?: { rank: string; name: string }[];
};

async function lookupInatTaxon(taxonId: number): Promise<InatTaxon | null> {
  const params = new URLSearchParams({
    fields: 'id,name,rank,preferred_common_name,ancestors.rank,ancestors.name',
  });
  const resp = await inatFetch(`/v2/taxa/${taxonId}?${params}`);
  if (!resp.ok) return null;
  const data = (await resp.json()) as { results: InatTaxon[] };
  return data.results[0] ?? null;
}

function extractInatId(taxonID: string): number | null {
  const match = /\/taxa\/(\d+)$/.exec(taxonID);
  return match ? parseInt(match[1], 10) : null;
}

export const PATCH: RequestHandler = async ({ request, locals, params }) => {
  if (!locals.did) return json({ error: 'Unauthorized' }, { status: 401 });
  const { did } = locals;

  const occurrence = await getOccurrenceByRkeyAndDid(params.rkey, did);
  if (!occurrence) return json({ error: 'Not found' }, { status: 404 });

  const body = (await request.json()) as {
    action?: string;
    surveyTargetID?: string;
  };
  const { action } = body;

  if (action === 'relink') {
    const { surveyTargetID } = body;
    if (!surveyTargetID)
      return json({ error: 'surveyTargetID required' }, { status: 422 });

    // The client sends the protocolTarget URI; store the surveyor's own
    // surveyTarget URI (idempotent if a surveyTarget URI is already sent).
    const updated = {
      ...occurrence.record,
      surveyTargetID: surveyTargetUriFor(did, surveyTargetID) as l.AtUriString,
    };
    try {
      await putRecord(
        did,
        'bio.lexicons.temp.v0-1.occurrence',
        occurrence.rkey,
        updated,
      );
      await updateOccurrenceRecord(occurrence.at_uri, updated);
    } catch (err) {
      const authResp = pdsAuthErrorResponse(err);
      if (authResp) return authResp;
      log.error({ err }, 'Failed to relink occurrence');
      return json({ error: 'Failed to update occurrence' }, { status: 502 });
    }
    return json({ ok: true });
  }

  if (action === 'convert-to-incidental') {
    const { surveyTargetID: _, ...rest } = occurrence.record;
    let updated = { ...rest };

    const { taxonID } = occurrence.record;
    if (taxonID) {
      const inatId = extractInatId(taxonID);
      if (inatId !== null) {
        const taxon = await lookupInatTaxon(inatId);
        if (taxon) {
          try {
            const occRecord = await fetchAtRecord(occurrence.at_uri);
            if (!occRecord)
              throw new Error(
                `Occurrence not found on PDS: ${occurrence.at_uri}`,
              );
            const identRecord = Identification.$build({
              occurrence: {
                uri: occurrence.at_uri as l.AtUriString,
                cid: occRecord.cid,
              },
              scientificName: taxon.name,
              taxonRank: taxon.rank,
              taxonID: taxonID as l.UriString,
              vernacularName: taxon.preferred_common_name,
              kingdom: taxon.ancestors?.find((a) => a.rank === 'kingdom')?.name,
            });
            const { uri: identUri, cid: identCid } = await createRecord(
              did,
              'bio.lexicons.temp.v0-1.identification',
              identRecord,
            );
            const identRkey = identUri.split('/').at(-1) ?? '';
            await insertIdentification(did, identRkey, identRecord, identUri);
            updated = {
              ...updated,
              acceptedIdentificationID: {
                uri: identUri as l.AtUriString,
                cid: identCid,
              },
            };
          } catch (err) {
            log.error(
              { err },
              'Failed to create identification during convert-to-incidental',
            );
          }
        }
      }
    }

    try {
      await putRecord(
        did,
        'bio.lexicons.temp.v0-1.occurrence',
        occurrence.rkey,
        updated,
      );
      await updateOccurrenceRecord(occurrence.at_uri, updated);
    } catch (err) {
      const authResp = pdsAuthErrorResponse(err);
      if (authResp) return authResp;
      log.error(
        { err },
        'Failed to update occurrence during convert-to-incidental',
      );
      return json({ error: 'Failed to update occurrence' }, { status: 502 });
    }
    return json({ ok: true });
  }

  // Both act on an occurrence edited outside cuanto so it no longer belongs to
  // the survey it's indexed under
  // (https://tangled.org/cuanto.bio/cuanto.bio/issues/121).
  if (action === 'reattach' || action === 'remove-from-survey') {
    const detachment = await getOccurrenceDetachment(occurrence.at_uri);
    if (!detachment)
      return json({ error: 'Occurrence is not detached' }, { status: 409 });

    if (action === 'remove-from-survey') {
      // Only our index forgets it; the record on the PDS is the user's and
      // stays as the other client left it. identifications.occurrence_uri has
      // no ON DELETE CASCADE, so they go first.
      await deleteIdentificationsByOccurrenceUris([occurrence.at_uri]);
      await deleteOccurrenceByUri(occurrence.at_uri);
      return json({ ok: true });
    }

    try {
      // Start from the PDS's copy: the edit that detached it happened
      // elsewhere, and there may have been more since our last ingest.
      const current = await fetchAtRecord(occurrence.at_uri);
      if (!current) return json({ error: 'Not found on PDS' }, { status: 404 });
      const currentRecord = current.value as AtOccurrence;
      // Restore the target only if it's gone, never over one set since. One in
      // another user's repo came with a move to their survey and can't count
      // toward this one, so it's replaced too.
      const currentTargetID =
        currentRecord.surveyTargetID &&
        didFromAtUri(currentRecord.surveyTargetID) === did
          ? currentRecord.surveyTargetID
          : undefined;
      const surveyTargetID = currentTargetID ?? detachment.surveyTargetID;
      const updated: AtOccurrence = {
        ...currentRecord,
        eventID: detachment.eventID as l.AtUriString,
        ...(surveyTargetID
          ? { surveyTargetID: surveyTargetID as l.AtUriString }
          : {}),
      };
      await putRecord(
        did,
        'bio.lexicons.temp.v0-1.occurrence',
        occurrence.rkey,
        updated,
      );
      await insertOccurrence(did, occurrence.rkey, updated, occurrence.at_uri);
      await clearOccurrenceDetached(occurrence.at_uri);
    } catch (err) {
      const authResp = pdsAuthErrorResponse(err);
      if (authResp) return authResp;
      log.error({ err }, 'Failed to reattach occurrence');
      return json({ error: 'Failed to update occurrence' }, { status: 502 });
    }
    return json({ ok: true });
  }

  return json({ error: 'Unknown action' }, { status: 422 });
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
  if (!locals.did) return json({ error: 'Unauthorized' }, { status: 401 });
  const { did } = locals;

  const occurrence = await getOccurrenceByRkeyAndDid(params.rkey, did);
  if (!occurrence) return json({ error: 'Not found' }, { status: 404 });

  try {
    await deleteRecord(occurrence.at_uri);
    await deleteOccurrenceByUri(occurrence.at_uri);
  } catch (err) {
    const authResp = pdsAuthErrorResponse(err);
    if (authResp) return authResp;
    log.error({ err }, 'Failed to delete occurrence');
    return json({ error: 'Failed to delete occurrence' }, { status: 502 });
  }
  // Its photos go with it, and only after it, so a failed delete never leaves it
  // naming records that are gone.
  for (const mediaUri of ownMediaUris(did, occurrence.record.media)) {
    try {
      await deleteMedia(mediaUri);
    } catch (err) {
      // Past the point of stopping: the occurrence is already gone.
      log.error({ err, mediaUri }, 'Failed to delete occurrence media');
    }
  }
  return json({ ok: true });
};
