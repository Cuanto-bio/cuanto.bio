// Occurrences edited outside cuanto so they no longer belong to their survey
// (https://tangled.org/cuanto.bio/cuanto.bio/issues/121).
import type { Sql } from 'postgres';
import {
  expect,
  SURVEY_DID,
  SURVEY_HANDLE,
  seedOccurrence,
  seedProtocol,
  seedSurvey,
  teardownDid,
  test,
} from '../fixtures.js';

// Leaves the occurrence the way the webhook does when another client strips
// its eventID: current record stored, survey_uri kept, issue recorded with
// what it pointed at before.
async function detach(sql: Sql, occUri: string, surveyUri: string) {
  const [row] = await sql<{ record: Record<string, unknown> }[]>`
    SELECT record FROM occurrences WHERE at_uri = ${occUri}
  `;
  const { eventID: _e, surveyTargetID, ...record } = row.record;
  await sql`
    UPDATE occurrences SET record = ${sql.json(record as never)}
    WHERE at_uri = ${occUri}
  `;
  await sql`
    INSERT INTO record_issues (at_uri, kind, details)
    VALUES (
      ${occUri},
      'occurrence_detached',
      ${sql.json({ reason: 'event_id_removed', eventID: surveyUri, surveyTargetID } as never)}
    )
  `;
}

async function seedDetachedSurvey(sql: Sql, did: string) {
  const { protocolRkey, taxonTargetUri } = await seedProtocol(sql, did);
  const protocolUri = `at://${did}/bio.cuanto.surveyProtocol/${protocolRkey}`;
  const { surveyRkey, surveyAtUri } = await seedSurvey(sql, did, protocolUri);
  const { occUri } = await seedOccurrence(
    sql,
    did,
    surveyAtUri,
    protocolUri,
    taxonTargetUri,
    '4',
  );
  await detach(sql, occUri, surveyAtUri);
  return { protocolRkey, surveyRkey, occUri };
}

test('owner sees a detached occurrence and can remove it from the survey', async ({
  page,
  sql,
  protocolRkey: _signedIn,
}) => {
  const { protocolRkey, surveyRkey, occUri } = await seedDetachedSurvey(
    sql,
    SURVEY_DID,
  );

  // The survey page reads the protocol from IndexedDB, so cache it first.
  await page.goto(`/app/protocols/${SURVEY_HANDLE}/${protocolRkey}`);
  await page.waitForLoadState('networkidle');
  await page.goto(`/app/surveys/${SURVEY_HANDLE}/${surveyRkey}`);
  await page.waitForLoadState('networkidle');

  const banner = page.getByTestId('detached-occurrences');
  await expect(banner).toContainText(
    '1 occurrence no longer points to this survey',
  );
  const item = banner.getByTestId('detached-occurrence');
  await expect(item).toContainText('Coast live oak');
  await expect(item).toContainText('Changed outside cuanto');
  await expect(item).toContainText('Removed from this survey outside cuanto');
  // Not counted toward its old target.
  await expect(
    page.getByRole('heading', { name: /Targets \(0 \/ 3\)/ }),
  ).toBeVisible();

  await item.getByRole('button', { name: 'Remove from survey' }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Remove' })
    .click();

  await expect(banner).toHaveCount(0);
  const rows = await sql`SELECT 1 FROM occurrences WHERE at_uri = ${occUri}`;
  expect(rows).toHaveLength(0);
  const issues =
    await sql`SELECT 1 FROM record_issues WHERE at_uri = ${occUri}`;
  expect(issues).toHaveLength(0);
});

const VIEWER_DID = 'did:test:detached-viewer';

test('signed-out visitors see a note instead of actions', async ({
  page,
  sql,
}) => {
  const { surveyRkey } = await seedDetachedSurvey(sql, VIEWER_DID);
  try {
    await page.goto(`/surveys/user-detached-viewer/${surveyRkey}`);

    const notes = page.getByTestId('detached-occurrence-notes');
    await expect(notes).toContainText('Coast live oak');
    await expect(notes).toContainText('not counted here');
    await expect(
      page.getByRole('heading', { name: /Targets \(0 \/ 3\)/ }),
    ).toBeVisible();
    await expect(page.getByTestId('detached-occurrences')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Re-link' })).toHaveCount(0);
  } finally {
    await teardownDid(sql, VIEWER_DID);
  }
});
