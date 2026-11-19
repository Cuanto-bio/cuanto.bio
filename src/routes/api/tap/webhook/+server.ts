import { jsonToLex } from '@atproto/lex';
import { assureAdminAuth, parseTapEvent } from '@atproto/tap';
import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import type { Main as ProtocolTarget } from '$lib/lexicons/bio/cuanto/protocolTarget.defs';
import type { Main as Survey } from '$lib/lexicons/bio/cuanto/survey.defs';
import type { Main as Follow } from '$lib/lexicons/bio/cuanto/surveyProtocol/follow.defs';
import type { Main as SurveyProtocol } from '$lib/lexicons/bio/cuanto/surveyProtocol.defs';
import type { Main as SurveyTarget } from '$lib/lexicons/bio/cuanto/surveyTarget.defs';
import type { Main as Identification } from '$lib/lexicons/bio/lexicons/temp/v0-1/identification.defs';
import * as MediaRecord from '$lib/lexicons/bio/lexicons/temp/v0-1/media';
import type { Main as Occurrence } from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence.defs';
import * as RemarkRecord from '$lib/lexicons/bio/lexicons/temp/v0-1/remark';
import type { Main as Remark } from '$lib/lexicons/bio/lexicons/temp/v0-1/remark.defs';
import sql from '$lib/server/db';
import {
  deleteIdentificationByAtUri,
  deleteIdentificationsByOccurrenceUris,
  insertIdentification,
} from '$lib/server/db/identifications';
import { deleteMediaByAtUri, insertMedia } from '$lib/server/db/media';
import { createFollow, deleteFollow } from '$lib/server/db/protocol-follows';
import { deleteRemarkByAtUri, insertRemark } from '$lib/server/db/remarks';
import {
  insertProtocol,
  insertProtocolTarget,
  tombstoneProtocolByUri,
  tombstoneProtocolTargetsByUris,
} from '$lib/server/db/survey-protocols';
import {
  insertSurveyTarget,
  tombstoneSurveyTargetByUri,
} from '$lib/server/db/survey-targets';
import {
  clearOccurrenceDetached,
  countOccurrencesBySurveyTargetUri,
  type DetachReason,
  deleteOccurrenceByAtUri,
  detachOccurrence,
  insertOccurrence,
  insertSurvey,
} from '$lib/server/db/surveys';
import { getIndexedTaxon } from '$lib/server/db/taxon-mismatches';
import { insertUser } from '$lib/server/db/users';
import logger from '$lib/server/logger';
import {
  checkOccurrenceTaxon,
  recheckOccurrencesForIdentification,
} from '$lib/server/occurrence-taxon-check';
import {
  fetchAtRecord,
  fetchAvatarUrl,
  listAtRecords,
  parseAtUri,
  resolveHandle,
} from '$lib/server/pds';
import type { RequestHandler } from './$types';

const PROTOCOL_NSID = 'bio.cuanto.surveyProtocol';
const PROTOCOL_TARGET_NSID = 'bio.cuanto.protocolTarget';
const SURVEY_NSID = 'bio.cuanto.survey';
const SURVEY_TARGET_NSID = 'bio.cuanto.surveyTarget';
const OCCURRENCE_NSID = 'bio.lexicons.temp.v0-1.occurrence';
const IDENTIFICATION_NSID = 'bio.lexicons.temp.v0-1.identification';
const FOLLOW_NSID = 'bio.cuanto.surveyProtocol.follow';
const REMARK_NSID = 'bio.lexicons.temp.v0-1.remark';
const MEDIA_NSID = 'bio.lexicons.temp.v0-1.media';

const log = logger.child({ component: 'tap-webhook' });

function isFkViolation(e: unknown): boolean {
  return (e as { code?: string }).code === '23503';
}

function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string }).code === '23505';
}

// Surveys are single-user, so an occurrence only belongs to a survey in its own
// author's repo (https://tangled.org/cuanto.bio/cuanto.bio/issues/119).
// Mirrors the guard in insertOccurrence. Returns why the occurrence can't link
// to its survey, or null if it can. A missing eventID is neither; callers
// already handle that case. Malformed is reported separately so a bad record
// isn't logged as a cross-user write.
function surveyLinkProblem(
  occurrenceDid: string,
  surveyUri: string | undefined,
): 'malformed' | 'foreign' | null {
  if (!surveyUri) return null;
  let surveyDid: string;
  try {
    surveyDid = parseAtUri(surveyUri).did;
  } catch {
    return 'malformed';
  }
  return surveyDid === occurrenceDid ? null : 'foreign';
}

const SURVEY_LINK_PROBLEM_MESSAGES = {
  malformed: 'occurrence has a malformed eventID',
  foreign: "occurrence references another user's survey",
} as const;

// Why a media record is invalid, or null if it isn't. The validator needs a
// decoded blob ref, so the JSON form tap delivers goes through jsonToLex first.
// That throws on some input (a `__proto__` key), which has to count as invalid
// too: a 500 here would have tap redeliver the event, whoever published it.
function mediaRecordError(record: unknown): unknown {
  try {
    const result = MediaRecord.$safeValidate(
      jsonToLex(record as Parameters<typeof jsonToLex>[0]),
    );
    return result.success ? null : result.reason;
  } catch (err) {
    return err;
  }
}

async function ensureUser(did: string): Promise<void> {
  const [handle, avatarUrl] = await Promise.all([
    resolveHandle(did),
    fetchAvatarUrl(did),
  ]);
  if (handle) await insertUser(did, handle, avatarUrl);
}

async function backfillProtocol(protocolUri: string): Promise<boolean> {
  const rec = await fetchAtRecord(protocolUri);
  if (!rec) {
    log.warn({ protocolUri }, 'protocol not found on PDS; skipping backfill');
    return false;
  }
  // A URI referenced from another record (e.g. an eventID) can resolve to a
  // record from an unexpected or migrated collection. Only insert it as a
  // protocol if it actually is one, or we'd corrupt the protocols table (#22).
  if ((rec.value as { $type?: string }).$type !== PROTOCOL_NSID) {
    log.warn(
      { protocolUri, type: (rec.value as { $type?: string }).$type },
      'fetched record has unexpected $type; skipping protocol backfill',
    );
    return false;
  }
  const { did, rkey } = parseAtUri(protocolUri);
  await ensureUser(did);

  // listAtRecords has no server-side field filter, so we fetch all targets for
  // the DID and filter client-side. Fetched before opening the transaction so
  // the PDS round-trip doesn't hold the transaction open.
  const allTargets = (await listAtRecords(did, PROTOCOL_TARGET_NSID)) ?? [];
  const targets = allTargets.filter(
    (t) => (t.value as ProtocolTarget).protocol === protocolUri,
  );

  // Insert the protocol and its targets in one transaction. Otherwise a reader
  // between the two writes (e.g. reconcileRetirements in materialize-targets.ts)
  // sees the protocol as indexed with zero targets and mistakes "not yet
  // backfilled" for "the author deleted every target," mass-retiring every
  // surveyor's targets for it.
  await sql.begin(async (tx) => {
    await insertProtocol(
      did,
      rkey,
      rec.value as SurveyProtocol,
      rec.uri,
      rec.cid,
      tx,
    );
    for (const t of targets) {
      const { rkey: tRkey } = parseAtUri(t.uri);
      await insertProtocolTarget(
        did,
        tRkey,
        t.value as ProtocolTarget,
        t.uri,
        tx,
      );
    }
  });

  log.info({ protocolUri }, 'backfilled missing protocol');
  return true;
}

/**
 * Indexes an occurrence and checks its accepted taxon against its target
 * (https://tangled.org/cuanto.bio/cuanto.bio/issues/122). Every path that
 * indexes an occurrence from its PDS record goes through here or does the
 * same: the insert overwrites the taxon a later event would compare against.
 */
async function indexOccurrence(
  did: string,
  rkey: string,
  record: Occurrence,
  atUri: string,
): Promise<void> {
  const prior = await getIndexedTaxon(atUri);
  await insertOccurrence(did, rkey, record, atUri);
  await checkOccurrenceTaxon(atUri, record, prior);
}

async function ingestOccurrencesForSurvey(
  did: string,
  surveyUri: string,
): Promise<void> {
  // listAtRecords has no server-side field filter, so we fetch all occurrences
  // for the DID and filter client-side.
  const occurrences = (await listAtRecords(did, OCCURRENCE_NSID)) ?? [];
  for (const o of occurrences) {
    const occurrence = o.value as Occurrence;
    if (occurrence.eventID === surveyUri) {
      const { rkey: oRkey } = parseAtUri(o.uri);
      await indexOccurrence(did, oRkey, occurrence, o.uri);
      // It names this survey again, so any earlier detachment is undone
      // (https://tangled.org/cuanto.bio/cuanto.bio/issues/121).
      await clearOccurrenceDetached(o.uri);
    }
  }
}

async function backfillSurvey(surveyUri: string): Promise<boolean> {
  const rec = await fetchAtRecord(surveyUri);
  if (!rec) {
    log.warn({ surveyUri }, 'survey not found on PDS; skipping backfill');
    return false;
  }
  // An occurrence's eventID can point at a record from an unexpected or migrated
  // collection. Only insert it as a survey if it actually is one; blindly
  // inserting mismatched records is what duplicated every survey in prod (#22).
  if ((rec.value as { $type?: string }).$type !== SURVEY_NSID) {
    log.warn(
      { surveyUri, type: (rec.value as { $type?: string }).$type },
      'fetched record has unexpected $type; skipping survey backfill',
    );
    return false;
  }
  const { did, rkey } = parseAtUri(surveyUri);
  const surveyRecord = rec.value as Survey;
  await ensureUser(did);
  try {
    await insertSurvey(did, rkey, surveyRecord, rec.uri);
  } catch (e) {
    if (isFkViolation(e)) {
      // The protocol backfill, and the insertSurvey retry after it, can each
      // fail on their own (a genuinely missing/unexpected protocol, or an FK
      // that's still unsatisfiable for reasons the retry can't fix). Either
      // failure means the survey could not be backfilled, not a 500 (#43).
      try {
        const backfilled = await backfillProtocol(surveyRecord.protocol.uri);
        if (!backfilled) return false;
        await insertSurvey(did, rkey, surveyRecord, rec.uri);
      } catch (retryErr) {
        log.warn(
          { surveyUri, err: retryErr },
          'survey backfill retry failed; skipping backfill',
        );
        return false;
      }
    } else {
      throw e;
    }
  }
  await ingestOccurrencesForSurvey(did, surveyUri);
  log.info({ surveyUri }, 'backfilled missing survey');
  return true;
}

export const POST: RequestHandler = async ({ request }) => {
  try {
    assureAdminAuth(
      env.TAP_ADMIN_PASSWORD,
      request.headers.get('Authorization') ?? '',
    );
  } catch {
    log.warn('Unauthorized webhook request');
    return json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json();
  const evt = parseTapEvent(body);

  log.info(
    {
      type: evt.type,
      ...(evt.type === 'record'
        ? { collection: evt.collection, did: evt.did, action: evt.action }
        : {}),
    },
    'tap event received',
  );

  if (evt.type === 'identity') {
    const avatarUrl = await fetchAvatarUrl(evt.did);
    await insertUser(evt.did, evt.handle, avatarUrl);
    log.info({ did: evt.did }, 'upserted user from identity event');
    return json({ ok: true });
  }

  if (evt.type !== 'record') {
    return json({ ok: true });
  }

  const atUri = `at://${evt.did}/${evt.collection}/${evt.rkey}`;

  if (evt.collection === FOLLOW_NSID) {
    if (evt.action === 'create' && evt.record) {
      const follow = evt.record as unknown as Follow;
      const followRecord = {
        atUri,
        did: evt.did,
        rkey: evt.rkey,
        protocolUri: follow.subject,
        createdAt: follow.createdAt,
      };
      try {
        await createFollow(followRecord);
      } catch (e) {
        if (isFkViolation(e)) {
          const backfilled = await backfillProtocol(followRecord.protocolUri);
          if (backfilled) await createFollow(followRecord);
        } else if (isUniqueViolation(e)) {
          log.info({ atUri }, 'follow already exists, skipping');
        } else {
          throw e;
        }
      }
      log.info({ atUri }, 'ingested protocol follow');
    } else if (evt.action === 'delete') {
      await deleteFollow(atUri);
      log.info({ atUri }, 'deleted protocol follow');
    }
    return json({ ok: true });
  }

  if (evt.collection === SURVEY_TARGET_NSID) {
    if (evt.action === 'create' && evt.record) {
      const target = evt.record as unknown as SurveyTarget;
      await insertSurveyTarget(
        evt.did,
        evt.rkey,
        target,
        atUri,
        target.protocolTargetID,
        evt.rev,
      );
      log.info({ atUri }, 'ingested survey target');
    } else if (evt.action === 'delete') {
      // Tombstoned, not removed: the row is what keeps already-recorded
      // detections joinable and remembers the original adoption time (#41).
      const occurrences = await countOccurrencesBySurveyTargetUri(atUri);
      await tombstoneSurveyTargetByUri(atUri, evt.rev);
      if (occurrences > 0) {
        log.warn(
          { atUri, occurrences },
          'tombstoned survey target that has occurrences',
        );
      } else {
        log.info({ atUri }, 'tombstoned survey target');
      }
    }
    return json({ ok: true });
  }

  if (evt.collection === PROTOCOL_TARGET_NSID && evt.action === 'delete') {
    await tombstoneProtocolTargetsByUris([atUri]);
    log.info({ atUri }, 'deleted protocol target');
    return json({ ok: true });
  }

  // Tombstone rather than hard-delete: surveys.protocol_uri and occurrences
  // (via surveys) both reach survey_protocols through ON DELETE CASCADE
  // foreign keys, so a hard delete here would silently wipe every survey and
  // occurrence recorded under the protocol (issue #25).
  if (evt.collection === PROTOCOL_NSID && evt.action === 'delete') {
    await tombstoneProtocolByUri(atUri);
    log.info({ atUri }, 'deleted survey protocol');
    return json({ ok: true });
  }

  if (evt.collection === OCCURRENCE_NSID && evt.action === 'delete') {
    // Remove dependent identifications first; identifications.occurrence_uri has
    // no ON DELETE CASCADE, so deleting the occurrence while they exist fails the
    // identifications_occurrence_uri_fkey constraint.
    await deleteIdentificationsByOccurrenceUris([atUri]);
    await deleteOccurrenceByAtUri(atUri);
    log.info({ atUri }, 'deleted occurrence');
    return json({ ok: true });
  }

  if (evt.collection === IDENTIFICATION_NSID && evt.action === 'delete') {
    await deleteIdentificationByAtUri(atUri);
    log.info({ atUri }, 'deleted identification');
    return json({ ok: true });
  }

  if (evt.collection === REMARK_NSID && evt.action === 'delete') {
    await deleteRemarkByAtUri(atUri);
    log.info({ atUri }, 'deleted remark');
    return json({ ok: true });
  }

  if (evt.collection === MEDIA_NSID && evt.action === 'delete') {
    await deleteMediaByAtUri(atUri);
    log.info({ atUri }, 'deleted media');
    return json({ ok: true });
  }

  if (!evt.record || evt.action === 'delete') {
    return json({ ok: true });
  }

  if (evt.collection === PROTOCOL_NSID) {
    await ensureUser(evt.did);
    await insertProtocol(
      evt.did,
      evt.rkey,
      evt.record as unknown as SurveyProtocol,
      atUri,
      evt.cid ?? '',
    );
    log.info({ atUri }, 'ingested survey protocol');
  } else if (evt.collection === PROTOCOL_TARGET_NSID) {
    const target = evt.record as unknown as ProtocolTarget;
    try {
      await insertProtocolTarget(evt.did, evt.rkey, target, atUri);
    } catch (e) {
      if (isFkViolation(e)) {
        const backfilled = await backfillProtocol(target.protocol);
        if (backfilled)
          await insertProtocolTarget(evt.did, evt.rkey, target, atUri);
      } else throw e;
    }
    log.info({ atUri }, 'ingested protocol target');
  } else if (evt.collection === SURVEY_NSID) {
    await ensureUser(evt.did);
    const survey = evt.record as unknown as Survey;
    let inserted = false;
    try {
      await insertSurvey(evt.did, evt.rkey, survey, atUri);
      inserted = true;
    } catch (e) {
      if (isFkViolation(e)) {
        const backfilled = await backfillProtocol(survey.protocol.uri);
        if (backfilled) {
          // The retry can itself fail (an FK that's still unsatisfiable for
          // reasons the retry can't fix, a transient DB error): that means
          // the survey could not be ingested, not a 500 (#43).
          try {
            await insertSurvey(evt.did, evt.rkey, survey, atUri);
            inserted = true;
          } catch (retryErr) {
            log.warn(
              { atUri, err: retryErr },
              'survey insert retry failed after protocol backfill; skipping ingestion',
            );
          }
        }
      } else throw e;
    }
    if (inserted) {
      // Only ingest matching occurrences once the survey row itself exists,
      // or their inserts would violate fk_occurrence_survey against a survey
      // that was never written.
      await ingestOccurrencesForSurvey(evt.did, atUri);
      log.info({ atUri }, 'ingested survey');
    } else {
      // The protocol backfill was refused (unexpected $type, per #22) or the
      // protocol was genuinely missing: the survey could not be ingested, not
      // a 500.
      log.warn(
        { atUri },
        'survey references unknown protocol; skipping ingestion',
      );
    }
  } else if (evt.collection === OCCURRENCE_NSID) {
    const occurrence = evt.record as unknown as Occurrence;
    const surveyUri = occurrence.eventID;
    // insertOccurrence would skip this too, but silently, without the FK error
    // that triggers a survey backfill; checking here keeps it from being
    // logged as ingested.
    const linkProblem = surveyLinkProblem(evt.did, surveyUri);
    // An occurrence we already index under a survey, edited elsewhere so it no
    // longer names that survey, is flagged for its owner rather than left
    // stale (https://tangled.org/cuanto.bio/cuanto.bio/issues/121). A
    // malformed eventID isn't a deliberate edit, so it isn't flagged.
    const detachReason: DetachReason | null = !surveyUri
      ? 'event_id_removed'
      : linkProblem === 'foreign'
        ? 'foreign_survey'
        : null;
    if (detachReason) {
      if (await detachOccurrence(atUri, occurrence, detachReason)) {
        log.warn(
          { atUri, surveyUri, reason: detachReason },
          'occurrence detached from its survey',
        );
        return json({ ok: true });
      }
      if (!surveyUri) {
        log.info({ atUri }, 'occurrence has no eventID; skipping ingestion');
        return json({ ok: true });
      }
    }
    if (linkProblem) {
      log.warn(
        { atUri, surveyUri },
        `${SURVEY_LINK_PROBLEM_MESSAGES[linkProblem]}; skipping ingestion`,
      );
      return json({ ok: true });
    }
    // Read before the insert overwrites it: an update that removes the accepted
    // taxon can only be told from one that never had it by what was indexed
    // (https://tangled.org/cuanto.bio/cuanto.bio/issues/122).
    const priorTaxon = await getIndexedTaxon(atUri);
    let inserted = false;
    let backfillErr: unknown;
    try {
      await insertOccurrence(evt.did, evt.rkey, occurrence, atUri);
      inserted = true;
    } catch (e) {
      if (isFkViolation(e) && surveyUri) {
        // backfillSurvey, and the insertOccurrence retry after it, can each
        // fail on their own: a genuinely missing/unexpected survey, or an FK
        // that's still unsatisfiable for reasons the retry can't fix. Either
        // failure means the occurrence could not be ingested, not a 500 (#43).
        try {
          const backfilled = await backfillSurvey(surveyUri);
          if (backfilled) {
            await insertOccurrence(evt.did, evt.rkey, occurrence, atUri);
            inserted = true;
          }
        } catch (retryErr) {
          backfillErr = retryErr;
        }
      } else throw e;
    }
    if (inserted) {
      await clearOccurrenceDetached(atUri);
      await checkOccurrenceTaxon(atUri, occurrence, priorTaxon);
      log.info({ atUri }, 'ingested occurrence');
    } else {
      // backfillSurvey returned false, or the recovery attempt itself failed
      // (backfillErr): the eventID resolved to a missing record or one from
      // an unexpected collection (#22), or its FK was otherwise unsatisfiable,
      // so the occurrence was not ingested.
      log.warn(
        { atUri, surveyUri, ...(backfillErr ? { err: backfillErr } : {}) },
        'occurrence references unknown survey; skipping ingestion',
      );
    }
  } else if (evt.collection === IDENTIFICATION_NSID) {
    const identification = evt.record as unknown as Identification;
    // Each skip path below logs its own warning; only a real insert is logged
    // as ingested.
    let identificationInserted = false;
    try {
      await insertIdentification(evt.did, evt.rkey, identification, atUri);
      identificationInserted = true;
    } catch (e) {
      if (isFkViolation(e)) {
        const occurrenceUri = identification.occurrence?.uri;
        log.warn(
          { atUri, occurrenceUri, errorCode: (e as { code?: string }).code },
          'identification FK violation; attempting backfill',
        );
        if (!occurrenceUri) {
          log.warn({ atUri }, 'identification has no occurrence.uri; skipping');
        } else {
          const occRec = await fetchAtRecord(occurrenceUri);
          const occSurveyUri = (occRec?.value as Occurrence | undefined)
            ?.eventID;
          const occLinkProblem = occRec
            ? surveyLinkProblem(parseAtUri(occurrenceUri).did, occSurveyUri)
            : null;
          if (!occRec) {
            log.warn(
              { atUri, occurrenceUri },
              'occurrence not found on PDS; skipping identification',
            );
          } else if (
            (occRec.value as { $type?: string }).$type !== OCCURRENCE_NSID
          ) {
            // The referenced URI resolved to a record from an unexpected or
            // migrated collection; do not insert it as an occurrence (#22).
            log.warn(
              {
                atUri,
                occurrenceUri,
                type: (occRec.value as { $type?: string }).$type,
              },
              'fetched record has unexpected $type; skipping occurrence backfill',
            );
          } else if (occLinkProblem) {
            log.warn(
              { atUri, occurrenceUri, surveyUri: occSurveyUri },
              `${SURVEY_LINK_PROBLEM_MESSAGES[occLinkProblem]}; skipping identification`,
            );
          } else {
            const occ = occRec.value as Occurrence;
            const { did: occDid, rkey: occRkey } = parseAtUri(occurrenceUri);
            let occurrenceInserted = false;
            try {
              await indexOccurrence(occDid, occRkey, occ, occurrenceUri);
              log.info(
                { atUri, occurrenceUri },
                'backfilled missing occurrence',
              );
              occurrenceInserted = true;
            } catch (occErr) {
              if (isFkViolation(occErr) && occ.eventID) {
                log.warn(
                  { atUri, occurrenceUri, surveyUri: occ.eventID },
                  'occurrence FK violation; backfilling survey',
                );
                // TODO: backfillSurvey fetches all occurrences for the DID via
                // listAtRecords, which becomes expensive at scale. Consider
                // running this in a background job, or relying on tap delivering
                // the survey and occurrence events independently before the
                // identification event arrives.
                const backfilled = await backfillSurvey(occ.eventID);
                if (backfilled) {
                  await indexOccurrence(occDid, occRkey, occ, occurrenceUri);
                  log.info(
                    { atUri, occurrenceUri, surveyUri: occ.eventID },
                    'backfilled missing survey and occurrence',
                  );
                  occurrenceInserted = true;
                }
              } else throw occErr;
            }
            if (occurrenceInserted) {
              try {
                await insertIdentification(
                  evt.did,
                  evt.rkey,
                  identification,
                  atUri,
                );
                identificationInserted = true;
              } catch (idErr) {
                if (isFkViolation(idErr)) {
                  log.warn(
                    { atUri, occurrenceUri },
                    'identification FK violation after backfill; skipping',
                  );
                } else throw idErr;
              }
            } else {
              log.warn(
                { atUri, occurrenceUri, surveyUri: occ.eventID },
                'survey could not be backfilled; skipping identification',
              );
            }
          }
        }
      } else throw e;
    }
    if (identificationInserted) {
      await recheckOccurrencesForIdentification(atUri);
      log.info({ atUri }, 'ingested identification');
    }
  }

  if (evt.collection === REMARK_NSID) {
    // No FK to chase and so no backfill branch: remarks deliberately have no
    // foreign key to their subject, because tap can deliver a remark before the
    // record it describes and because a remark can name any record as its
    // subject. An early one simply lands and waits to be pointed at. We also
    // ingest terms we do not consume yet (occurrenceRemarks, #74) rather than
    // drop them, since another client may already be writing them.
    // Unlike our own collections, anyone can publish under this NSID, so
    // validate against the lexicon: a record missing subject or dwcTerm would
    // violate NOT NULL and stall tap on retries, and a non-string body would
    // break the survey page that renders it.
    const result = RemarkRecord.$safeValidate(evt.record);
    if (!result.success) {
      log.warn(
        { atUri, err: result.reason },
        'invalid remark; skipping ingestion',
      );
      return json({ ok: true });
    }
    await insertRemark(evt.did, evt.rkey, result.value as Remark, atUri);
    log.info({ atUri }, 'ingested remark');
  }

  if (evt.collection === MEDIA_NSID) {
    // No FK and no backfill branch, for the same reasons as remarks above, and
    // validated for the same reason: anyone can publish under this NSID. The
    // raw record is what gets stored, keeping it JSON.
    const invalid = mediaRecordError(evt.record);
    if (invalid) {
      log.warn({ atUri, err: invalid }, 'invalid media; skipping ingestion');
      return json({ ok: true });
    }
    await insertMedia(evt.did, evt.rkey, evt.record, atUri, evt.cid ?? null);
    log.info({ atUri }, 'ingested media');
  }

  return json({ ok: true });
};
