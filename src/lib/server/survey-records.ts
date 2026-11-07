import type { l } from '@atproto/lex';
import { didFromAtUri } from '$lib/atUri';
import type { TaxonScope } from '$lib/lexicons/bio/cuanto/protocolTarget.defs';
import * as Identification from '$lib/lexicons/bio/lexicons/temp/v0-1/identification';
import * as Media from '$lib/lexicons/bio/lexicons/temp/v0-1/media';
import * as Occurrence from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence';
import * as Remark from '$lib/lexicons/bio/lexicons/temp/v0-1/remark';
import {
  DEFAULT_REMARK_LICENSE,
  isKnownLicense,
  type RemarkLicense,
} from '$lib/licenses';
import { DEFAULT_MEDIA_LICENSE, isMediaRef, type MediaInput } from '$lib/media';
import {
  deleteIdentificationsByOccurrenceUris,
  insertIdentification,
} from '$lib/server/db/identifications';
import { deleteMediaByAtUri, insertMedia } from '$lib/server/db/media';
import { deleteRemarkByAtUri, insertRemark } from '$lib/server/db/remarks';
import {
  deleteOccurrenceByAtUri,
  insertOccurrence,
} from '$lib/server/db/surveys';
import { getDefaultRemarkLicense } from '$lib/server/db/users';
import logger from '$lib/server/logger';
import { deleteRecord, PdsSessionExpiredError } from '$lib/server/pds';
import { deterministicTid } from '$lib/tid';
import { recordCid } from './record-cid';
import type { SurveyWritePlan } from './survey-write-plan';

const log = logger.child({ component: 'survey-records' });

type OccurrenceRecord = ReturnType<typeof Occurrence.$build>;

/**
 * Queues an occurrence and, when its target names a taxon, the identification
 * it accepts, onto `plan`.
 *
 * The identification takes the occurrence's (stable) rkey, a different
 * collection so no key collision, so a retried save lands on the same record
 * instead of a duplicate (#13). The two name each other by strong ref, which no
 * pair of records can both get right: the identification names the occurrence
 * as it was before it named the identification back.
 *
 * `exists` says whether the occurrence is already on the PDS. A new
 * occurrence's identification is new too.
 */
export async function planOccurrence(
  plan: SurveyWritePlan,
  rkey: string,
  record: OccurrenceRecord,
  opts: { exists: boolean; taxonScope?: TaxonScope },
): Promise<void> {
  const { did } = plan;
  const uri = `at://${did}/${Occurrence.$nsid}/${rkey}`;
  const { taxonScope } = opts;
  if (!taxonScope) {
    await plan.put(Occurrence.$nsid, rkey, record, {
      exists: opts.exists,
      index: () => insertOccurrence(did, rkey, record, uri),
    });
    return;
  }

  const identRecord = Identification.$build({
    occurrence: {
      uri: uri as l.AtUriString,
      cid: (await recordCid(Occurrence.$nsid, record)) as l.CidString,
    },
    scientificName: taxonScope.scientificName,
    taxonRank: taxonScope.taxonRank,
    ...(taxonScope.kingdom ? { kingdom: taxonScope.kingdom } : {}),
    ...(taxonScope.taxonID
      ? { taxonID: taxonScope.taxonID as l.UriString }
      : {}),
    ...(taxonScope.vernacularName
      ? { vernacularName: taxonScope.vernacularName }
      : {}),
  });
  const withIdent = {
    ...record,
    acceptedIdentificationID: {
      uri: `at://${did}/${Identification.$nsid}/${rkey}` as l.AtUriString,
      cid: (await recordCid(Identification.$nsid, identRecord)) as l.CidString,
    },
  };
  // The occurrence is queued first so it is indexed first: an identification
  // row references its occurrence's.
  await plan.put(Occurrence.$nsid, rkey, withIdent, {
    exists: opts.exists,
    index: () => insertOccurrence(did, rkey, withIdent, uri),
  });
  await plan.put(Identification.$nsid, rkey, identRecord, {
    exists: opts.exists,
    index: (ref) => insertIdentification(did, rkey, identRecord, ref.uri),
  });
}

/**
 * Queues deleting an occurrence along with the records that exist only for
 * it: its identifications, its remark, and its photos. A remark or photo
 * nothing references fills no term, so keeping one would only leave an
 * orphan. An identification in another user's repo is theirs and is left
 * alone, though its index row goes with the occurrence's.
 */
export function planDeleteOccurrence(
  plan: SurveyWritePlan,
  uri: string,
  related: {
    identificationUris: string[];
    remarkUri?: string;
    mediaUris?: string[];
  },
): void {
  // Identification rows reference the occurrence's, so they go first.
  plan.delete(uri, {
    index: async () => {
      await deleteIdentificationsByOccurrenceUris([uri]);
      await deleteOccurrenceByAtUri(uri);
    },
  });
  for (const identUri of related.identificationUris) {
    if (didFromAtUri(identUri) === plan.did) plan.delete(identUri);
  }
  if (related.remarkUri) planDeleteRemark(plan, related.remarkUri);
  for (const mediaUri of related.mediaUris ?? []) {
    planDeleteMedia(plan, mediaUri);
  }
}

// Resolves the account default license to stamp onto a remark whose surveyor
// did not pick one for it. The default is applied here rather than sent by the
// client so a survey drafted offline days ago publishes under whatever default
// is in force when it finally uploads. A stored value we no longer offer is
// ignored rather than trusted onto the record.
async function resolveRemarkLicense(did: string): Promise<RemarkLicense> {
  let stored: string | null = null;
  try {
    stored = await getDefaultRemarkLicense(did);
  } catch (err) {
    log.warn({ err, did }, 'Failed to read default remark license');
  }
  return isKnownLicense(stored) ? stored : DEFAULT_REMARK_LICENSE;
}

/**
 * Returns a function giving the license for each remark in one request: the
 * one picked for it if any, else the account default. The default is looked up
 * at most once, however many remarks (one per counted target) need it.
 */
export function remarkLicenseResolver(
  did: string,
): (picked?: string) => Promise<string> {
  let accountDefault: Promise<RemarkLicense> | undefined;
  return async (picked) => {
    if (picked) return picked;
    accountDefault ??= resolveRemarkLicense(did);
    return accountDefault;
  };
}

/**
 * Queues the bio.lexicons.temp.v0-1.remark record filling `dwcTerm` on
 * `subjectUri` (a survey's eventRemarks or an occurrence's occurrenceRemarks),
 * and returns its AT-URI for the caller to set as the subject's forward
 * reference (eventRemarksID, occurrenceRemarksID). The remark is written in the
 * same batch as its subject, so the subject never names a record that does not
 * exist; the lexicon treats that forward reference as authoritative.
 *
 * `rkey` is normally the subject's own rkey, as an identification reuses its
 * occurrence's: a different collection, so no key collision, and a stable key
 * means a retried survey POST lands on the same remark instead of creating a
 * second one (#13). `exists` says whether the remark is already on the PDS.
 *
 * `license` comes from remarkLicenseResolver. Callers validate a picked one
 * with validateRemark, which also admits a license the remark already had.
 */
export async function planRemark(
  plan: SurveyWritePlan,
  dwcTerm: 'eventRemarks' | 'occurrenceRemarks',
  rkey: string,
  subjectUri: string,
  body: string,
  license: string,
  exists: boolean,
): Promise<string> {
  const record = Remark.$build({
    subject: subjectUri as l.AtUriString,
    dwcTerm,
    body,
    license,
  });
  const { did } = plan;
  const { uri } = await plan.put(Remark.$nsid, rkey, record, {
    exists,
    index: (ref) => insertRemark(did, rkey, record, ref.uri),
  });
  return uri;
}

/**
 * Queues deleting a remark. The caller is responsible for also clearing the
 * forward reference on its subject in the same plan.
 */
export function planDeleteRemark(
  plan: SurveyWritePlan,
  remarkUri: string,
): void {
  plan.delete(remarkUri, { index: () => deleteRemarkByAtUri(remarkUri) });
}

/**
 * Removes a remark. The caller is responsible for also clearing the forward
 * reference on its subject; a remark nothing references fills no term, but
 * leaving a dangling reference would point at a deleted record.
 */
export async function deleteRemark(remarkUri: string): Promise<void> {
  try {
    await deleteRecord(remarkUri);
  } catch (err) {
    if (err instanceof PdsSessionExpiredError) throw err;
    // A record that is already gone from the PDS still has a mirror row to
    // clear, so this is logged rather than fatal.
    log.error({ err, remarkUri }, 'Failed to delete remark record');
  }
  await deleteRemarkByAtUri(remarkUri);
}

/**
 * Queues the media records for an occurrence's photos and returns the strong
 * refs for the occurrence, in order. Refs to existing records pass through.
 *
 * The records go in the same batch as the occurrence, so it never names a
 * record that does not exist.
 *
 * Each record's key derives from the photo's localId, so a retried create or
 * edit lands on it instead of leaving a second one (#13).
 */
export async function planOccurrenceMedia(
  plan: SurveyWritePlan,
  surveyRkey: string,
  media: MediaInput[],
): Promise<{ uri: l.AtUriString; cid: l.CidString }[]> {
  const { did } = plan;
  const refs: { uri: l.AtUriString; cid: l.CidString }[] = [];
  for (const input of media) {
    if (isMediaRef(input)) {
      refs.push({
        uri: input.uri as l.AtUriString,
        cid: input.cid as l.CidString,
      });
      continue;
    }
    const rkey = deterministicTid(`${surveyRkey}/media/${input.localId}`);
    const record = Media.$build({
      image: input.image as unknown as l.BlobRef,
      ...(input.alt ? { alt: input.alt } : {}),
      ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
      license: DEFAULT_MEDIA_LICENSE,
    });
    const { uri, cid } = await plan.put(Media.$nsid, rkey, record, {
      exists: false,
      index: (ref) => insertMedia(did, rkey, record, ref.uri, ref.cid),
    });
    refs.push({ uri: uri as l.AtUriString, cid: cid as l.CidString });
  }
  return refs;
}

/**
 * Queues deleting a media record. As with planDeleteRemark, the caller is
 * responsible for clearing the reference to it in the same plan. The image
 * blob is the PDS's to collect once no record references it.
 */
export function planDeleteMedia(plan: SurveyWritePlan, mediaUri: string): void {
  plan.delete(mediaUri, { index: () => deleteMediaByAtUri(mediaUri) });
}

/**
 * Removes a media record. As with deleteRemark, the caller is responsible for
 * first clearing the reference to it. The image blob is the PDS's to collect
 * once no record references it.
 */
export async function deleteMedia(mediaUri: string): Promise<void> {
  try {
    await deleteRecord(mediaUri);
  } catch (err) {
    if (err instanceof PdsSessionExpiredError) throw err;
    log.error({ err, mediaUri }, 'Failed to delete media record');
  }
  await deleteMediaByAtUri(mediaUri);
}
