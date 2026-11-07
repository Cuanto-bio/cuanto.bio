import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/db', () => {
  const tag = Object.assign(
    vi.fn(() => Promise.resolve([])),
    { json: (v: unknown) => v },
  );
  return { default: tag };
});

import type { Survey } from '$lib/offline/db';
import sql from '$lib/server/db';
import { attachMedia } from './media';

const mockSql = sql as unknown as ReturnType<typeof vi.fn>;

const DID = 'did:plc:surveyor';
const MEDIA_URI = `at://${DID}/bio.lexicons.temp.v0-1.media/m1`;
const REF = { uri: MEDIA_URI, cid: 'bafyrecord' };
const ROW = {
  at_uri: MEDIA_URI,
  cid: 'bafyrecord',
  record: {
    $type: 'bio.lexicons.temp.v0-1.media',
    image: {
      $type: 'blob',
      ref: { $link: 'bafkblob' },
      mimeType: 'image/jpeg',
      size: 3,
    },
  },
};

function survey(media: unknown): Survey {
  return {
    did: DID,
    occurrences: [
      {
        atUri: `at://${DID}/bio.lexicons.temp.v0-1.occurrence/o1`,
        record: { media },
      },
    ],
  } as unknown as Survey;
}

describe('attachMedia', () => {
  beforeEach(() => {
    mockSql.mockReset();
    mockSql.mockResolvedValue([ROW]);
  });

  test('hydrates the records an occurrence names', async () => {
    const [s] = await attachMedia([survey([REF])]);
    expect(s.occurrences[0].media).toHaveLength(1);
    expect(s.occurrences[0].media?.[0].atUri).toBe(MEDIA_URI);
  });

  // Any repo can index an occurrence against any survey, unvalidated, so a
  // malformed one must not take down every read of that survey.
  test('skips a media value that is not a list of refs', async () => {
    const [s] = await attachMedia([survey('junk')]);
    expect(s.occurrences[0].media).toBeUndefined();
    const [t] = await attachMedia([survey([null, REF])]);
    expect(t.occurrences[0].media).toHaveLength(1);
  });

  // The survey page keys its photos by AT-URI, and a keyed each block throws
  // on a duplicate key.
  test('lists a record the occurrence names twice once', async () => {
    const [s] = await attachMedia([survey([REF, REF])]);
    expect(s.occurrences[0].media).toHaveLength(1);
  });
});
