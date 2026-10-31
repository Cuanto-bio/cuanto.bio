// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { loadAnalytics } from './analytics';

const SCRIPT_URL = 'https://analytics.example.com/script.js';
const WEBSITE_ID = 'e2783331-7949-4f0e-80dc-38a6e554369f';

function trackerScripts() {
  return document.head.querySelectorAll<HTMLScriptElement>(
    `script[src="${SCRIPT_URL}"]`,
  );
}

function respondWith(response: Partial<Response>) {
  global.fetch = vi.fn().mockResolvedValue(response);
}

function respondWithConfig() {
  respondWith({
    status: 200,
    json: () =>
      Promise.resolve({ scriptUrl: SCRIPT_URL, websiteId: WEBSITE_ID }),
  });
}

beforeEach(() => {
  document.head.innerHTML = '';
});

describe('loadAnalytics', () => {
  test('adds the Umami tracker for the configured website', async () => {
    respondWithConfig();
    await loadAnalytics();
    const scripts = trackerScripts();
    expect(scripts).toHaveLength(1);
    expect(scripts[0].defer).toBe(true);
    expect(scripts[0].dataset.websiteId).toBe(WEBSITE_ID);
  });

  test('keeps query strings out of tracked URLs', async () => {
    // Sign-in URLs carry returnTo and the native sign-in challenge.
    respondWithConfig();
    await loadAnalytics();
    expect(trackerScripts()[0].dataset.excludeSearch).toBe('true');
  });

  test('honors Do Not Track', async () => {
    respondWithConfig();
    await loadAnalytics();
    expect(trackerScripts()[0].dataset.doNotTrack).toBe('true');
  });

  test('adds nothing when this instance has no analytics', async () => {
    respondWith({ status: 204 });
    await loadAnalytics();
    expect(document.head.querySelectorAll('script')).toHaveLength(0);
  });

  test('adds nothing when the server errors', async () => {
    respondWith({ status: 500 });
    await loadAnalytics();
    expect(document.head.querySelectorAll('script')).toHaveLength(0);
  });

  // Offline is the normal case for a field app, so this must stay quiet.
  test('resolves quietly when the config cannot be fetched', async () => {
    global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(loadAnalytics()).resolves.toBeUndefined();
    expect(document.head.querySelectorAll('script')).toHaveLength(0);
  });
});
