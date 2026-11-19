// Lets a survey's owner resolve an occurrence whose accepted taxon no longer
// fits its target (https://tangled.org/cuanto.bio/cuanto.bio/issues/122).
// Nothing here changes the owner's records without an explicit action.
import type { l } from '@atproto/lex';
import { json } from '@sveltejs/kit';
import type { Main as AtOccurrence } from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence.defs';
import logger from '$lib/logger';
import { deleteIdentificationsByOccurrenceUris } from '$lib/server/db/identifications';
import {
  deleteOccurrenceByUri,
  getOccurrenceByRkeyAndDid,
  type OccurrenceRow,
} from '$lib/server/db/occurrences';
import { insertOccurrence } from '$lib/server/db/surveys';
import {
  clearTaxonMismatch,
  getTaxonMismatch,
  keepTaxonMismatch,
  type TaxonMismatchDetails,
} from '$lib/server/db/taxon-mismatches';
import { fetchAtRecord, putRecord } from '$lib/server/pds';
import { pdsAuthErrorResponse } from '$lib/server/pds-error-response';
import { getTaxonMismatchOptions } from '$lib/server/taxon-mismatch-options';
import type { RequestHandler } from './$types';

const log = logger.child({ component: 'taxon-mismatch-api' });

const OCCURRENCE_NSID = 'bio.lexicons.temp.v0-1.occurrence';

type Flagged =
  | { occurrence: OccurrenceRow; details: TaxonMismatchDetails }
  | { error: Response };

async function loadFlagged(
  did: string | null | undefined,
  rkey: string,
): Promise<Flagged> {
  if (!did) return { error: json({ error: 'Unauthorized' }, { status: 401 }) };
  const occurrence = await getOccurrenceByRkeyAndDid(rkey, did);
  if (!occurrence)
    return { error: json({ error: 'Not found' }, { status: 404 }) };
  const details = await getTaxonMismatch(occurrence.at_uri);
  // A kept flag isn't shown, so there's nothing to resolve.
  if (!details || details.keptTaxonID) {
    return {
      error: json(
        { error: "Occurrence's taxon is not flagged" },
        { status: 409 },
      ),
    };
  }
  return { occurrence, details };
}

export const GET: RequestHandler = async ({ locals, params }) => {
  const flagged = await loadFlagged(locals.did, params.rkey);
  if ('error' in flagged) return flagged.error;
  return json(
    await getTaxonMismatchOptions(flagged.occurrence, flagged.details),
  );
};

/**
 * A strong ref to an identification as it is now. The identifications table
 * stores no CID, so it comes from the author's PDS; null if the record is gone.
 */
async function currentIdentification(uri: string) {
  const found = await fetchAtRecord(uri);
  if (!found) return null;
  return {
    ref: { uri: uri as l.AtUriString, cid: found.cid },
    taxonID: (found.value as { taxonID?: l.UriString }).taxonID,
  };
}

// The record with its accepted taxon set from an identification, or cleared
// of taxonID when that identification names none.
function accepting(
  record: AtOccurrence,
  ident: NonNullable<Awaited<ReturnType<typeof currentIdentification>>>,
): AtOccurrence {
  const { taxonID: _, ...rest } = record;
  return {
    ...rest,
    acceptedIdentificationID: ident.ref,
    ...(ident.taxonID ? { taxonID: ident.taxonID } : {}),
  };
}

const gone = () =>
  json({ error: 'Identification no longer exists' }, { status: 409 });

export const POST: RequestHandler = async ({ request, locals, params }) => {
  const flagged = await loadFlagged(locals.did, params.rkey);
  if ('error' in flagged) return flagged.error;
  const { occurrence, details } = flagged;
  const did = locals.did as string;

  const body = (await request.json()) as {
    action?: string;
    identificationUri?: string;
    surveyTargetUri?: string;
  };
  const { action, identificationUri, surveyTargetUri } = body;

  if (action === 'keep') {
    const { taxonID } = occurrence.record;
    if (details.reason !== 'out_of_scope' || !taxonID) {
      return json(
        { error: 'Only a taxon outside its target can be kept' },
        { status: 422 },
      );
    }
    await keepTaxonMismatch(occurrence.at_uri, taxonID);
    return json({ ok: true });
  }

  if (
    action !== 'relink-original' &&
    action !== 'relink-identification' &&
    action !== 'make-incidental' &&
    action !== 'remove-from-survey'
  ) {
    return json({ error: 'Unknown action' }, { status: 422 });
  }

  if (action === 'relink-identification' || action === 'make-incidental') {
    const options = await getTaxonMismatchOptions(occurrence, details);
    const valid =
      action === 'relink-identification'
        ? options.candidates.some(
            (c) =>
              c.identificationUri === identificationUri &&
              c.targets.some((t) => t.surveyTargetUri === surveyTargetUri),
          )
        : options.identifications.some(
            (i) => i.identificationUri === identificationUri,
          );
    if (!valid) {
      return json(
        { error: 'Not an identification this occurrence can accept' },
        { status: 422 },
      );
    }
  }
  if (action === 'relink-original' && !details.taxonID) {
    return json({ error: 'No original taxon to relink' }, { status: 422 });
  }

  try {
    // Start from the PDS's copy: the edit that flagged it happened elsewhere,
    // and there may have been more since our last ingest.
    const current = await fetchAtRecord(occurrence.at_uri);
    if (!current) return json({ error: 'Not found on PDS' }, { status: 404 });
    const record = current.value as AtOccurrence;

    let updated: AtOccurrence;
    if (action === 'relink-original') {
      const { acceptedIdentificationID: _, ...rest } = record;
      updated = { ...rest, taxonID: details.taxonID as l.UriString };
      if (details.acceptedIdentificationID) {
        const ident = await currentIdentification(
          details.acceptedIdentificationID.uri,
        );
        if (!ident) return gone();
        updated.acceptedIdentificationID = ident.ref;
      }
    } else if (action === 'remove-from-survey') {
      const { eventID: _, ...rest } = record;
      updated = rest;
    } else {
      const ident = await currentIdentification(identificationUri as string);
      if (!ident) return gone();
      if (action === 'relink-identification') {
        updated = {
          ...accepting(record, ident),
          surveyTargetID: surveyTargetUri as l.AtUriString,
        };
      } else {
        // Incidentals are shown by their accepted identification.
        const { surveyTargetID: _, ...rest } = record;
        updated = accepting(rest, ident);
      }
    }

    await putRecord(did, OCCURRENCE_NSID, occurrence.rkey, updated);
    if (action === 'remove-from-survey') {
      // The owner removed it here, so it's dropped from the index like #121's
      // removal rather than detached, which reads as changed outside cuanto.
      // Once it's unindexed, tap's event for this write has nothing to detach.
      // identifications.occurrence_uri has no ON DELETE CASCADE, so they go
      // first; deleting the row clears its record_issues too.
      await deleteIdentificationsByOccurrenceUris([occurrence.at_uri]);
      await deleteOccurrenceByUri(occurrence.at_uri);
    } else {
      await insertOccurrence(did, occurrence.rkey, updated, occurrence.at_uri);
    }
    await clearTaxonMismatch(occurrence.at_uri);
  } catch (err) {
    const authResp = pdsAuthErrorResponse(err);
    if (authResp) return authResp;
    log.error({ err, action }, 'Failed to resolve taxon mismatch');
    return json({ error: 'Failed to update occurrence' }, { status: 502 });
  }
  return json({ ok: true });
};
