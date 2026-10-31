import {
  expect,
  seedProtocol,
  sessionCookie,
  teardownDid,
  test,
} from './fixtures.js';

const DID = 'did:test:migrate-banner-spec';
const HANDLE = 'user-migrate-banner-spec';

test('shows the migration banner when the user is flagged', async ({
  page,
  sql,
  context,
}) => {
  await context.addCookies([await sessionCookie(DID)]);
  const { protocolRkey } = await seedProtocol(sql, DID);
  await sql`UPDATE users SET needs_lexicon_migration = true WHERE did = ${DID}`;

  try {
    await page.goto(`/app/protocols/${HANDLE}/${protocolRkey}`);
    await expect(
      page.getByRole('button', { name: 'Update now' }),
    ).toBeVisible();
  } finally {
    await teardownDid(sql, DID);
  }
});

// The app token died after the page rendered, so the 401 carries no PDS session
// marker.
test('asks the user to sign in when their session is gone', async ({
  page,
  sql,
  context,
}) => {
  await context.addCookies([await sessionCookie(DID)]);
  const { protocolRkey } = await seedProtocol(sql, DID);
  await sql`UPDATE users SET needs_lexicon_migration = true WHERE did = ${DID}`;

  try {
    await page.goto(`/app/protocols/${HANDLE}/${protocolRkey}`);
    const update = page.getByRole('button', { name: 'Update now' });
    await expect(update).toBeVisible();

    await sql`UPDATE app_tokens SET revoked_at = now() WHERE did = ${DID}`;
    await update.click();

    await expect(
      page.getByText('Your session expired. Please sign in again to update.'),
    ).toBeVisible();
  } finally {
    await teardownDid(sql, DID);
  }
});

test('no migration banner when the user is not flagged', async ({
  page,
  sql,
  context,
}) => {
  await context.addCookies([await sessionCookie(DID)]);
  const { protocolRkey } = await seedProtocol(sql, DID);

  try {
    await page.goto(`/app/protocols/${HANDLE}/${protocolRkey}`);
    // wait for the page to settle before asserting absence
    await expect(page.getByText('Test Protocol')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Update now' }),
    ).not.toBeVisible();
  } finally {
    await teardownDid(sql, DID);
  }
});
