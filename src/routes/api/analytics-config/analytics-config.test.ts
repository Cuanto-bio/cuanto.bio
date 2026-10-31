import { beforeEach, describe, expect, test, vi } from 'vitest';

const env = vi.hoisted((): Record<string, string | undefined> => ({}));

vi.mock('$env/dynamic/public', () => ({ env }));

import { GET } from './+server';

const SCRIPT_URL = 'https://analytics.example.com/script.js';
const WEBSITE_ID = 'e2783331-7949-4f0e-80dc-38a6e554369f';

beforeEach(() => {
  delete env.PUBLIC_UMAMI_SCRIPT_URL;
  delete env.PUBLIC_UMAMI_WEBSITE_ID;
});

describe('GET /api/analytics-config', () => {
  test("returns this instance's tracker config", async () => {
    env.PUBLIC_UMAMI_SCRIPT_URL = SCRIPT_URL;
    env.PUBLIC_UMAMI_WEBSITE_ID = WEBSITE_ID;
    const resp = await GET();
    expect(resp.status).toBe(200);
    await expect(resp.json()).resolves.toEqual({
      scriptUrl: SCRIPT_URL,
      websiteId: WEBSITE_ID,
    });
  });

  test.each([
    ['a website ID', 'PUBLIC_UMAMI_SCRIPT_URL'],
    ['a script URL', 'PUBLIC_UMAMI_WEBSITE_ID'],
  ])('returns 204 without %s', async (_label, setKey) => {
    env[setKey] = 'x';
    const resp = await GET();
    expect(resp.status).toBe(204);
  });

  test('is cacheable, so it is not a request on every page load', async () => {
    const resp = await GET();
    expect(resp.headers.get('Cache-Control')).toBe('public, max-age=3600');
  });
});
