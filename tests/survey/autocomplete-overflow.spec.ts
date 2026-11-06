import type { Page } from '@playwright/test';
import { expect, SURVEY_HANDLE, test } from '../fixtures.js';
import { cacheAndOpenNewSurvey, fakeKeyboard, mockTaxa } from './helpers.js';

async function searchIncidentalTaxa(page: Page, protocolRkey: string) {
  await cacheAndOpenNewSurvey(page, SURVEY_HANDLE, protocolRkey);
  await page.getByRole('button', { name: 'Add incidental' }).click();
  await page.getByPlaceholder('Search taxa…').fill('Lupinus');
  const lastRow = page.getByRole('button', { name: /Test lupine 9/ });
  await expect(lastRow).toBeAttached();
  return { lastRow, list: page.locator('ul', { has: lastRow }) };
}

// Tablet width: phones get the full-screen search instead of the dropdown
test.describe('autocomplete dropdown with the keyboard open', () => {
  // innerHeight does not shrink for the on-screen keyboard, visualViewport does
  const visibleTop = 300;
  const visibleHeight = 400;

  test.use({ viewport: { width: 800, height: 844 } });

  test.beforeEach(async ({ page }) => {
    await fakeKeyboard(page, visibleTop, visibleHeight);
    await mockTaxa(page);
  });

  test('stays inside the visible area and scrolls to the last result', async ({
    page,
    protocolRkey,
  }) => {
    const { lastRow, list } = await searchIncidentalTaxa(page, protocolRkey);

    const box = await list.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.y).toBeGreaterThanOrEqual(visibleTop);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(
      visibleTop + visibleHeight,
    );

    await lastRow.scrollIntoViewIfNeeded();
    await lastRow.click();
    await expect(page.getByRole('button', { name: 'Edit' })).toBeVisible();
    await expect(page.getByText('Test lupine 9')).toBeVisible();
  });
});

test('pressing on the dropdown scrollbar does not blur the input', async ({
  page,
  protocolRkey,
}) => {
  await page.setViewportSize({ width: 800, height: 500 });
  await mockTaxa(page);
  const { list } = await searchIncidentalTaxa(page, protocolRkey);

  // A press on the scrollbar targets the list itself rather than a row
  const defaultPrevented = await list.evaluate(
    (el) =>
      !el.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, cancelable: true }),
      ),
  );
  expect(defaultPrevented).toBe(true);
});
