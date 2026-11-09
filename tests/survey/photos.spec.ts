import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import type { Sql } from 'postgres';
import {
  expect,
  SURVEY_DID,
  SURVEY_HANDLE,
  seedOccurrence,
  seedProtocol,
  seedSurvey,
  sessionCookie,
  teardownDid,
  test,
} from '../fixtures.js';
import {
  cacheAndOpenNewSurvey,
  confirmFinishSurvey,
  readPendingSurveys,
} from './helpers.js';

// A 1x1 PNG, so createImageBitmap has a real image to measure.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
// JPEGs with EXIF, made with exiftool: one with a date, time zone offset and
// position, one with only a date, one with only a position, one stripped of it
// all.
const EXIF_JPEG = readFileSync(
  new URL('../assets/exif-full.jpg', import.meta.url),
);
const DATE_ONLY_JPEG = readFileSync(
  new URL('../assets/exif-no-offset.jpg', import.meta.url),
);
const GPS_ONLY_JPEG = readFileSync(
  new URL('../assets/exif-gps-only.jpg', import.meta.url),
);
const BARE_JPEG = readFileSync(
  new URL('../assets/exif-none.jpg', import.meta.url),
);
const BLOB_CID = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
const FAKE_CID = 'bafyreids4hmf6hmplkmcvjn57gqxq3gj2lspkutktkj4w53hnnqavtcr34';

const DID = SURVEY_DID;
const HANDLE = SURVEY_HANDLE;
const SURVEY_URL = new RegExp(`/app/surveys/${HANDLE}/\\w+`);

async function openFirstTarget(page: Page) {
  await page
    .locator('li', { has: page.getByLabel('Increase count') })
    .first()
    .locator('button')
    .first()
    .click();
}

async function addPhoto(page: Page, count?: string, alt?: string) {
  await page.getByTestId('photo-input').setInputFiles({
    name: 'bee.png',
    mimeType: 'image/png',
    buffer: PNG,
  });
  await expect(page.getByLabel('Description')).toBeVisible();
  if (count !== undefined) {
    await page.getByLabel('How many individuals does it show?').fill(count);
  }
  if (alt) await page.getByLabel('Description').fill(alt);
  await page.getByRole('button', { name: 'Add photo' }).first().click();
  await expect(page.getByLabel('Description')).toBeHidden();
}

async function occurrenceRows(sql: Sql) {
  const rows = await sql<
    { record: { organismQuantity: string; media?: { uri: string }[] } }[]
  >`SELECT record FROM occurrences WHERE did = ${DID}`;
  return rows
    .map((r) => ({
      quantity: r.record.organismQuantity,
      media: r.record.media?.length ?? 0,
    }))
    .sort((a, b) => a.media - b.media);
}

function pendingPhotoCount(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('cuanto');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const count = await new Promise<number>((resolve, reject) => {
      const request = db
        .transaction('pending-photos')
        .objectStore('pending-photos')
        .count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return count;
  });
}

async function seedMedia(sql: Sql, rkey: string) {
  const uri = `at://${DID}/bio.lexicons.temp.v0-1.media/${rkey}`;
  await sql`
    INSERT INTO media (at_uri, did, rkey, cid, record)
    VALUES (${uri}, ${DID}, ${rkey}, ${FAKE_CID}, ${sql.json({
      $type: 'bio.lexicons.temp.v0-1.media',
      image: {
        $type: 'blob',
        ref: { $link: BLOB_CID },
        mimeType: 'image/png',
        size: PNG.byteLength,
      },
      alt: 'A seeded bee',
      license: 'https://creativecommons.org/licenses/by/4.0/',
    })})
  `;
  return { uri, cid: FAKE_CID };
}

// A published survey whose first target has 9 undocumented and 1 photographed.
async function seedSplitTarget(sql: Sql) {
  const { protocolRkey, taxonTargetUri } = await seedProtocol(sql, DID);
  const protocolUri = `at://${DID}/bio.cuanto.surveyProtocol/${protocolRkey}`;
  const { surveyRkey, surveyAtUri } = await seedSurvey(sql, DID, protocolUri);
  const targetUri = taxonTargetUri;
  await seedOccurrence(sql, DID, surveyAtUri, protocolUri, targetUri, '9');
  const { occUri } = await seedOccurrence(
    sql,
    DID,
    surveyAtUri,
    protocolUri,
    targetUri,
    '1',
  );
  const ref = await seedMedia(sql, 'seededmedia');
  await sql`
    UPDATE occurrences
    SET record = record || ${sql.json({ media: [ref] })}
    WHERE at_uri = ${occUri}
  `;
  return { protocolRkey, surveyRkey };
}

test.describe('documenting individuals with photos', () => {
  test('a photo of some individuals splits the target', async ({
    page,
    sql,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await page.fill('[placeholder="e.g. Mission Dolores Park"]', 'Test Site');
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('10');
    await addPhoto(page, '1', 'A bee');

    await expect(page.getByTestId('target-total')).toContainText('9 +');
    await expect(page.getByTestId('target-total')).toContainText('= 10');
    await expect(page.getByLabel('Individuals without media')).toHaveValue('9');
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByLabel('Increase count').first()).toHaveText('10');

    await confirmFinishSurvey(page);
    await expect(page).toHaveURL(SURVEY_URL);

    expect(await occurrenceRows(sql)).toEqual([
      { quantity: '9', media: 0 },
      { quantity: '1', media: 1 },
    ]);
    const [media] = await sql<
      { record: { license: string; alt: string } }[]
    >`SELECT record FROM media WHERE did = ${DID}`;
    expect(media.record.alt).toBe('A bee');
    expect(media.record.license).toBe(
      'https://creativecommons.org/licenses/by/4.0/',
    );
    await expect(page.getByTestId('target-occurrence')).toHaveCount(2);
    await expect(page.getByAltText('A bee')).toHaveAttribute(
      'src',
      /\/api\/blobs\/image\?/,
    );
  });

  test('a photo of all of them adds it to the one occurrence', async ({
    page,
    sql,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await page.fill('[placeholder="e.g. Mission Dolores Park"]', 'Test Site');
    await page.getByLabel('Increase count').first().click();
    await openFirstTarget(page);
    await addPhoto(page);
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByLabel('Increase count').first()).toHaveText('1');
    await confirmFinishSurvey(page);
    await expect(page).toHaveURL(SURVEY_URL);

    expect(await occurrenceRows(sql)).toEqual([{ quantity: '1', media: 1 }]);
  });

  async function pickPhoto(page: Page) {
    await page.getByTestId('photo-input').setInputFiles({
      name: 'bee.png',
      mimeType: 'image/png',
      buffer: PNG,
    });
    await expect(page.getByLabel('Description')).toBeVisible();
  }

  test('a picked photo takes over the sheet until it is added', async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('5');
    await pickPhoto(page);

    await expect(page.getByLabel('Organism quantity')).toBeHidden();
    await expect(page.locator('#occurrence-remark')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Done' })).toBeHidden();
    await expect(page.getByRole('button', { name: 'Reset' })).toBeHidden();

    await page.getByLabel('How many individuals does it show?').fill('2');
    await page.getByRole('button', { name: 'Add photo' }).click();
    await expect(page.getByLabel('Description')).toBeHidden();
    await expect(page.getByTestId('documented-occurrence')).toHaveCount(1);
    await expect(page.getByLabel('Individuals without media')).toHaveValue('3');
    await expect(page.getByRole('button', { name: 'Done' })).toBeVisible();
  });

  for (const [how, close] of [
    [
      'Close',
      (page: Page) => page.getByRole('button', { name: 'Close' }).click(),
    ],
    ['Escape', (page: Page) => page.keyboard.press('Escape')],
  ] as const) {
    test(`${how} on a picked photo discards it and returns to the target`, async ({
      page,
      protocolRkey,
    }) => {
      await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
      await openFirstTarget(page);
      await page.getByLabel('Organism quantity').fill('5');
      await pickPhoto(page);
      await close(page);

      await expect(page.getByLabel('Description')).toBeHidden();
      await expect(page.getByLabel('Organism quantity')).toHaveValue('5');
      await expect(page.getByTestId('documented-occurrence')).toHaveCount(0);
      await expect.poll(() => pendingPhotoCount(page)).toBe(0);
    });
  }

  test('Discard drops a picked photo', async ({ page, protocolRkey }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('5');
    await pickPhoto(page);
    await page.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(page.getByLabel('Description')).toBeHidden();
    await page.getByRole('button', { name: 'Done' }).click();

    await expect(page.getByLabel('Increase count').first()).toHaveText('5');
    await openFirstTarget(page);
    await expect(page.getByTestId('documented-occurrence')).toHaveCount(0);
  });

  test('adding a photo never raises the count', async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('2');
    await addPhoto(page, '99');
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByLabel('Increase count').first()).toHaveText('2');
  });

  test('a photo once every individual has one adds to the count', async ({
    page,
    sql,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await page.fill('[placeholder="e.g. Mission Dolores Park"]', 'Test Site');
    await page.getByLabel('Increase count').first().click();
    await openFirstTarget(page);
    await addPhoto(page);

    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add photo' }).click();
    await (await chooser).setFiles({
      name: 'bee2.png',
      mimeType: 'image/png',
      buffer: PNG,
    });
    await expect(page.getByLabel('Description')).toBeVisible();
    await page.getByRole('button', { name: 'Add photo' }).click();
    await expect(page.getByTestId('documented-occurrence')).toHaveCount(2);
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByLabel('Increase count').first()).toHaveText('2');

    await confirmFinishSurvey(page);
    await expect(page).toHaveURL(SURVEY_URL);
    expect(await occurrenceRows(sql)).toEqual([
      { quantity: '1', media: 1 },
      { quantity: '1', media: 1 },
    ]);
  });

  test('a photo of a target with no count starts the count', async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await addPhoto(page, '2');
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByLabel('Increase count').first()).toHaveText('2');
  });

  test('a further photo of the same individuals joins their occurrence', async ({
    page,
    sql,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await page.fill('[placeholder="e.g. Mission Dolores Park"]', 'Test Site');
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('3');
    await addPhoto(page, '1');

    // The "add another" button sets where the next picked file goes, but the
    // real file dialog can't be driven here, so answer it with a chooser.
    const chooser = page.waitForEvent('filechooser');
    await page
      .getByRole('button', { name: 'Add another photo of these individuals' })
      .click();
    await (await chooser).setFiles({
      name: 'bee2.png',
      mimeType: 'image/png',
      buffer: PNG,
    });
    await expect(page.getByLabel('Description')).toBeVisible();
    await page.getByRole('button', { name: 'Add photo' }).first().click();
    await page.getByRole('button', { name: 'Done' }).click();
    await confirmFinishSurvey(page);
    await expect(page).toHaveURL(SURVEY_URL);

    expect(await occurrenceRows(sql)).toEqual([
      { quantity: '2', media: 0 },
      { quantity: '1', media: 2 },
    ]);
  });

  test('removing a documented occurrence returns its count', async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('3');
    await addPhoto(page, '2');
    await page
      .getByRole('button', {
        name: 'Remove photos and return these individuals to the count',
      })
      .click();
    await expect(page.getByLabel('Organism quantity')).toHaveValue('3');
    await expect(page.getByTestId('documented-occurrence')).toHaveCount(0);
  });

  test('rejects a file type the lexicon does not accept', async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('3');
    await page.getByTestId('photo-input').setInputFiles({
      name: 'bee.gif',
      mimeType: 'image/gif',
      buffer: PNG,
    });
    await expect(
      page.getByText('Photos must be JPEG, PNG or WebP.'),
    ).toBeVisible();
  });

  test('a photo labelled with the wrong type still uploads', async ({
    page,
    sql,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await page.fill('[placeholder="e.g. Mission Dolores Park"]', 'Test Site');
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('1');
    // A browser takes the type from the extension, so a PNG renamed .jpg
    // arrives like this, and the server refuses a body that doesn't match.
    await page.getByTestId('photo-input').setInputFiles({
      name: 'bee.jpg',
      mimeType: 'image/jpeg',
      buffer: PNG,
    });
    await page.getByRole('button', { name: 'Add photo' }).first().click();
    await page.getByRole('button', { name: 'Done' }).click();
    await confirmFinishSurvey(page);
    await expect(page).toHaveURL(SURVEY_URL);

    expect(await occurrenceRows(sql)).toEqual([{ quantity: '1', media: 1 }]);
  });

  test('a photo still being read stays off a target opened meanwhile', async ({
    page,
    protocolRkey,
  }) => {
    // Hold the photo in the middle of being read, as a large one would be.
    await page.addInitScript(() => {
      const original = window.createImageBitmap.bind(window);
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      Object.assign(window, { releaseImageBitmap: () => release() });
      window.createImageBitmap = (async (
        ...args: Parameters<typeof createImageBitmap>
      ) => {
        await gate;
        return original(...args);
      }) as typeof createImageBitmap;
    });
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByTestId('photo-input').setInputFiles({
      name: 'bee.png',
      mimeType: 'image/png',
      buffer: PNG,
    });
    await expect.poll(() => pendingPhotoCount(page)).toBe(1);
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('Organism quantity')).toBeHidden();
    await page
      .locator('li', { has: page.getByLabel('Increase count') })
      .nth(1)
      .locator('button')
      .first()
      .click();
    await expect(page.getByLabel('Organism quantity')).toBeVisible();
    await page.evaluate(() =>
      (
        window as unknown as { releaseImageBitmap: () => void }
      ).releaseImageBitmap(),
    );

    await expect.poll(() => pendingPhotoCount(page)).toBe(0);
    await expect(page.getByLabel('Description')).toBeHidden();
  });

  test('picking another photo replaces the preview', async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('3');
    const pick = () =>
      page.getByTestId('photo-input').setInputFiles({
        name: 'bee.png',
        mimeType: 'image/png',
        buffer: PNG,
      });
    const preview = page.getByAltText('Photo of documented individuals');

    await pick();
    await expect(preview).toHaveAttribute('src', /^blob:/);
    const first = (await preview.getAttribute('src')) as string;
    await pick();
    await expect(preview).toHaveAttribute('src', /^blob:/);
    await expect(preview).not.toHaveAttribute('src', first);
  });

  test('refuses a description the lexicon would not accept', async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('3');
    await page.getByTestId('photo-input').setInputFiles({
      name: 'bee.png',
      mimeType: 'image/png',
      buffer: PNG,
    });
    // 600 characters, under the input's maxlength, but 1200 UTF-8 bytes.
    await page.getByLabel('Description').fill('é'.repeat(600));
    await page.getByRole('button', { name: 'Add photo' }).first().click();

    await expect(page.getByText('That description is too long')).toBeVisible();
    await expect(page.getByTestId('documented-occurrence')).toHaveCount(0);
  });

  test('a photo survives leaving the draft and uploads when finished', async ({
    page,
    sql,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await page.fill('[placeholder="e.g. Mission Dolores Park"]', 'Test Site');
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('5');
    await addPhoto(page, '2');
    await page.getByRole('button', { name: 'Done' }).click();

    await expect
      .poll(async () => {
        const [draft] = await readPendingSurveys(page);
        return draft?.occurrences.length;
      })
      .toBe(2);
    const [draft] = await readPendingSurveys(page);
    // Only metadata on the row: it is rewritten every autosave and serialized
    // into the localStorage write-ahead log.
    expect(JSON.stringify(draft).length).toBeLessThan(5000);

    await page.goto(`/app/surveys/new/${protocolRkey}?resumeId=${draft.id}`);
    await page.waitForSelector('text=Finish Survey', { state: 'visible' });
    await expect(page.getByLabel('Increase count').first()).toHaveText('5');
    await openFirstTarget(page);
    await expect(page.getByTestId('documented-occurrence')).toHaveCount(1);
    await expect(page.getByLabel('Individuals without media')).toHaveValue('3');
    await expect(
      page.getByAltText('Photo of documented individuals'),
    ).toHaveAttribute('src', /^blob:/);
    await page.getByRole('button', { name: 'Done' }).click();

    await confirmFinishSurvey(page);
    await expect(page).toHaveURL(SURVEY_URL);
    expect(await occurrenceRows(sql)).toEqual([
      { quantity: '3', media: 0 },
      { quantity: '2', media: 1 },
    ]);
  });

  test('the app clears photos an abandoned edit left behind', async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('cuanto');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const tx = db.transaction('pending-photos', 'readwrite');
      tx.objectStore('pending-photos').put({
        localId: 'abandoned',
        surveyRkey: 'edit:abandoned',
        bytes: new ArrayBuffer(1),
        mimeType: 'image/png',
        createdAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
      });
      await new Promise((resolve) => {
        tx.oncomplete = resolve;
      });
      db.close();
    });
    expect(await pendingPhotoCount(page)).toBe(1);

    await page.goto('/app');
    await expect.poll(() => pendingPhotoCount(page)).toBe(0);
  });
});

test.describe('photo date and location (#112)', () => {
  // The surveyor's device, which is where nearly every photo is taken.
  test.use({ timezoneId: 'America/Los_Angeles' });

  const USE_DATE = "Use this photo's date";
  const USE_TIME = "Use this photo's time";
  const USE_LOCATION = "Use this photo's location";

  async function pickPhoto(page: Page, buffer: Buffer) {
    await page.getByTestId('photo-input').setInputFiles({
      name: 'bee.jpg',
      mimeType: 'image/jpeg',
      buffer,
    });
    await expect(page.getByLabel('Description')).toBeVisible();
  }

  async function documentedRecord(sql: Sql) {
    const rows = await sql<{ record: Record<string, unknown> }[]>`
      SELECT record FROM occurrences
      WHERE did = ${DID} AND record ? 'media'`;
    return rows[0]?.record;
  }

  async function draftPhotoMetadata(page: Page) {
    const [draft] = await readPendingSurveys(page);
    return draft?.occurrences.find((o) => o.localId)?.photoMetadata;
  }

  async function openTargetWithPhoto(
    page: Page,
    protocolRkey: string,
    buffer: Buffer,
  ) {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await page.fill('[placeholder="e.g. Mission Dolores Park"]', 'Test Site');
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('4');
    await pickPhoto(page, buffer);
  }

  async function addIt(page: Page) {
    await page.getByRole('button', { name: 'Add photo' }).first().click();
    await page.getByRole('button', { name: 'Done' }).click();
  }

  test("uses a photo's date, time and location for the occurrence it documents", async ({
    page,
    sql,
    protocolRkey,
  }) => {
    await openTargetWithPhoto(page, protocolRkey, EXIF_JPEG);

    await expect(page.getByLabel(USE_DATE)).toBeChecked();
    await expect(page.getByLabel(USE_TIME)).toBeChecked();
    await expect(page.getByLabel(USE_LOCATION)).toBeChecked();
    await expect(page.getByText('2026-06-14', { exact: true })).toBeVisible();
    await expect(page.getByText('09:41:07', { exact: true })).toBeVisible();
    // The offset the camera recorded, rather than this device's.
    await expect(page.getByLabel('Time zone')).toHaveValue('-07:00');
    await expect(page.getByText('37.87150, -122.27300 (±5 m)')).toBeVisible();
    await addIt(page);

    // Kept with the draft, so resuming it later still sends them.
    await expect
      .poll(() => draftPhotoMetadata(page))
      .toEqual({
        eventDate: '2026-06-14T09:41:07-07:00',
        decimalLatitude: '37.8715000',
        decimalLongitude: '-122.2730000',
        coordinateUncertaintyInMeters: 5,
      });

    await confirmFinishSurvey(page);
    await expect(page).toHaveURL(SURVEY_URL);
    expect(await documentedRecord(sql)).toMatchObject({
      eventDate: '2026-06-14T09:41:07-07:00',
      decimalLatitude: '37.8715000',
      decimalLongitude: '-122.2730000',
      coordinateUncertaintyInMeters: 5,
    });
  });

  test("puts a photo without an offset in this device's time zone", async ({
    page,
    sql,
    protocolRkey,
  }) => {
    await openTargetWithPhoto(page, protocolRkey, DATE_ONLY_JPEG);
    await expect(page.getByLabel(USE_TIME)).toBeChecked();
    await expect(page.getByLabel('Time zone')).toHaveValue(
      'America/Los_Angeles',
    );
    await addIt(page);
    await confirmFinishSurvey(page);
    await expect(page).toHaveURL(SURVEY_URL);
    expect((await documentedRecord(sql)).eventDate).toBe(
      '2026-06-14T09:41:07-07:00',
    );
  });

  test('uses the time zone chosen', async ({ page, protocolRkey }) => {
    await openTargetWithPhoto(page, protocolRkey, DATE_ONLY_JPEG);
    await page.getByLabel('Time zone').selectOption('Asia/Tokyo');
    await addIt(page);
    await expect
      .poll(async () => (await draftPhotoMetadata(page))?.eventDate)
      .toBe('2026-06-14T09:41:07+09:00');
  });

  test('unchecking the time keeps the date and location', async ({
    page,
    protocolRkey,
  }) => {
    await openTargetWithPhoto(page, protocolRkey, EXIF_JPEG);
    await page.getByLabel(USE_TIME).click();
    await expect(page.getByLabel('Time zone')).toHaveCount(0);
    await addIt(page);
    await expect
      .poll(() => draftPhotoMetadata(page))
      .toEqual({
        eventDate: '2026-06-14',
        decimalLatitude: '37.8715000',
        decimalLongitude: '-122.2730000',
        coordinateUncertaintyInMeters: 5,
      });
  });

  test('unchecking the date takes the time with it', async ({
    page,
    protocolRkey,
  }) => {
    await openTargetWithPhoto(page, protocolRkey, EXIF_JPEG);
    await page.getByLabel(USE_DATE).click();
    await expect(page.getByLabel(USE_TIME)).toBeDisabled();
    await expect(page.getByLabel('Time zone')).toHaveCount(0);
    await addIt(page);
    await expect
      .poll(() => draftPhotoMetadata(page))
      .toEqual({
        decimalLatitude: '37.8715000',
        decimalLongitude: '-122.2730000',
        coordinateUncertaintyInMeters: 5,
      });
  });

  test('unchecking the location keeps the date and time', async ({
    page,
    protocolRkey,
  }) => {
    await openTargetWithPhoto(page, protocolRkey, EXIF_JPEG);
    await page.getByLabel(USE_LOCATION).click();
    await addIt(page);
    await expect
      .poll(() => draftPhotoMetadata(page))
      .toEqual({ eventDate: '2026-06-14T09:41:07-07:00' });
  });

  test("unchecking them all keeps the survey's date and location", async ({
    page,
    sql,
    protocolRkey,
  }) => {
    await openTargetWithPhoto(page, protocolRkey, EXIF_JPEG);
    await page.getByLabel(USE_DATE).click();
    await page.getByLabel(USE_LOCATION).click();
    await addIt(page);

    await confirmFinishSurvey(page);
    await expect(page).toHaveURL(SURVEY_URL);
    const record = await documentedRecord(sql);
    expect(record.eventDate).not.toBe('2026-06-14T09:41:07-07:00');
    expect(record.decimalLatitude).not.toBe('37.8715000');
  });

  // The server refuses a date still to come, and a queued survey it refuses
  // never uploads.
  test('refuses a time zone that puts the photo in the future', async ({
    page,
    protocolRkey,
  }) => {
    await page.clock.setFixedTime(new Date('2026-06-14T10:00:00-07:00'));
    await openTargetWithPhoto(page, protocolRkey, DATE_ONLY_JPEG);
    await page.getByLabel('Time zone').selectOption('Pacific/Honolulu');
    await expect(
      page.getByText('In that time zone, this photo was taken in the future.'),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Add photo' }).first(),
    ).toBeDisabled();
    await page.getByLabel(USE_TIME).click();
    await expect(
      page.getByRole('button', { name: 'Add photo' }).first(),
    ).toBeEnabled();
  });

  test("maps the photo's position so it can be checked", async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('4');
    await pickPhoto(page, EXIF_JPEG);
    await expect(page.getByTestId('photo-location-map')).toBeVisible();
  });

  test('a photo with only a date shows no map', async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('4');
    await pickPhoto(page, DATE_ONLY_JPEG);
    // Offers only what the photo has.
    await expect(page.getByLabel(USE_DATE)).toBeChecked();
    await expect(page.getByLabel(USE_LOCATION)).toHaveCount(0);
    await expect(page.getByTestId('photo-location-map')).toHaveCount(0);
  });

  test('a photo with only a position offers just its location', async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('4');
    await pickPhoto(page, GPS_ONLY_JPEG);
    await expect(page.getByLabel(USE_LOCATION)).toBeChecked();
    await expect(page.getByLabel(USE_DATE)).toHaveCount(0);
    await expect(page.getByLabel(USE_TIME)).toHaveCount(0);
    await expect(page.getByTestId('photo-location-map')).toBeVisible();
  });

  test('a photo without EXIF offers nothing to use', async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('4');
    await pickPhoto(page, BARE_JPEG);
    await expect(page.getByLabel(USE_DATE)).toHaveCount(0);
    await expect(page.getByLabel(USE_LOCATION)).toHaveCount(0);
  });

  test('a further photo of the same individuals offers nothing to use', async ({
    page,
    protocolRkey,
  }) => {
    await cacheAndOpenNewSurvey(page, HANDLE, protocolRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('4');
    await addPhoto(page, '1');
    const chooser = page.waitForEvent('filechooser');
    await page
      .getByRole('button', { name: 'Add another photo of these individuals' })
      .click();
    await (await chooser).setFiles({
      name: 'bee2.jpg',
      mimeType: 'image/jpeg',
      buffer: EXIF_JPEG,
    });
    await expect(page.getByLabel('Description')).toBeVisible();
    await expect(page.getByLabel(USE_DATE)).toHaveCount(0);
    await expect(page.getByLabel(USE_LOCATION)).toHaveCount(0);
  });
});

test.describe('published surveys with split targets', () => {
  test.beforeEach(async ({ context }) => {
    await context.addCookies([await sessionCookie(DID)]);
  });
  test.afterEach(async ({ sql }) => {
    await teardownDid(sql, DID);
  });

  async function openEdit(page: Page, protocolRkey: string, rkey: string) {
    await page.goto(`/app/protocols/${HANDLE}/${protocolRkey}`);
    await page.waitForLoadState('networkidle');
    await page.goto(`/app/surveys/${HANDLE}/${rkey}/edit`);
    await page.waitForSelector('text=Save Survey', { state: 'visible' });
  }

  async function save(page: Page) {
    // seedSurvey records neither, and the form requires both.
    await page.locator('#pastDate').fill('2026-05-01T10:00');
    await page.locator('#pastDuration').fill('30');
    await page.getByRole('button', { name: 'Save Survey' }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page).toHaveURL(/updated=1/);
  }

  test('editing opens on the remainder and keeps the photo', async ({
    page,
    sql,
  }) => {
    const { protocolRkey, surveyRkey } = await seedSplitTarget(sql);
    await openEdit(page, protocolRkey, surveyRkey);
    await expect(page.getByLabel('Increase count').first()).toHaveText('10');
    await openFirstTarget(page);
    await expect(page.getByLabel('Individuals without media')).toHaveValue('9');
    await page.getByLabel('Individuals without media').fill('12');
    await page.getByRole('button', { name: 'Done' }).click();
    await save(page);

    expect(await occurrenceRows(sql)).toEqual([
      { quantity: '12', media: 0 },
      { quantity: '1', media: 1 },
    ]);
  });

  // The server writes the save, but the client sees it fail, as when a later
  // write in the same request errors or the response is lost.
  async function failNextSave(page: Page, surveyRkey: string) {
    let failed = false;
    await page.route(
      `**/api/surveys/${HANDLE}/${surveyRkey}`,
      async (route) => {
        if (failed || route.request().method() !== 'PUT') {
          return route.continue();
        }
        failed = true;
        await route.fetch();
        await route.fulfill({ status: 500, json: { message: 'Simulated' } });
      },
    );
    await page.locator('#pastDate').fill('2026-05-01T10:00');
    await page.locator('#pastDuration').fill('30');
    await page.getByRole('button', { name: 'Save Survey' }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Simulated')).toBeVisible();
  }

  async function seedEmptySurvey(sql: Sql) {
    const { protocolRkey } = await seedProtocol(sql, DID);
    const protocolUri = `at://${DID}/bio.cuanto.surveyProtocol/${protocolRkey}`;
    const { surveyRkey } = await seedSurvey(sql, DID, protocolUri);
    return { protocolRkey, surveyRkey };
  }

  test('retrying a failed save does not duplicate a new count', async ({
    page,
    sql,
  }) => {
    const { protocolRkey, surveyRkey } = await seedEmptySurvey(sql);
    await openEdit(page, protocolRkey, surveyRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('3');
    await page.getByRole('button', { name: 'Done' }).click();
    await failNextSave(page, surveyRkey);
    await save(page);

    expect(await occurrenceRows(sql)).toEqual([{ quantity: '3', media: 0 }]);
  });

  test('removing a photo after a failed save leaves nothing behind', async ({
    page,
    sql,
  }) => {
    const { protocolRkey, surveyRkey } = await seedEmptySurvey(sql);
    await openEdit(page, protocolRkey, surveyRkey);
    await openFirstTarget(page);
    await page.getByLabel('Organism quantity').fill('3');
    await addPhoto(page, '1');
    await page.getByRole('button', { name: 'Done' }).click();
    await failNextSave(page, surveyRkey);

    await openFirstTarget(page);
    await page
      .getByRole('button', {
        name: 'Remove photos and return these individuals to the count',
      })
      .click();
    await page.getByRole('button', { name: 'Done' }).click();
    await save(page);

    expect(await occurrenceRows(sql)).toEqual([{ quantity: '3', media: 0 }]);
  });

  test('a photo can be added to a published survey', async ({ page, sql }) => {
    const { protocolRkey, surveyRkey } = await seedSplitTarget(sql);
    await openEdit(page, protocolRkey, surveyRkey);
    await openFirstTarget(page);
    await addPhoto(page, '9');
    await page.getByRole('button', { name: 'Done' }).click();
    await save(page);

    // Nine was the whole remainder, so its occurrence took the photo.
    expect(await occurrenceRows(sql)).toEqual([
      { quantity: '1', media: 1 },
      { quantity: '9', media: 1 },
    ]);
  });

  test('a photo not indexed yet is kept when another is added', async ({
    page,
    sql,
  }) => {
    const { protocolRkey, surveyRkey } = await seedSplitTarget(sql);
    await sql`DELETE FROM media WHERE did = ${DID}`;
    await openEdit(page, protocolRkey, surveyRkey);
    await openFirstTarget(page);
    await expect(page.getByLabel('Individuals without media')).toHaveValue('9');

    const chooser = page.waitForEvent('filechooser');
    await page
      .getByRole('button', { name: 'Add another photo of these individuals' })
      .click();
    await (await chooser).setFiles({
      name: 'bee2.png',
      mimeType: 'image/png',
      buffer: PNG,
    });
    await page.getByRole('button', { name: 'Add photo' }).first().click();
    await page.getByRole('button', { name: 'Done' }).click();
    await save(page);

    expect(await occurrenceRows(sql)).toEqual([
      { quantity: '9', media: 0 },
      { quantity: '1', media: 2 },
    ]);
  });

  test('a fractional count shows as recorded and survives an edit', async ({
    page,
    sql,
  }) => {
    const { protocolRkey, taxonTargetUri } = await seedProtocol(sql, DID);
    const protocolUri = `at://${DID}/bio.cuanto.surveyProtocol/${protocolRkey}`;
    const { surveyRkey, surveyAtUri } = await seedSurvey(sql, DID, protocolUri);
    await seedOccurrence(
      sql,
      DID,
      surveyAtUri,
      protocolUri,
      taxonTargetUri,
      '0.5',
    );

    await page.goto(`/surveys/${HANDLE}/${surveyRkey}`);
    await expect(page.getByText('0.5', { exact: true })).toBeVisible();

    await openEdit(page, protocolRkey, surveyRkey);
    await save(page);
    expect(await occurrenceRows(sql)).toEqual([{ quantity: '0.5', media: 0 }]);
  });

  test('a count saves back as recorded, not reformatted', async ({
    page,
    sql,
  }) => {
    const { protocolRkey, taxonTargetUri } = await seedProtocol(sql, DID);
    const protocolUri = `at://${DID}/bio.cuanto.surveyProtocol/${protocolRkey}`;
    const { surveyRkey, surveyAtUri } = await seedSurvey(sql, DID, protocolUri);
    await seedOccurrence(
      sql,
      DID,
      surveyAtUri,
      protocolUri,
      taxonTargetUri,
      '2.50',
    );

    await openEdit(page, protocolRkey, surveyRkey);
    await save(page);
    expect(await occurrenceRows(sql)).toEqual([{ quantity: '2.50', media: 0 }]);
  });

  test('leaving an edit clears the photos it had not saved', async ({
    page,
    sql,
  }) => {
    const { protocolRkey, surveyRkey } = await seedSplitTarget(sql);
    await openEdit(page, protocolRkey, surveyRkey);
    await openFirstTarget(page);
    await addPhoto(page, '1');
    await page.getByRole('button', { name: 'Done' }).click();
    await expect.poll(() => pendingPhotoCount(page)).toBe(1);

    await page.locator('a[href="/app/surveys"]').first().click();
    await expect(page).toHaveURL(/\/app\/surveys$/);
    await expect.poll(() => pendingPhotoCount(page)).toBe(0);
  });

  test('leaving during a save keeps the photos it has yet to send', async ({
    page,
    sql,
  }) => {
    const { protocolRkey, surveyRkey } = await seedSplitTarget(sql);
    await openEdit(page, protocolRkey, surveyRkey);
    await openFirstTarget(page);
    await addPhoto(page, '1');
    await addPhoto(page, '1');
    await page.getByRole('button', { name: 'Done' }).click();

    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/blobs/image', async (route) => {
      await held;
      await route.continue();
    });

    await page.locator('#pastDate').fill('2026-05-01T10:00');
    await page.locator('#pastDuration').fill('30');
    await page.getByRole('button', { name: 'Save Survey' }).click();
    const uploading = page.waitForRequest('**/api/blobs/image');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await uploading;

    await page.locator('a[href="/app/surveys"]').first().click();
    await expect(page).toHaveURL(/\/app\/surveys$/);
    expect(await pendingPhotoCount(page)).toBe(2);

    release();
    await expect(page).toHaveURL(/updated=1/);
    expect(await occurrenceRows(sql)).toEqual([
      { quantity: '7', media: 0 },
      { quantity: '1', media: 1 },
      { quantity: '1', media: 1 },
      { quantity: '1', media: 1 },
    ]);
  });

  test('cancelling an edit leaves a queued draft’s photos alone', async ({
    page,
    sql,
  }) => {
    const { protocolRkey, surveyRkey } = await seedSplitTarget(sql);
    await openEdit(page, protocolRkey, surveyRkey);
    // A survey whose upload failed partway is published and still queued, under
    // the same record key.
    await page.evaluate(async (rkey) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('cuanto');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('pending-photos', 'readwrite');
        tx.objectStore('pending-photos').put({
          localId: 'queued',
          surveyRkey: rkey,
          bytes: new ArrayBuffer(1),
          mimeType: 'image/png',
        });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, surveyRkey);

    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Discard changes' }).click();
    await expect(page).not.toHaveURL(/\/edit/);
    expect(await pendingPhotoCount(page)).toBe(1);
  });

  test('percent-cover targets offer no photos', async ({ page, sql }) => {
    const { protocolRkey, surveyRkey } = await seedSplitTarget(sql);
    await sql`
      UPDATE occurrences
      SET record = record || ${sql.json({ organismQuantityType: 'percent-cover' })}
      WHERE did = ${DID}
    `;
    await openEdit(page, protocolRkey, surveyRkey);
    await openFirstTarget(page);
    await expect(page.getByTestId('target-photos')).toHaveCount(0);
  });

  test('the image proxy serves only blobs indexed media names', async ({
    request,
    sql,
  }) => {
    await seedSplitTarget(sql);
    const image = (did: string, cid: string) =>
      request.get(`/api/blobs/image?did=${did}&cid=${cid}`);
    // The mock PDS returns no image bytes, so an indexed blob gets as far as
    // the type check; anything else stops at the index.
    expect((await image(DID, BLOB_CID)).status()).toBe(415);
    expect((await image(DID, FAKE_CID)).status()).toBe(404);
    expect((await image('did:test:stranger', BLOB_CID)).status()).toBe(404);
  });

  test('a signed-out visitor sees the split target', async ({
    page,
    sql,
    context,
  }) => {
    const { surveyRkey } = await seedSplitTarget(sql);
    await context.clearCookies();
    await page.goto(`/surveys/${HANDLE}/${surveyRkey}`);
    await expect(page.getByTestId('target-occurrence')).toHaveCount(2);
    await expect(page.getByAltText('A seeded bee')).toBeVisible();
    await expect(page.getByText('No media')).toBeVisible();
    await expect(page.getByText('Photo ©')).toBeVisible();
  });

  test("a split target's total lines up with its occurrences' counts", async ({
    page,
    sql,
    context,
  }) => {
    const { surveyRkey } = await seedSplitTarget(sql);
    await context.clearCookies();
    await page.goto(`/surveys/${HANDLE}/${surveyRkey}`);
    const total = await page.getByTestId('target-count').boundingBox();
    const counts = page.getByTestId('occurrence-count');
    await expect(counts).toHaveCount(2);
    for (const count of await counts.all()) {
      const box = await count.boundingBox();
      expect(box!.x + box!.width).toBeCloseTo(total!.x + total!.width, 0);
    }
  });
});
