// Occurrences whose accepted taxon was changed outside cuanto so it no longer
// fits the target they count toward
// (https://tangled.org/cuanto.bio/cuanto.bio/issues/122).
import type { APIRequestContext } from '@playwright/test';
import type { Sql } from 'postgres';
import {
  expect,
  SURVEY_DID,
  SURVEY_HANDLE,
  seedOccurrence,
  seedProtocol,
  seedSurvey,
  seedSurveyTarget,
  teardownDid,
  test,
} from '../fixtures.js';

const TAP_PASSWORD = 'devpassword';
const OAK = 'https://www.gbif.org/species/2878688';
const AEOLID = 'https://www.inaturalist.org/taxa/1655734';
const FAKE_CID = 'bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a';

// An occurrence counting toward the oak target, accepted as oak, with a second
// identification as the aeolid, which is also a target. Both are the owner's,
// as after a re-ID on observ.ing, so teardownDid removes them.
async function seedTargetedOccurrence(sql: Sql, did: string) {
  const { protocolRkey, taxonTargetUri } = await seedProtocol(sql, did);
  const protocolUri = `at://${did}/bio.cuanto.surveyProtocol/${protocolRkey}`;
  const { surveyRkey, surveyAtUri } = await seedSurvey(sql, did, protocolUri);
  const [aeolidTarget] = await sql<{ at_uri: string }[]>`
    SELECT at_uri FROM protocol_targets
    WHERE protocol_uri = ${protocolUri}
      AND record->'scope'->0->>'taxonID' = ${AEOLID}
  `;
  await seedSurveyTarget(sql, did, protocolUri, aeolidTarget.at_uri);
  const { occUri } = await seedOccurrence(
    sql,
    did,
    surveyAtUri,
    protocolUri,
    taxonTargetUri,
    '2',
  );
  const oakIdent = `at://${did}/bio.lexicons.temp.v0-1.identification/oak${Date.now()}`;
  const aeolidIdent = `at://${did}/bio.lexicons.temp.v0-1.identification/aeolid${Date.now()}`;
  const ident = (taxonID: string, scientificName: string) => ({
    $type: 'bio.lexicons.temp.v0-1.identification',
    occurrence: { uri: occUri, cid: FAKE_CID },
    scientificName,
    taxonRank: 'species',
    taxonID,
  });
  await sql`
    INSERT INTO identifications (at_uri, did, rkey, occurrence_uri, record)
    VALUES
      (${oakIdent}, ${did}, ${oakIdent.split('/').at(-1) ?? ''}, ${occUri},
        ${sql.json(ident(OAK, 'Quercus agrifolia'))}),
      (${aeolidIdent}, ${did}, ${aeolidIdent.split('/').at(-1) ?? ''},
        ${occUri}, ${sql.json(ident(AEOLID, 'Orienthella piunca'))})
  `;
  const [row] = await sql<{ record: Record<string, unknown> }[]>`
    UPDATE occurrences
    SET record = record || ${sql.json({
      taxonID: OAK,
      acceptedIdentificationID: { uri: oakIdent, cid: FAKE_CID },
    })}
    WHERE at_uri = ${occUri}
    RETURNING record
  `;
  return { protocolRkey, surveyRkey, occUri, record: row.record };
}

// Delivers an edit of the occurrence the way tap would.
async function editOccurrence(
  request: APIRequestContext,
  occUri: string,
  record: Record<string, unknown>,
) {
  const [, , did, collection, rkey] = occUri.split('/');
  const resp = await request.post('/api/tap/webhook', {
    headers: {
      Authorization: `Basic ${Buffer.from(`admin:${TAP_PASSWORD}`).toString('base64')}`,
    },
    data: {
      id: 1,
      type: 'record',
      record: {
        did,
        rev: `rev${Date.now()}`,
        collection,
        rkey,
        action: 'update',
        record,
        cid: FAKE_CID,
        live: true,
      },
    },
  });
  expect(resp.ok()).toBe(true);
}

async function openSurvey(
  page: import('@playwright/test').Page,
  protocolRkey: string,
  surveyRkey: string,
) {
  // The survey page reads the protocol from IndexedDB, so cache it first.
  await page.goto(`/app/protocols/${SURVEY_HANDLE}/${protocolRkey}`);
  await page.waitForLoadState('networkidle');
  await page.goto(`/app/surveys/${SURVEY_HANDLE}/${surveyRkey}`);
  await page.waitForLoadState('networkidle');
}

test('owner can keep an occurrence re-identified outside its target', async ({
  page,
  request,
  sql,
  protocolRkey: _signedIn,
}) => {
  const { protocolRkey, surveyRkey, occUri, record } =
    await seedTargetedOccurrence(sql, SURVEY_DID);
  await editOccurrence(request, occUri, { ...record, taxonID: AEOLID });

  await openSurvey(page, protocolRkey, surveyRkey);
  const banner = page.getByTestId('taxon-mismatches');
  await expect(banner).toContainText(
    "1 occurrence's taxon no longer fits its target",
  );
  const item = banner.getByTestId('taxon-mismatch');
  await expect(item).toContainText('Coast live oak');
  await expect(item).toContainText(
    'Its taxon was changed outside cuanto to one outside this target',
  );
  // Still counted toward its target while flagged.
  await expect(
    page.getByRole('heading', { name: /Targets \(1 \/ 3\)/ }),
  ).toBeVisible();

  await item.getByRole('button', { name: 'Resolve' }).click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('button', {
      name: "Count toward Fisher's aeolid (Orienthella piunca)",
    }),
  ).toBeVisible();
  await expect(
    dialog.getByRole('button', {
      name: /Make incidental as Quercus agrifolia/,
    }),
  ).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Remove from survey' }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Keep as is' }).click();

  await expect(banner).toHaveCount(0);
  const [issue] = await sql<{ details: Record<string, unknown> }[]>`
    SELECT details FROM record_issues
    WHERE at_uri = ${occUri} AND kind = 'occurrence_taxon_mismatch'
  `;
  expect(issue.details).toMatchObject({
    reason: 'out_of_scope',
    taxonID: OAK,
    keptTaxonID: AEOLID,
  });

  // Another edit that keeps the same taxon doesn't flag it again.
  await editOccurrence(request, occUri, {
    ...record,
    taxonID: AEOLID,
    organismQuantity: '3',
  });
  // The page renders from its cache first; ?updated=1 waits for the server.
  await page.goto(`/app/surveys/${SURVEY_HANDLE}/${surveyRkey}?updated=1`);
  await page.waitForLoadState('networkidle');
  await expect(
    page.getByRole('heading', { name: /Targets \(1 \/ 3\)/ }),
  ).toBeVisible();
  await expect(banner).toHaveCount(0);
});

test('an edit that removes the accepted taxon offers to relink it', async ({
  page,
  request,
  sql,
  protocolRkey: _signedIn,
}) => {
  const { protocolRkey, surveyRkey, occUri, record } =
    await seedTargetedOccurrence(sql, SURVEY_DID);
  const { taxonID: _t, acceptedIdentificationID: _a, ...withoutTaxon } = record;
  await editOccurrence(request, occUri, withoutTaxon);

  await openSurvey(page, protocolRkey, surveyRkey);
  const item = page.getByTestId('taxon-mismatch');
  await expect(item).toContainText(
    'Its accepted taxon was removed outside cuanto',
  );
  await item.getByRole('button', { name: 'Resolve' }).click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('button', { name: /Relink to Quercus agrifolia/ }),
  ).toBeVisible();
  // Not worth keeping: it counts toward a target with no accepted taxon.
  await expect(dialog.getByRole('button', { name: 'Keep as is' })).toHaveCount(
    0,
  );

  // Putting the taxon back from elsewhere clears the flag.
  await editOccurrence(request, occUri, record);
  const issues = await sql`
    SELECT 1 FROM record_issues WHERE at_uri = ${occUri}
  `;
  expect(issues).toHaveLength(0);
  // The page renders from its cache first; ?updated=1 waits for the server.
  await page.goto(`/app/surveys/${SURVEY_HANDLE}/${surveyRkey}?updated=1`);
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('taxon-mismatches')).toHaveCount(0);
});

const VIEWER_DID = 'did:test:mismatch-viewer';

test('signed-out visitors see a badge instead of actions', async ({
  page,
  request,
  sql,
}) => {
  try {
    const { surveyRkey, occUri, record } = await seedTargetedOccurrence(
      sql,
      VIEWER_DID,
    );
    await editOccurrence(request, occUri, { ...record, taxonID: AEOLID });

    await page.goto(`/surveys/user-mismatch-viewer/${surveyRkey}`);
    await expect(page.getByTestId('taxon-mismatch-badge')).toContainText(
      'Taxon changed outside cuanto',
    );
    await expect(
      page.getByRole('heading', { name: /Targets \(1 \/ 3\)/ }),
    ).toBeVisible();
    await expect(page.getByTestId('taxon-mismatches')).toHaveCount(0);
  } finally {
    await teardownDid(sql, VIEWER_DID);
  }
});

test('resolve options wrap inside a narrow dialog', async ({
  page,
  request,
  sql,
  protocolRkey: _signedIn,
}) => {
  const { protocolRkey, surveyRkey, occUri, record } =
    await seedTargetedOccurrence(sql, SURVEY_DID);
  const { taxonID: _t, acceptedIdentificationID: _a, ...withoutTaxon } = record;
  await editOccurrence(request, occUri, withoutTaxon);

  await page.setViewportSize({ width: 360, height: 800 });
  await openSurvey(page, protocolRkey, surveyRkey);
  await page
    .getByTestId('taxon-mismatch')
    .getByRole('button', { name: 'Resolve' })
    .click();
  const dialog = page.getByRole('dialog');
  const longest = dialog.getByRole('button', {
    name: "Count toward Fisher's aeolid (Orienthella piunca)",
  });
  await expect(longest).toBeVisible();
  // The title wraps clear of the close button.
  const titleTextRight = await dialog
    .getByRole('heading')
    .first()
    .evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect().right;
    });
  const closeBox = await dialog
    .getByRole('button', { name: 'Close' })
    .boundingBox();
  if (!closeBox) throw new Error('close button has no box');
  expect(titleTextRight).toBeLessThanOrEqual(closeBox.x);
  const buttons = dialog.getByRole('button', { name: /^(?!Close)/ });
  const dialogBox = await dialog.boundingBox();
  if (!dialogBox) throw new Error('dialog has no box');
  for (const button of await buttons.all()) {
    const box = await button.boundingBox();
    if (!box) throw new Error('button has no box');
    expect(box.x + box.width).toBeLessThanOrEqual(
      dialogBox.x + dialogBox.width,
    );
    // Long labels wrap rather than being clipped.
    const clipped = await button.evaluate((el) =>
      [el, ...el.querySelectorAll('*')].some(
        (node) => node.scrollWidth > node.clientWidth,
      ),
    );
    expect(clipped).toBe(false);
  }
});
