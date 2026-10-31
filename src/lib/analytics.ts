/**
 * Adds the Umami tracker to the page when this instance is configured for it
 * with PUBLIC_UMAMI_SCRIPT_URL and PUBLIC_UMAMI_WEBSITE_ID, so analytics are on
 * only where a deployment turns them on, and off in dev and tests.
 *
 * The config comes from /api/analytics-config after the app has booted, not from
 * $env/dynamic/public: see that route for why client code must not import it.
 * Failing to fetch it just means no analytics for this page load, which is what
 * should happen offline.
 *
 * The tracker records client-side navigations itself by hooking
 * history.pushState, so this only needs to run once per page load.
 */
export async function loadAnalytics(): Promise<void> {
  const resp = await fetch('/api/analytics-config').catch(() => null);
  if (resp?.status !== 200) return;
  const { scriptUrl, websiteId } = (await resp.json()) as {
    scriptUrl: string;
    websiteId: string;
  };

  const script = document.createElement('script');
  script.defer = true;
  script.src = scriptUrl;
  script.dataset.websiteId = websiteId;
  // Query strings can hold things that don't belong in analytics, like the
  // native sign-in challenge and returnTo on /auth/signin.
  script.dataset.excludeSearch = 'true';
  script.dataset.doNotTrack = 'true';
  document.head.appendChild(script);
}
