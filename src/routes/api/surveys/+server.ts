import type { l } from '@atproto/lex';
import { isValidTid } from '@atproto/syntax';
import { error, json } from '@sveltejs/kit';
import {
  type TaxonScope,
  taxonScope as taxonScopeType,
} from '$lib/lexicons/bio/cuanto/protocolTarget.defs';
import * as Survey from '$lib/lexicons/bio/cuanto/survey';
import * as Occurrence from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence';
import { bbox, geo } from '$lib/lexicons/community/lexicon/location';
import * as Place from '$lib/lexicons/org/atgeo/place';
import type { Main as AtgeoPlace } from '$lib/lexicons/org/atgeo/place.defs';
import { type MediaInput, validateOccurrenceMedia } from '$lib/media';
import {
  type OccurrenceMetadata,
  occurrenceMetadataFromSurveyInput,
} from '$lib/occurrenceMetadata';
import { type RemarkInput, validateRemark } from '$lib/remarks';
import sql from '$lib/server/db';
import { getIdentificationsForOccurrences } from '$lib/server/db/identifications';
import { attachMedia } from '$lib/server/db/media';
import type { ProtocolRow } from '$lib/server/db/survey-protocols';
import { getProtocolByUri } from '$lib/server/db/survey-protocols';
import {
  attachRemarks,
  getOccurrencesForSurveys,
  getProtocolTargetsByUri,
  getSurveysByDid,
  groupOccurrencesBySurvey,
  insertOccurrence,
  insertSurvey,
  toSurveyResponse,
} from '$lib/server/db/surveys';
import logger from '$lib/server/logger';
import { materializeSurveyTargets } from '$lib/server/materialize-targets';
import { PdsSessionExpiredError, putRecord } from '$lib/server/pds';
import { pdsAuthErrorResponse } from '$lib/server/pds-error-response';
import {
  attachIdentificationToOccurrence,
  remarkLicenseResolver,
  writeOccurrenceMedia,
  writeRemark,
} from '$lib/server/survey-records';
import { eventDateIsInFuture } from '$lib/server/survey-validation';
import type { IncidentalInput } from '$lib/surveys';
import { surveyTargetUriFor } from '$lib/surveyTargets';
import { deterministicTid, occurrenceRkey } from '$lib/tid';
import type { RequestHandler } from './$types';

const log = logger.child({ component: 'api-surveys' });

export const GET: RequestHandler = async ({ locals }) => {
  if (!locals.did) return json({ error: 'Unauthorized' }, { status: 401 });

  const surveys = await getSurveysByDid(locals.did);
  const occurrences = await getOccurrencesForSurveys(
    surveys.map((s) => s.at_uri),
  );
  const incidentalUris = occurrences
    .filter((o) => !o.record.surveyTargetID)
    .map((o) => o.at_uri);
  const identsByOccurrence =
    await getIdentificationsForOccurrences(incidentalUris);
  const occurrencesWithIdents = occurrences.map((o) => ({
    ...o,
    identification: identsByOccurrence.get(o.at_uri),
  }));
  return json(
    // /app/surveys caches these, so they carry the remark and photos for the
    // same reason /api/sync does (see attachRemarks).
    await attachMedia(
      await attachRemarks(
        toSurveyResponse(
          surveys,
          groupOccurrencesBySurvey(occurrencesWithIdents),
        ),
      ),
    ),
  );
};

type OccurrenceInput = {
  surveyTargetUri: string;
  taxonID?: string;
  organismQuantity?: string;
  // The surveyor's remark about this occurrence, written as its own
  // bio.lexicons.temp.v0-1.remark record and referenced from the occurrence's
  // occurrenceRemarksID. `license` works as on eventRemark.
  remark?: RemarkInput;
  // Tells apart a target's occurrences. Absent on the one without a client id:
  // the remainder, or the only occurrence of the target.
  localId?: string;
  // Photos, already uploaded as blobs. Their media records are written here,
  // before the occurrence, so it never names a record that does not exist.
  media?: MediaInput[];
};

type TrackInput = {
  gpx: l.BlobRef;
  source: string;
};

type SurveyInput = {
  surveyRkey: string;
  protocolUri: string;
  protocolRkey: string;
  locationName: string;
  latitude: string | null;
  longitude: string | null;
  gpsBbox?: { north: string; south: string; east: string; west: string };
  track?: TrackInput;
  eventDate: string;
  eventDurationValue: number;
  surveyorCount?: number | null;
  occurrences: OccurrenceInput[];
  incidentals?: IncidentalInput[];
  // The surveyor's remark about the survey event. Written as its own
  // bio.lexicons.temp.v0-1.remark record and referenced from the survey's
  // eventRemarksID. `license` is the one the surveyor picked for this remark;
  // when it is omitted the server stamps their account default at upload.
  eventRemark?: RemarkInput;
};

async function fetchProtocolRecords(body: SurveyInput) {
  const protocol = await getProtocolByUri(body.protocolUri);
  if (!protocol) throw error(422, 'Protocol not found');

  if (!protocol.cid) {
    log.warn(
      { protocolUri: protocol.at_uri },
      'protocol has no cid; using empty string',
    );
  }

  // Pre-fetch targets for all occurrences in one query; build taxon-scope map.
  const targetUris = body.occurrences.map((o) => o.surveyTargetUri);
  const targetRows = await getProtocolTargetsByUri(targetUris);
  const taxonScopeMap = new Map<string, TaxonScope>();
  for (const row of targetRows) {
    const taxonScopeEntry = row.record.scope?.find((s) =>
      taxonScopeType.isTypeOf(s as Record<string, unknown>),
    );
    if (taxonScopeEntry) {
      taxonScopeMap.set(row.at_uri, taxonScopeEntry as TaxonScope);
    }
  }

  return { protocol, taxonScopeMap };
}

async function createSurvey(
  protocol: ProtocolRow,
  body: SurveyInput,
  location: AtgeoPlace,
  did: string,
  eventRemarksID: string | null,
) {
  const surveyRecord = Survey.$build({
    protocol: {
      uri: protocol.at_uri as l.AtUriString,
      cid: (protocol.cid ?? '') as l.CidString,
    },
    createdAt: new Date().toISOString() as l.DatetimeString,
    eventDate: body.eventDate,
    eventDurationValue: body.eventDurationValue,
    eventDurationUnit: 'minutes',
    ...(body.surveyorCount != null
      ? { surveyorCount: body.surveyorCount }
      : {}),
    location,
    ...(body.track
      ? {
          track: {
            gpx: body.track.gpx,
            source: body.track.source as 'device' | 'uploaded',
          },
        }
      : {}),
    ...(eventRemarksID
      ? { eventRemarksID: eventRemarksID as l.AtUriString }
      : {}),
  });

  // putRecord (not createRecord) at the client-chosen rkey so a retried POST
  // overwrites the same record instead of creating a duplicate (#13).
  let surveyUri: string;
  try {
    ({ uri: surveyUri } = await putRecord(
      did,
      Survey.$nsid,
      body.surveyRkey,
      surveyRecord,
    ));
  } catch (err) {
    if (err instanceof PdsSessionExpiredError) throw err;
    throw error(502, `PDS error: ${String(err)}`);
  }

  await insertSurvey(did, body.surveyRkey, surveyRecord, surveyUri);

  return surveyUri;
}

async function createOccurrence(
  inputOcc: OccurrenceInput,
  surveyUri: string,
  surveyRkey: string,
  did: string,
  occMeta: OccurrenceMetadata,
  licenseFor: (picked?: string) => Promise<string>,
) {
  // Deterministic rkey so a retried POST reuses it and putRecord overwrites
  // instead of duplicating the occurrence (#13). A target can have several
  // occurrences, so the seed includes the client's id for all but the one
  // without media, whose seed stays stable per survey + target.
  const occRkey = occurrenceRkey(
    surveyRkey,
    inputOcc.surveyTargetUri,
    inputOcc.localId,
  );

  // As with the survey's remark, write this first so the occurrence never
  // points at a record that does not exist. Knowing the rkey up front means
  // both AT-URIs are known before either write.
  const remarkBody = inputOcc.remark?.body.trim();
  const occurrenceRemarksID = remarkBody
    ? await writeRemark(
        did,
        'occurrenceRemarks',
        occRkey,
        `at://${did}/${Occurrence.$nsid}/${occRkey}`,
        remarkBody,
        await licenseFor(inputOcc.remark?.license),
      )
    : null;

  const media = await writeOccurrenceMedia(
    did,
    surveyRkey,
    inputOcc.media ?? [],
  );

  const occurrenceRecord = Occurrence.$build({
    ...occMeta,
    eventID: surveyUri as l.AtUriString,
    // References the surveyor's own durable surveyTarget (not the protocol
    // author's protocolTarget that the client sent).
    surveyTargetID: surveyTargetUriFor(
      did,
      inputOcc.surveyTargetUri,
    ) as l.AtUriString,
    ...(inputOcc.taxonID ? { taxonID: inputOcc.taxonID as l.UriString } : {}),
    organismQuantity: inputOcc.organismQuantity,
    organismQuantityType: 'individuals',
    ...(occurrenceRemarksID
      ? { occurrenceRemarksID: occurrenceRemarksID as l.AtUriString }
      : {}),
    ...(media.length > 0 ? { media } : {}),
  });
  const { uri: occUri, cid: occCid } = await putRecord(
    did,
    Occurrence.$nsid,
    occRkey,
    occurrenceRecord,
  );
  await insertOccurrence(did, occRkey, occurrenceRecord, occUri);

  return { occUri, occCid, occRkey, occurrenceRecord };
}

async function createIncidentalOccurrence(
  input: IncidentalInput,
  index: number,
  surveyUri: string,
  surveyRkey: string,
  did: string,
  occMeta: OccurrenceMetadata,
) {
  const occurrenceRecord = Occurrence.$build({
    ...occMeta,
    eventID: surveyUri as l.AtUriString,
    taxonID: input.taxonID as l.UriString,
    organismQuantity: input.organismQuantity,
    organismQuantityType: 'individuals',
  });
  // Incidentals have no unique target, so seed the deterministic rkey with the
  // incidental's stable position in the (unchanging) pending survey. A retry of
  // the same survey reuses the same rkey and putRecord overwrites (#13).
  const occRkey = deterministicTid(
    `${surveyRkey}/incidental/${index}/${input.taxonID}`,
  );
  const { uri: occUri, cid: occCid } = await putRecord(
    did,
    Occurrence.$nsid,
    occRkey,
    occurrenceRecord,
  );
  await insertOccurrence(did, occRkey, occurrenceRecord, occUri);
  return { occUri, occCid, occRkey, occurrenceRecord };
}

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.did) return json({ error: 'Unauthorized' }, { status: 401 });
  const did = locals.did;

  try {
    return await postSurvey(request, did);
  } catch (err) {
    // A dead session and a live-but-under-scoped one need different UI copy.
    const authResp = pdsAuthErrorResponse(err);
    if (authResp) return authResp;
    throw err;
  }
};

async function postSurvey(request: Request, did: string) {
  const body = (await request.json()) as SurveyInput;

  // The survey rkey is a client-generated TID; reject anything that is not a
  // valid record key so a malformed value can't reach the PDS.
  if (!body.surveyRkey || !isValidTid(body.surveyRkey)) {
    throw error(422, 'surveyRkey must be a valid TID');
  }

  if (body.surveyorCount != null) {
    if (!Number.isInteger(body.surveyorCount) || body.surveyorCount < 1) {
      throw error(422, 'surveyorCount must be a positive integer');
    }
  }

  if (eventDateIsInFuture(body.eventDate)) {
    throw error(422, 'eventDate must not be in the future');
  }

  if (body.eventRemark != null) {
    const remarkError = validateRemark(body.eventRemark, 'eventRemark');
    if (remarkError) throw error(422, remarkError);
  }

  for (const [i, occ] of body.occurrences.entries()) {
    if (occ.remark != null) {
      const remarkError = validateRemark(
        occ.remark,
        `occurrences[${i}].remark`,
      );
      if (remarkError) throw error(422, remarkError);
    }
    if (occ.media != null) {
      if (!occ.localId) {
        throw error(422, `occurrences[${i}].localId is required with media`);
      }
      const mediaError = validateOccurrenceMedia(
        occ.media,
        `occurrences[${i}].media`,
      );
      if (mediaError) throw error(422, mediaError);
    }
  }

  if (body.track) {
    if (typeof body.track.source !== 'string' || !body.track.source) {
      throw error(422, 'track.source must be a non-empty string');
    }
    const ref = body.track.gpx as unknown as { ref?: { $link?: string } };
    if (!ref?.ref?.$link) {
      throw error(422, 'track.gpx must be a blob ref');
    }
  }

  if (body.gpsBbox) {
    const n = parseFloat(body.gpsBbox.north);
    const s = parseFloat(body.gpsBbox.south);
    const e = parseFloat(body.gpsBbox.east);
    const w = parseFloat(body.gpsBbox.west);
    if ([n, s, e, w].some((v) => !Number.isFinite(v))) {
      throw error(422, 'gpsBbox edges must be finite numbers');
    }
    if (n < -90 || n > 90 || s < -90 || s > 90) {
      throw error(422, 'gpsBbox latitude must be between -90 and 90');
    }
    if (e < -180 || e > 180 || w < -180 || w > 180) {
      throw error(422, 'gpsBbox longitude must be between -180 and 180');
    }
    if (n < s) {
      throw error(422, 'gpsBbox north must be >= south');
    }
    // east < west is valid for boxes crossing the antimeridian
  }

  const { protocol, taxonScopeMap } = await fetchProtocolRecords(body);

  // Ensure the surveyor has materialized surveyTargets for this protocol before
  // occurrences reference them. Idempotent; also covers surveying a protocol the
  // user never explicitly followed.
  await materializeSurveyTargets(did, protocol.at_uri);

  const locationEntries = [
    ...(body.latitude && body.longitude
      ? [geo.$build({ latitude: body.latitude, longitude: body.longitude })]
      : []),
    ...(body.gpsBbox ? [bbox.$build({ ...body.gpsBbox })] : []),
  ];
  const location: AtgeoPlace = {
    $type: Place.$type,
    name: body.locationName,
    ...(locationEntries.length > 0 ? { locations: locationEntries } : {}),
  };

  // Survey-derived metadata copied onto every occurrence (date + coordinates).
  const occMeta = occurrenceMetadataFromSurveyInput({
    eventDate: body.eventDate,
    latitude: body.latitude,
    longitude: body.longitude,
    gpsBbox: body.gpsBbox,
  });

  // Write the remark first so the survey never points at a record that does
  // not exist: the lexicon treats the forward reference as authoritative. Both
  // AT-URIs are known up front because the rkey is client-chosen and the remark
  // reuses it, so this needs no follow-up write to link them.
  const licenseFor = remarkLicenseResolver(did);
  const remarkBody = body.eventRemark?.body.trim();
  const eventRemarksID = remarkBody
    ? await writeRemark(
        did,
        'eventRemarks',
        body.surveyRkey,
        `at://${did}/${Survey.$nsid}/${body.surveyRkey}`,
        remarkBody,
        await licenseFor(body.eventRemark?.license),
      )
    : null;

  const surveyUri = await createSurvey(
    protocol,
    body,
    location,
    did,
    eventRemarksID,
  );

  for (const input of body.occurrences) {
    // We don't make absence occurrences
    if (!input.organismQuantity || Number(input.organismQuantity) <= 0)
      continue;

    const { occUri, occCid, occRkey, occurrenceRecord } =
      await createOccurrence(
        input,
        surveyUri,
        body.surveyRkey,
        did,
        occMeta,
        licenseFor,
      );

    // If target has taxon scope, create an Identification and update the Occurrence
    // to indicate that this is the Occurrence user's accepted ident
    const taxonScope = taxonScopeMap.get(input.surveyTargetUri);
    if (taxonScope) {
      await attachIdentificationToOccurrence(
        did,
        occUri,
        occCid,
        occRkey,
        occurrenceRecord,
        taxonScope,
      );
    }
  }

  // Validate all incidentals before creating any incidental records
  for (const incidental of body.incidentals ?? []) {
    if (!incidental.taxonID || !incidental.scientificName) {
      throw error(422, 'Incidental missing taxonID or scientificName');
    }
  }

  const incidentals = body.incidentals ?? [];
  for (let i = 0; i < incidentals.length; i++) {
    const incidental = incidentals[i];
    const { occUri, occCid, occRkey, occurrenceRecord } =
      await createIncidentalOccurrence(
        incidental,
        i,
        surveyUri,
        body.surveyRkey,
        did,
        occMeta,
      );

    // taxonID validated above; cast bridges string → branded l.UriString
    await attachIdentificationToOccurrence(
      did,
      occUri,
      occCid,
      occRkey,
      occurrenceRecord,
      incidental as TaxonScope,
    );
  }

  const [user] = await sql<{ handle: string }[]>`
    SELECT handle FROM users WHERE did = ${did}
  `;
  return json({ surveyUri, handle: user?.handle ?? '' });
}
