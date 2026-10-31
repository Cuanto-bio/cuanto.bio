import { test as base, expect, type Page } from '@playwright/test';
import postgres, { type Sql } from 'postgres';
import { CUANTO_IDB_VERSION } from '../src/lib/offline/constants';
import {
  seedProtocol,
  seedSurvey,
  sessionCookie,
  teardownDid,
} from './fixtures.js';

const TEST_DB_URL = 'postgresql://cuanto:cuanto@localhost:5432/cuanto_test';

const DID = 'did:test:idb-pwa';
const HANDLE = 'user-idb-pwa';

async function seedFollow(
  sql: Sql,
  did: string,
  protocolUri: string,
): Promise<void> {
  const rkey = `follow${Date.now()}`;
  await sql`
    INSERT INTO protocol_follows (at_uri, did, rkey, protocol_uri, created_at)
    VALUES (
      ${`at://${did}/bio.cuanto.surveyProtocol.follow/${rkey}`},
      ${did},
      ${rkey},
      ${protocolUri},
      now()
    )
  `;
}

// Wait for the SW to install and control the page, then reach network idle.
async function waitForSW(page: Page): Promise<void> {
  await page.waitForFunction(
    () => navigator.serviceWorker.controller !== null,
    {
      timeout: 15000,
    },
  );
  await page.waitForLoadState('networkidle', { timeout: 10000 });
}

// Seed a pending survey directly into IDB.
async function seedPendingSurvey(
  page: Page,
  protocolUri: string,
  protocolRkey: string,
): Promise<void> {
  await page.evaluate(
    ({ protocolUri, protocolRkey, CUANTO_IDB_VERSION }) => {
      return new Promise<void>((resolve, reject) => {
        const req = indexedDB.open('cuanto', CUANTO_IDB_VERSION);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('pending-surveys', 'readwrite');
          tx.objectStore('pending-surveys').add({
            protocolUri,
            protocolRkey,
            locationName: 'Pending Test Park',
            latitude: null,
            longitude: null,
            eventDate: new Date().toISOString().slice(0, 10),
            eventDurationValue: 0,
            occurrences: [],
            createdAt: Date.now(),
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
    },
    { protocolUri, protocolRkey, CUANTO_IDB_VERSION },
  );
}

type Fixtures = { sql: Sql };

const test = base.extend<Fixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright requires destructuring here
  sql: async ({}, use) => {
    const connection = postgres(TEST_DB_URL, { max: 1 });
    await use(connection);
    await connection.end();
  },
});

test('following page shows cached protocol offline', async ({
  page,
  context,
  sql,
}) => {
  await context.addCookies([await sessionCookie(DID)]);
  const { protocolRkey } = await seedProtocol(sql, DID);
  const protocolUri = `at://${DID}/bio.cuanto.surveyProtocol/${protocolRkey}`;
  await seedFollow(sql, DID, protocolUri);

  try {
    // Visit online — fetches from /api/protocols/following and writes to IDB.
    await page.goto('/app/protocols/following');
    await waitForSW(page);
    await expect(page.getByText('Test Protocol')).toBeVisible();

    await context.setOffline(true);
    await page.goto('/app/protocols/following');
    await page.waitForLoadState('networkidle', { timeout: 10000 });

    await expect(page.getByText('Test Protocol')).toBeVisible();
  } finally {
    await teardownDid(sql, DID);
  }
});

test('surveys page shows cached surveys offline', async ({
  page,
  context,
  sql,
}) => {
  await context.addCookies([await sessionCookie(DID)]);
  const { protocolRkey } = await seedProtocol(sql, DID);
  const protocolUri = `at://${DID}/bio.cuanto.surveyProtocol/${protocolRkey}`;
  await seedSurvey(sql, DID, protocolUri, 'Offline Test Park');

  try {
    // Visit online — fetches from /api/surveys and writes to IDB.
    await page.goto('/app/surveys');
    await waitForSW(page);
    await expect(page.getByText('Offline Test Park')).toBeVisible();

    await context.setOffline(true);
    await page.goto('/app/surveys');
    await page.waitForLoadState('networkidle', { timeout: 10000 });

    await expect(page.getByText('Offline Test Park')).toBeVisible();
  } finally {
    await teardownDid(sql, DID);
  }
});

test('protocol detail loads from IDB cache offline', async ({
  page,
  context,
  sql,
}) => {
  await context.addCookies([await sessionCookie(DID)]);
  const { protocolRkey } = await seedProtocol(sql, DID);

  try {
    // Visit the protocol detail page online — fetches from API and writes to IDB.
    await page.goto(`/app/protocols/${HANDLE}/${protocolRkey}`);
    await waitForSW(page);
    await expect(page.getByText('Test Protocol')).toBeVisible();

    await context.setOffline(true);
    await page.goto(`/app/protocols/${HANDLE}/${protocolRkey}`);
    await page.waitForLoadState('networkidle', { timeout: 10000 });

    await expect(page.getByText('Test Protocol')).toBeVisible();
    // Follow button disabled offline
    await expect(page.getByText('(follow requires connection)')).toBeVisible();
  } finally {
    await teardownDid(sql, DID);
  }
});

test('New Protocol link navigates to working protocol creation page', async ({
  page,
  context,
  sql,
}) => {
  await context.addCookies([await sessionCookie(DID)]);
  await seedProtocol(sql, DID);

  try {
    await page.goto(`/app/protocols`);
    await waitForSW(page);
    await page.getByRole('link', { name: 'New Protocol' }).click();
    await expect(page).not.toHaveURL(/.*\/404/);
    await expect(page.getByText('New Protocol')).toBeVisible();
  } finally {
    await teardownDid(sql, DID);
  }
});

test('pending surveys page shows a pending survey from IDB', async ({
  page,
  context,
  sql,
}) => {
  await context.addCookies([await sessionCookie(DID)]);
  const { protocolRkey } = await seedProtocol(sql, DID);
  const protocolUri = `at://${DID}/bio.cuanto.surveyProtocol/${protocolRkey}`;

  try {
    // Visit online to install the SW.
    await page.goto('/app/protocols');
    await waitForSW(page);

    await seedPendingSurvey(page, protocolUri, protocolRkey);

    await context.setOffline(true);
    await page.goto('/app/surveys');
    await page.waitForLoadState('networkidle', { timeout: 10000 });

    await expect(page.getByText('Pending Test Park')).toBeVisible();
  } finally {
    await teardownDid(sql, DID);
  }
});

// Sessions moved from a `did` cookie to an opaque token, so a browser still
// holding the old cookie is signed out on its next request. Whatever it had
// queued must still be there after it signs back in.
test('pending surveys survive being signed out by the server', async ({
  page,
  context,
  sql,
}) => {
  await context.addCookies([await sessionCookie(DID)]);
  const { protocolRkey } = await seedProtocol(sql, DID);
  const protocolUri = `at://${DID}/bio.cuanto.surveyProtocol/${protocolRkey}`;

  try {
    await page.goto('/app/protocols');
    await waitForSW(page);
    await seedPendingSurvey(page, protocolUri, protocolRkey);

    await context.clearCookies();
    await context.addCookies([
      {
        name: 'did',
        value: DID,
        domain: '127.0.0.1',
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
    await page.goto('/app/surveys');
    await expect(page).toHaveURL(/\/auth\/signin/);

    await context.clearCookies();
    await context.addCookies([await sessionCookie(DID)]);
    await page.goto('/app/surveys');
    await expect(page.getByText('Pending Test Park')).toBeVisible();
  } finally {
    await teardownDid(sql, DID);
  }
});

test('sidebar shows handle offline from IDB', async ({
  page,
  context,
  sql,
}) => {
  await context.addCookies([await sessionCookie(DID)]);
  const { protocolRkey } = await seedProtocol(sql, DID);

  try {
    // Visit /app/* online — app layout fetches /api/me and saves user to IDB.
    await page.goto(`/app/protocols/${HANDLE}/${protocolRkey}`);
    await waitForSW(page);

    await context.setOffline(true);
    await page.goto('/app/surveys');
    await page.waitForLoadState('networkidle', { timeout: 10000 });

    // Root +layout.ts reads IDB when offline; sidebar renders @handle.
    await expect(page.getByText(`@${HANDLE}`)).toBeVisible();
  } finally {
    await teardownDid(sql, DID);
  }
});

test('surveys page renders cached surveys in createdAt DESC order when offline', async ({
  page,
  context,
  sql,
}) => {
  await context.addCookies([await sessionCookie(DID)]);
  const { protocolRkey } = await seedProtocol(sql, DID);
  const protocolUri = `at://${DID}/bio.cuanto.surveyProtocol/${protocolRkey}`;

  // Seed older first to confirm IDB cache order doesn't determine display order.
  await seedSurvey(
    sql,
    DID,
    protocolUri,
    'Older Site',
    '2026-01-01T00:00:00.000Z',
  );
  await seedSurvey(
    sql,
    DID,
    protocolUri,
    'Newer Site',
    '2026-06-01T00:00:00.000Z',
  );

  try {
    // Visit online to prime IDB cache.
    await page.goto('/app/surveys');
    await waitForSW(page);
    await expect(page.getByText('Newer Site')).toBeVisible();

    await context.setOffline(true);
    await page.goto('/app/surveys');
    await page.waitForLoadState('networkidle', { timeout: 10000 });

    const items = page.locator('ul').last().locator('li');
    await expect(items.nth(0)).toContainText('Newer Site');
    await expect(items.nth(1)).toContainText('Older Site');
  } finally {
    await teardownDid(sql, DID);
  }
});

test('deleting a survey removes it from IDB so it is gone when offline', async ({
  page,
  context,
  sql,
}) => {
  await context.addCookies([await sessionCookie(DID)]);
  const { protocolRkey } = await seedProtocol(sql, DID);
  const protocolUri = `at://${DID}/bio.cuanto.surveyProtocol/${protocolRkey}`;
  const { surveyRkey } = await seedSurvey(
    sql,
    DID,
    protocolUri,
    'Deletable Park',
  );

  try {
    // Visit /app/surveys online to install SW and cache the survey in IDB.
    await page.goto('/app/surveys');
    await waitForSW(page);
    await expect(page.getByText('Deletable Park')).toBeVisible();

    // Inject a minimal protocol into followed-protocols so the edit page can load.
    await page.evaluate(
      ({ protocolUri, protocolRkey, HANDLE, CUANTO_IDB_VERSION }) => {
        return new Promise<void>((resolve, reject) => {
          const req = indexedDB.open('cuanto', CUANTO_IDB_VERSION);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction('followed-protocols', 'readwrite');
            tx.objectStore('followed-protocols').put({
              atUri: protocolUri,
              rkey: protocolRkey,
              handle: HANDLE,
              record: {
                $type: 'bio.cuanto.surveyProtocol',
                title: 'Test Protocol',
                description: '',
                createdAt: new Date().toISOString(),
                requiredFields: [],
              },
              targets: [],
              cachedAt: Date.now(),
            });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          };
          req.onerror = () => reject(req.error);
        });
      },
      { protocolUri, protocolRkey, HANDLE, CUANTO_IDB_VERSION },
    );

    // Navigate to the edit page and delete the survey.
    await page.goto(`/app/surveys/${HANDLE}/${surveyRkey}/edit`);
    await page.waitForLoadState('networkidle');
    await page.getByRole('button', { name: 'Delete survey' }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();

    // Wait for redirect to the surveys list after deletion.
    await page.waitForURL('**/app/surveys');

    // The survey must be gone from IDB.
    const inIdb = await page.evaluate(
      ({ surveyRkey, CUANTO_IDB_VERSION }) => {
        return new Promise<boolean>((resolve, reject) => {
          const req = indexedDB.open('cuanto', CUANTO_IDB_VERSION);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction('cached-surveys', 'readonly');
            const index = tx.objectStore('cached-surveys').index('by-rkey');
            const get = index.get(surveyRkey);
            get.onsuccess = () => resolve(get.result !== undefined);
            get.onerror = () => reject(get.error);
          };
          req.onerror = () => reject(req.error);
        });
      },
      { surveyRkey, CUANTO_IDB_VERSION },
    );

    expect(inIdb).toBe(false);
  } finally {
    await teardownDid(sql, DID);
  }
});
