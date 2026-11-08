import { parseAtUri } from '$lib/atUri';
import * as Survey from '$lib/lexicons/bio/cuanto/survey';
import * as Identification from '$lib/lexicons/bio/lexicons/temp/v0-1/identification';
import * as Media from '$lib/lexicons/bio/lexicons/temp/v0-1/media';
import * as Occurrence from '$lib/lexicons/bio/lexicons/temp/v0-1/occurrence';
import * as Remark from '$lib/lexicons/bio/lexicons/temp/v0-1/remark';
import logger from '$lib/server/logger';
import {
  type AtRecord,
  applyWrites,
  fetchAtRecord,
  MAX_WRITES_PER_CALL,
  PdsSessionExpiredError,
  type RepoWrite,
  type RepoWriteResult,
} from '$lib/server/pds';
import { recordCid } from './record-cid';

const log = logger.child({ component: 'survey-write-plan' });

export type StrongRef = { uri: string; cid: string };

// Where a write goes in the batch. A record follows the ones it names, so if a
// save is too big for one applyWrites call and a later call fails, no record
// already written names one that was not: remarks and photos, then the survey,
// then identifications, then the occurrences naming all of them. An
// identification names its occurrence too, which can't be helped. Deletes go
// last, an occurrence before the records it named.
const PUT_STAGE: Record<string, number> = {
  [Remark.$nsid]: 0,
  [Media.$nsid]: 0,
  [Survey.$nsid]: 1,
  [Identification.$nsid]: 2,
  [Occurrence.$nsid]: 3,
};
const DELETE_STAGE: Record<string, number> = { [Occurrence.$nsid]: 4 };
const LAST_STAGE = 5;

type Planned = { write: RepoWrite; stage: number; cid?: string };

// How many records to look up at once when reconciling a failed batch.
const LOOKUP_CONCURRENCY = 8;

/**
 * The PDS writes for one survey save, committed together with applyWrites so
 * that a failure partway leaves nothing behind (#116), and the index updates
 * that follow from them, run only once the PDS has them.
 *
 * Every record's CID is computed when it is queued, so a record written in the
 * same batch can name it by strong ref.
 */
export class SurveyWritePlan {
  readonly did: string;
  // Keyed by collection/rkey: a second write to a record replaces the first.
  private writes = new Map<string, Planned>();
  private indexSteps: (() => Promise<void>)[] = [];

  constructor(did: string) {
    this.did = did;
  }

  /**
   * Queues writing `record` at `collection`/`rkey` and returns the strong ref
   * other records can name it by. `exists` says whether the record is already
   * on the PDS, as far as the index knows; a batch has no upsert, and commit
   * corrects a wrong guess. `index` runs after the commit with the record's
   * ref.
   *
   * `current` is the record as the index has it. When `record` is the same,
   * no write is queued, though `index` still runs: an update that leaves a
   * record's CID unchanged is no valid repo operation to indigo's tap, which
   * drops the whole commit, records created in it and all
   * (https://tangled.org/cuanto.bio/cuanto.bio/issues/120).
   */
  async put(
    collection: string,
    rkey: string,
    record: unknown,
    opts: {
      exists: boolean;
      current?: unknown;
      index?: (ref: StrongRef) => Promise<void>;
    },
  ): Promise<StrongRef> {
    const ref = {
      uri: `at://${this.did}/${collection}/${rkey}`,
      cid: await recordCid(collection, record),
    };
    const { index } = opts;
    if (index) this.indexSteps.push(() => index(ref));
    const key = `${collection}/${rkey}`;
    if (
      opts.exists &&
      opts.current !== undefined &&
      (await recordCid(collection, opts.current)) === ref.cid
    ) {
      this.writes.delete(key);
      return ref;
    }
    this.writes.set(key, {
      write: {
        action: opts.exists ? 'update' : 'create',
        collection,
        rkey,
        record,
      },
      stage: PUT_STAGE[collection] ?? 0,
      cid: ref.cid,
    });
    return ref;
  }

  /**
   * Queues deleting the record at `uri`, which must be in this plan's repo.
   * `index` runs after the commit.
   */
  delete(uri: string, opts: { index?: () => Promise<void> } = {}): void {
    const { did, collection, rkey } = parseAtUri(uri);
    if (did !== this.did) {
      throw new Error(`Cannot delete ${uri} from the repo of ${this.did}`);
    }
    this.writes.set(`${collection}/${rkey}`, {
      write: { action: 'delete', collection, rkey },
      stage: DELETE_STAGE[collection] ?? LAST_STAGE,
    });
    if (opts.index) this.indexSteps.push(opts.index);
  }

  /** Queues an index update with no PDS write of its own. */
  afterCommit(step: () => Promise<void>): void {
    this.indexSteps.push(step);
  }

  /**
   * Writes everything to the PDS, then updates the index. A save of more
   * writes than one applyWrites call takes goes in several calls, in stage
   * order, and is atomic only per call. Nothing is indexed unless every call
   * succeeds.
   */
  async commit(): Promise<void> {
    const planned = [...this.writes.values()].sort((a, b) => a.stage - b.stage);
    for (let i = 0; i < planned.length; i += MAX_WRITES_PER_CALL) {
      await this.commitChunk(planned.slice(i, i + MAX_WRITES_PER_CALL));
    }
    for (const step of this.indexSteps) await step();
  }

  private async commitChunk(chunk: Planned[]): Promise<void> {
    let sent = chunk;
    let results: RepoWriteResult[];
    try {
      results = await applyWrites(
        this.did,
        sent.map((p) => p.write),
      );
    } catch (err) {
      if (err instanceof PdsSessionExpiredError) throw err;
      const reconciled = await this.reconcile(chunk);
      if (!reconciled) throw err;
      log.warn(
        { err, did: this.did },
        'applyWrites failed on records whose state differed from the index; retrying',
      );
      sent = reconciled;
      if (sent.length === 0) return;
      results = await applyWrites(
        this.did,
        sent.map((p) => p.write),
      );
    }
    for (const [i, result] of results.entries()) {
      const expected = sent[i]?.cid;
      if (expected && result.cid && result.cid !== expected) {
        // Another record in the batch names this one by the expected CID.
        log.error(
          { uri: result.uri, cid: result.cid, expected },
          'PDS gave a record a different CID than the one computed for it',
        );
      }
    }
  }

  // A batch fails whole on a create of a record that exists, or an update or
  // delete of one that does not. That happens when a save's earlier attempt
  // landed but its response was lost, or the index is otherwise behind the
  // PDS. Returns the chunk with each write matched to what is on the PDS, or
  // null when nothing needs to change (or it can't be checked), so the
  // failure was something else. A record the PDS already has as planned is
  // left out, as put leaves out an unchanged one
  // (https://tangled.org/cuanto.bio/cuanto.bio/issues/120).
  private async reconcile(chunk: Planned[]): Promise<Planned[] | null> {
    let found: (AtRecord | null)[];
    try {
      found = await this.lookUp(chunk.map((p) => p.write));
    } catch (err) {
      log.error({ err }, 'Failed to check records after applyWrites failed');
      return null;
    }
    let changed = false;
    const reconciled: Planned[] = [];
    for (const [i, planned] of chunk.entries()) {
      const { write } = planned;
      const onPds = found[i];
      if (write.action === 'delete') {
        if (onPds) reconciled.push(planned);
        else changed = true;
        continue;
      }
      const action = onPds ? 'update' : 'create';
      if (action !== write.action) changed = true;
      if (planned.cid && onPds?.cid === planned.cid) continue;
      reconciled.push({ ...planned, write: { ...write, action } });
    }
    return changed ? reconciled : null;
  }

  // Each record on the PDS, or null where there is none. getRecord's CID is
  // optional, so a record that comes back without one still exists.
  private async lookUp(writes: RepoWrite[]): Promise<(AtRecord | null)[]> {
    const found: (AtRecord | null)[] = [];
    for (let i = 0; i < writes.length; i += LOOKUP_CONCURRENCY) {
      const batch = writes.slice(i, i + LOOKUP_CONCURRENCY);
      found.push(
        ...(await Promise.all(
          batch.map((w) =>
            fetchAtRecord(`at://${this.did}/${w.collection}/${w.rkey}`),
          ),
        )),
      );
    }
    return found;
  }
}
