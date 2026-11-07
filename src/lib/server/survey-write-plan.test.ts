import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/pds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$lib/server/pds')>();
  return {
    MAX_WRITES_PER_CALL: actual.MAX_WRITES_PER_CALL,
    PdsSessionExpiredError: actual.PdsSessionExpiredError,
    applyWrites: vi.fn(),
    fetchAtRecord: vi.fn(),
  };
});

const mockLog = vi.hoisted(() => ({
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));
vi.mock('$lib/server/logger', () => ({
  default: { child: () => mockLog },
}));

import {
  applyWrites,
  fetchAtRecord,
  PdsSessionExpiredError,
  type RepoWrite,
} from '$lib/server/pds';
import { recordCid } from './record-cid';
import { SurveyWritePlan } from './survey-write-plan';

const DID = 'did:plc:test';
const SURVEY = 'bio.cuanto.survey';
const OCC = 'bio.lexicons.temp.v0-1.occurrence';
const IDENT = 'bio.lexicons.temp.v0-1.identification';
const REMARK = 'bio.lexicons.temp.v0-1.remark';
const MEDIA = 'bio.lexicons.temp.v0-1.media';

const uri = (collection: string, rkey: string) =>
  `at://${DID}/${collection}/${rkey}`;

// The PDS answers every write with the CID it computed for the record, which
// for a well-behaved PDS is the one recordCid gives.
async function pdsResults(_did: string, writes: RepoWrite[]) {
  return Promise.all(
    writes.map(async (w) =>
      w.action === 'delete'
        ? {}
        : {
            uri: uri(w.collection, w.rkey),
            cid: await recordCid(w.collection, w.record),
          },
    ),
  );
}

function sentWrites(call = 0) {
  return vi.mocked(applyWrites).mock.calls[call][1];
}

function paths(writes: RepoWrite[]) {
  return writes.map((w) => `${w.action} ${w.collection}/${w.rkey}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(applyWrites).mockImplementation(pdsResults);
  vi.mocked(fetchAtRecord).mockResolvedValue(null);
});

describe('SurveyWritePlan', () => {
  test('put returns the AT-URI and the CID the PDS will give the record', async () => {
    const plan = new SurveyWritePlan(DID);
    const record = { body: 'hi' };
    const ref = await plan.put(REMARK, 'r1', record, { exists: false });
    expect(ref).toEqual({
      uri: uri(REMARK, 'r1'),
      cid: await recordCid(REMARK, record),
    });
  });

  test('commits every write in one applyWrites call, creating new records and updating existing ones', async () => {
    const plan = new SurveyWritePlan(DID);
    await plan.put(SURVEY, 's1', { a: 1 }, { exists: true });
    await plan.put(OCC, 'o1', { b: 2 }, { exists: false });
    plan.delete(uri(OCC, 'o2'));

    await plan.commit();

    expect(applyWrites).toHaveBeenCalledOnce();
    expect(vi.mocked(applyWrites).mock.calls[0][0]).toBe(DID);
    expect(sentWrites()).toEqual([
      { action: 'update', collection: SURVEY, rkey: 's1', record: { a: 1 } },
      { action: 'create', collection: OCC, rkey: 'o1', record: { b: 2 } },
      { action: 'delete', collection: OCC, rkey: 'o2' },
    ]);
  });

  test('orders writes so a record comes after the ones it names, whatever order they were queued in', async () => {
    const plan = new SurveyWritePlan(DID);
    plan.delete(uri(REMARK, 'old-remark'));
    plan.delete(uri(IDENT, 'gone'));
    plan.delete(uri(OCC, 'gone'));
    await plan.put(OCC, 'o1', {}, { exists: false });
    await plan.put(IDENT, 'o1', {}, { exists: false });
    await plan.put(SURVEY, 's1', {}, { exists: false });
    await plan.put(MEDIA, 'm1', {}, { exists: false });
    await plan.put(REMARK, 's1', {}, { exists: false });

    await plan.commit();

    expect(paths(sentWrites())).toEqual([
      `create ${MEDIA}/m1`,
      `create ${REMARK}/s1`,
      `create ${SURVEY}/s1`,
      `create ${IDENT}/o1`,
      `create ${OCC}/o1`,
      // An occurrence goes before the records it named, so it never names a
      // deleted one.
      `delete ${OCC}/gone`,
      `delete ${REMARK}/old-remark`,
      `delete ${IDENT}/gone`,
    ]);
  });

  test('a second write to the same record replaces the first', async () => {
    const plan = new SurveyWritePlan(DID);
    await plan.put(REMARK, 'r1', { body: 'first' }, { exists: false });
    await plan.put(REMARK, 'r1', { body: 'second' }, { exists: false });

    await plan.commit();

    expect(sentWrites()).toEqual([
      {
        action: 'create',
        collection: REMARK,
        rkey: 'r1',
        record: { body: 'second' },
      },
    ]);
  });

  test('indexes only after the commit, in the order the steps were queued', async () => {
    const order: string[] = [];
    vi.mocked(applyWrites).mockImplementation(async (did, writes) => {
      order.push('commit');
      return pdsResults(did, writes);
    });
    const plan = new SurveyWritePlan(DID);
    await plan.put(
      IDENT,
      'o1',
      {},
      {
        exists: false,
        index: async (ref) => {
          order.push(`ident ${ref.uri}`);
        },
      },
    );
    await plan.put(
      OCC,
      'o1',
      {},
      {
        exists: false,
        index: async () => {
          order.push('occ');
        },
      },
    );
    plan.delete(uri(OCC, 'gone'), {
      index: async () => {
        order.push('delete');
      },
    });
    plan.afterCommit(async () => {
      order.push('after');
    });

    await plan.commit();

    expect(order).toEqual([
      'commit',
      `ident ${uri(IDENT, 'o1')}`,
      'occ',
      'delete',
      'after',
    ]);
  });

  test('indexes nothing when the commit fails', async () => {
    vi.mocked(applyWrites).mockRejectedValue(new Error('boom'));
    const index = vi.fn();
    const plan = new SurveyWritePlan(DID);
    await plan.put(OCC, 'o1', {}, { exists: true, index });
    plan.afterCommit(index);

    await expect(plan.commit()).rejects.toThrow('boom');
    expect(index).not.toHaveBeenCalled();
  });

  test('makes no PDS call for an empty plan, but still runs its index steps', async () => {
    const index = vi.fn();
    const plan = new SurveyWritePlan(DID);
    plan.afterCommit(index);

    await plan.commit();

    expect(applyWrites).not.toHaveBeenCalled();
    expect(index).toHaveBeenCalledOnce();
  });

  test('splits more writes than one call takes into calls of at most 200, keeping the order', async () => {
    const plan = new SurveyWritePlan(DID);
    await plan.put(SURVEY, 's1', {}, { exists: false });
    for (let i = 0; i < 250; i++) {
      await plan.put(OCC, `o${i}`, {}, { exists: false });
    }
    for (let i = 0; i < 250; i++) {
      await plan.put(MEDIA, `m${i}`, {}, { exists: false });
    }

    await plan.commit();

    expect(applyWrites).toHaveBeenCalledTimes(3);
    const sizes = [0, 1, 2].map((i) => sentWrites(i).length);
    expect(sizes).toEqual([200, 200, 101]);
    const all = [0, 1, 2].flatMap((i) => paths(sentWrites(i)));
    expect(all.slice(0, 250).every((p) => p.includes(MEDIA))).toBe(true);
    expect(all[250]).toBe(`create ${SURVEY}/s1`);
    expect(all.slice(251).every((p) => p.includes(OCC))).toBe(true);
  });

  test('stops at a chunk that fails, leaving later chunks unsent and nothing indexed', async () => {
    vi.mocked(applyWrites)
      .mockImplementationOnce(pdsResults)
      .mockRejectedValue(new PdsSessionExpiredError());
    const index = vi.fn();
    const plan = new SurveyWritePlan(DID);
    for (let i = 0; i < 450; i++) {
      await plan.put(OCC, `o${i}`, {}, { exists: false, index });
    }

    await expect(plan.commit()).rejects.toBeInstanceOf(PdsSessionExpiredError);
    expect(applyWrites).toHaveBeenCalledTimes(2);
    expect(index).not.toHaveBeenCalled();
  });

  describe('when the PDS rejects a write for the state of its record', () => {
    // What a batch planned before a lost response looks like on retry: the
    // records the earlier save wrote are already there.
    test('matches each write to what is on the PDS and retries once', async () => {
      vi.mocked(applyWrites)
        .mockRejectedValueOnce(
          new Error('There is already a value at key: occ/o-new'),
        )
        .mockImplementation(pdsResults);
      vi.mocked(fetchAtRecord).mockImplementation(async (atUri) =>
        atUri === uri(OCC, 'o-new') || atUri === uri(REMARK, 'r-there')
          ? { uri: atUri, cid: 'bafy', value: {} }
          : null,
      );
      const index = vi.fn();
      const plan = new SurveyWritePlan(DID);
      await plan.put(OCC, 'o-new', { n: 1 }, { exists: false, index });
      await plan.put(SURVEY, 's-gone', { s: 1 }, { exists: true });
      plan.delete(uri(OCC, 'o-gone'));
      plan.delete(uri(REMARK, 'r-there'));

      await plan.commit();

      expect(applyWrites).toHaveBeenCalledTimes(2);
      expect(paths(sentWrites(1))).toEqual([
        `create ${SURVEY}/s-gone`,
        `update ${OCC}/o-new`,
        `delete ${REMARK}/r-there`,
      ]);
      expect(index).toHaveBeenCalledOnce();
      expect(mockLog.warn).toHaveBeenCalled();
    });

    test('skips the retry when every write it would make is a delete of a missing record', async () => {
      vi.mocked(applyWrites).mockRejectedValueOnce(
        new Error('Could not find a record with key: occ/o-gone'),
      );
      const index = vi.fn();
      const plan = new SurveyWritePlan(DID);
      plan.delete(uri(OCC, 'o-gone'), { index });

      await plan.commit();

      expect(applyWrites).toHaveBeenCalledOnce();
      expect(index).toHaveBeenCalledOnce();
    });

    test('rethrows the original error when the PDS already matches the plan', async () => {
      const original = new Error('InternalServerError');
      vi.mocked(applyWrites).mockRejectedValueOnce(original);
      vi.mocked(fetchAtRecord).mockImplementation(async (atUri) =>
        atUri === uri(SURVEY, 's1')
          ? { uri: atUri, cid: 'bafy', value: {} }
          : null,
      );
      const plan = new SurveyWritePlan(DID);
      await plan.put(SURVEY, 's1', {}, { exists: true });
      await plan.put(OCC, 'o1', {}, { exists: false });

      await expect(plan.commit()).rejects.toBe(original);
      expect(applyWrites).toHaveBeenCalledOnce();
    });

    test('rethrows the original error when the records cannot be checked', async () => {
      const original = new Error('InternalServerError');
      vi.mocked(applyWrites).mockRejectedValueOnce(original);
      vi.mocked(fetchAtRecord).mockRejectedValue(new Error('network'));
      const plan = new SurveyWritePlan(DID);
      await plan.put(OCC, 'o1', {}, { exists: false });

      await expect(plan.commit()).rejects.toBe(original);
      expect(applyWrites).toHaveBeenCalledOnce();
    });

    test('lets a failed retry propagate', async () => {
      vi.mocked(applyWrites)
        .mockRejectedValueOnce(new Error('first'))
        .mockRejectedValueOnce(new Error('second'));
      vi.mocked(fetchAtRecord).mockResolvedValue({
        uri: 'x',
        cid: 'bafy',
        value: {},
      });
      const plan = new SurveyWritePlan(DID);
      await plan.put(OCC, 'o1', {}, { exists: false });

      await expect(plan.commit()).rejects.toThrow('second');
      expect(applyWrites).toHaveBeenCalledTimes(2);
    });
  });

  test('does not check or retry when the session is dead', async () => {
    vi.mocked(applyWrites).mockRejectedValue(new PdsSessionExpiredError());
    const plan = new SurveyWritePlan(DID);
    await plan.put(OCC, 'o1', {}, { exists: false });

    await expect(plan.commit()).rejects.toBeInstanceOf(PdsSessionExpiredError);
    expect(fetchAtRecord).not.toHaveBeenCalled();
    expect(applyWrites).toHaveBeenCalledOnce();
  });

  test('logs when the PDS gives a record a different CID than the one other records name', async () => {
    vi.mocked(applyWrites).mockResolvedValue([
      { uri: uri(OCC, 'o1'), cid: 'bafyother' },
    ]);
    const plan = new SurveyWritePlan(DID);
    await plan.put(OCC, 'o1', {}, { exists: false });

    await plan.commit();

    expect(mockLog.error).toHaveBeenCalledWith(
      expect.objectContaining({ uri: uri(OCC, 'o1'), cid: 'bafyother' }),
      expect.any(String),
    );
  });
});
