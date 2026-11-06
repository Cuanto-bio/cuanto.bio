/**
 * Rewrites the prerendered `/app/` shell so it works when served for *any*
 * `/app/*` URL rather than only the exact path it was prerendered at.
 *
 * Two fixes, both about the shell no longer sitting at the URL it assumes:
 *
 * 1. `new URL(".", location)` resolves the *serving directory* as SvelteKit's
 *    base, which breaks routing when the same HTML is served for, say,
 *    `/app/protocols/following`. `new URL("/", location)` always yields
 *    `base = ""`.
 * 2. `"./_app/"` asset references are relative to the serving directory too,
 *    so at `/app/protocols/` they resolve to `/app/protocols/_app/`. Making
 *    them root-relative fixes them at any depth.
 *
 * Used by `src/service-worker.ts`, which caches the shell for offline use — on
 * the web PWA and, in the wrapper, in the native app-bound webview alike, since
 * both run the same service worker.
 *
 * Pure and string-in/string-out so it can be tested without a browser.
 */
export function rewriteAppShell(html: string): string {
  return html
    .replace('new URL(".", location)', 'new URL("/", location)')
    .replaceAll('"./_app/', '"/_app/');
}

/**
 * Fetches the prerendered `/app/` shell for the service worker to cache,
 * rewritten by rewriteAppShell. Returns null when it can't be fetched (offline,
 * or an error response), which leaves the shell uncached rather than failing
 * the install.
 *
 * The worker serves this one copy for every `/app/*` navigation until the next
 * version installs, so caching a different build's shell pins the app to that
 * build's JS with nothing to prompt an update: the worker itself is current.
 * https://tangled.org/cuanto.bio/cuanto.bio/issues/113 is how that happened.
 * Two guards:
 *
 * 1. `cache: 'no-cache'` revalidates with the server. `/app` is served with
 *    last-modified but no cache-control, so the HTTP cache may otherwise
 *    answer with the previous build's shell, which it considers fresh.
 * 2. A shell whose entry scripts aren't in `build` (this worker's assets) is
 *    from another build, e.g. a server still mid-deploy. That throws, failing
 *    the install so the browser keeps the previous worker and tries again on
 *    a later update check.
 */
export async function fetchAppShell(
  fetchFn: typeof fetch,
  build: readonly string[],
): Promise<string | null> {
  let html: string;
  try {
    const res = await fetchFn('/app/', { cache: 'no-cache' });
    if (!res.ok) return null;
    html = await res.text();
  } catch {
    return null;
  }
  const fixed = rewriteAppShell(html);
  const entries = new Set(fixed.match(/\/_app\/immutable\/entry\/[^"'\s)]+/g));
  const foreign = [...entries].filter((entry) => !build.includes(entry));
  if (foreign.length > 0) {
    throw new Error(
      `/app/ shell is from another build; not in this one: ${foreign.join(', ')}`,
    );
  }
  return fixed;
}
