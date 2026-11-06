import type { Page } from '@playwright/test';
import { expect, SURVEY_HANDLE, test } from '../fixtures.js';
import { cacheAndOpenNewSurvey, fakeKeyboard, mockTaxa } from './helpers.js';

const closeSearch = (page: Page) =>
  page.getByRole('button', { name: 'Close search' });

test.describe('autocomplete full-screen search on a phone', () => {
  // innerHeight does not shrink for the on-screen keyboard, visualViewport does
  const visibleTop = 0;
  const visibleHeight = 450;

  test.use({ viewport: { width: 390, height: 844 } });

  test.beforeEach(async ({ page, protocolRkey }) => {
    await fakeKeyboard(page, visibleTop, visibleHeight);
    await mockTaxa(page);
    await cacheAndOpenNewSurvey(page, SURVEY_HANDLE, protocolRkey);
    await page.getByRole('button', { name: 'Add incidental' }).click();
  });

  test('stays closed until the input is tapped', async ({ page }) => {
    await expect(page.getByPlaceholder('Search taxa…')).toBeVisible();
    await expect(closeSearch(page)).toBeHidden();
  });

  test('tapping the input covers the screen, with results above the keyboard', async ({
    page,
  }) => {
    const input = page.getByPlaceholder('Search taxa…');
    await input.click();
    await input.fill('Lupinus');
    await expect(closeSearch(page)).toBeVisible();
    await expect(input).toBeFocused();

    const panel = closeSearch(page).locator(
      'xpath=ancestor::*[@data-autocomplete-fullscreen]',
    );
    // The sheet and backdrop must not show around or below it
    expect(await panel.boundingBox()).toEqual({
      x: 0,
      y: 0,
      width: 390,
      height: 844,
    });

    const list = await panel.locator('ul').boundingBox();
    expect((list?.y ?? 0) + (list?.height ?? 0)).toBeLessThanOrEqual(
      visibleTop + visibleHeight,
    );
  });

  test('the search header clears the status bar in an edge-to-edge app', async ({
    page,
  }) => {
    // The native shell draws under the status bar (viewport-fit=cover)
    const statusBar = 40;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', {
      insets: { top: statusBar },
    });

    const input = page.getByPlaceholder('Search taxa…');
    await input.click();
    await input.fill('Lupinus');
    await expect(closeSearch(page)).toBeVisible();

    const back = await closeSearch(page).boundingBox();
    const field = await input.boundingBox();
    expect(back?.y).toBeGreaterThanOrEqual(statusBar);
    expect(field?.y).toBeGreaterThanOrEqual(statusBar);
  });

  test('a result can be picked from the bottom of the list', async ({
    page,
  }) => {
    await page.getByPlaceholder('Search taxa…').click();
    await page.getByPlaceholder('Search taxa…').fill('Lupinus');

    const lastRow = page.getByRole('button', { name: /Test lupine 9/ });
    await lastRow.scrollIntoViewIfNeeded();
    await lastRow.click();

    await expect(closeSearch(page)).toBeHidden();
    await expect(page.getByText('Test lupine 9')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit' })).toBeVisible();
  });

  test('closing after a search leaves no results showing', async ({ page }) => {
    const input = page.getByPlaceholder('Search taxa…');
    await input.click();
    await input.fill('Lupinus');
    await expect(page.getByText('Test lupine 0')).toBeVisible();
    await closeSearch(page).click();

    await expect(closeSearch(page)).toBeHidden();
    await expect(page.getByText('Test lupine 0')).toBeHidden();
  });

  test('editing an unresolved incidental does not pop up results', async ({
    page,
  }) => {
    // Save the search text as a placeholder without choosing a taxon
    await page.getByPlaceholder('Search taxa…').fill('Lupinus');
    await closeSearch(page).click();
    await page.getByRole('button', { name: 'Add', exact: true }).click();

    // The edit form searches its saved text as soon as it opens
    const searched = page.waitForResponse('**/api/taxa*');
    await page
      .locator('ul li')
      .filter({ hasText: 'Lupinus' })
      .getByRole('button')
      .first()
      .click();
    await expect(page.getByPlaceholder('Search taxa…')).toHaveValue('Lupinus');
    await searched;
    // Asserting absence: give the response time to render before checking
    await page.waitForTimeout(500);

    await expect(page.getByText('Test lupine 0')).toBeHidden();
    await expect(closeSearch(page)).toBeHidden();
  });

  test('results that arrive after closing stay hidden', async ({ page }) => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Hold the search back until the user has already closed it
    await page.route('**/api/taxa*', async (route) => {
      await released;
      await route.fallback();
    });
    const requested = page.waitForRequest('**/api/taxa*');
    const input = page.getByPlaceholder('Search taxa…');
    await input.click();
    await input.fill('Lupinus');
    await closeSearch(page).click();
    await expect(closeSearch(page)).toBeHidden();

    await requested;
    const searched = page.waitForResponse('**/api/taxa*');
    release();
    await searched;
    // Asserting absence: give the response time to render before checking
    await page.waitForTimeout(500);

    await expect(page.getByText('Test lupine 0')).toBeHidden();
  });

  test('Escape closes the search but not the sheet', async ({ page }) => {
    const input = page.getByPlaceholder('Search taxa…');
    await input.click();
    await input.fill('Lupinus');
    await expect(closeSearch(page)).toBeVisible();

    await input.press('Escape');

    await expect(closeSearch(page)).toBeHidden();
    // The sheet stays mounted while it animates out, so check its state
    await expect(page.getByRole('dialog')).toHaveAttribute(
      'data-state',
      'open',
    );
  });

  test('closing returns to the form and keeps the query', async ({ page }) => {
    const input = page.getByPlaceholder('Search taxa…');
    await input.click();
    await input.fill('Lupinus');
    await closeSearch(page).click();

    await expect(closeSearch(page)).toBeHidden();
    await expect(input).toHaveValue('Lupinus');
    await expect(page.getByLabel('Organism quantity')).toBeVisible();
    // The sheet's focus trap must not hand focus back, reopening the keyboard
    await expect(input).not.toBeFocused();
  });
});

test('wider screens keep the popover', async ({ page, protocolRkey }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await mockTaxa(page);
  await cacheAndOpenNewSurvey(page, SURVEY_HANDLE, protocolRkey);
  await page.getByRole('button', { name: 'Add incidental' }).click();
  await page.getByPlaceholder('Search taxa…').click();
  await page.getByPlaceholder('Search taxa…').fill('Lupinus');
  await expect(page.getByText('Test lupine 0')).toBeVisible();
  await expect(closeSearch(page)).toBeHidden();
});
