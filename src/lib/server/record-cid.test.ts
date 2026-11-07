import { describe, expect, test } from 'vitest';
import { recordCid } from './record-cid';

// Records and CIDs as a PDS stored them, read back with listRecords.
const MEDIA_COLLECTION = 'bio.lexicons.temp.v0-1.media';
const MEDIA = {
  $type: MEDIA_COLLECTION,
  image: {
    ref: {
      $link: 'bafkreicnhxwso4zwgun75yijrqgyuj3d6df4aytgz5idr6jnwuvocir7rq',
    },
    size: 2728615,
    $type: 'blob',
    mimeType: 'image/jpeg',
  },
  license: 'https://creativecommons.org/licenses/by/4.0/',
  aspectRatio: { width: 4080, height: 3072 },
};
const MEDIA_CID = 'bafyreihni6ija6uijlg33rv2crzqosymqze66pwhb5vualmrbho63menva';

const REMARK_COLLECTION = 'bio.lexicons.temp.v0-1.remark';
const REMARK = {
  body: 'Virginiensis / annabella',
  $type: REMARK_COLLECTION,
  dwcTerm: 'occurrenceRemarks',
  license: 'https://creativecommons.org/publicdomain/zero/1.0/',
  subject:
    'at://did:plc:jt6xegjm6ba2lt34aztyi2mn/bio.lexicons.temp.v0-1.occurrence/7on73gnwgr3zg',
};
const REMARK_CID =
  'bafyreid4cua3fmozh5f3lblu6iosqagzz6lptwkrz4pvj2tbls4uhte3zu';

describe('recordCid', () => {
  test('matches the CID a PDS gave a record', async () => {
    expect(await recordCid(REMARK_COLLECTION, REMARK)).toBe(REMARK_CID);
  });

  test('matches for a record holding a blob ref in its JSON form', async () => {
    expect(await recordCid(MEDIA_COLLECTION, MEDIA)).toBe(MEDIA_CID);
  });

  test('adds $type from the collection when the record has none, as the PDS does', async () => {
    const { $type: _, ...untyped } = REMARK;
    expect(await recordCid(REMARK_COLLECTION, untyped)).toBe(REMARK_CID);
  });

  test('ignores undefined fields, which never reach the PDS as JSON', async () => {
    expect(
      await recordCid(REMARK_COLLECTION, { ...REMARK, extra: undefined }),
    ).toBe(REMARK_CID);
  });
});
