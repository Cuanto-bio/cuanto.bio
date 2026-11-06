// Until the first navigation of a page load has finished, SvelteKit's `page`
// state (from $app/state) holds a placeholder URL rather than the one being
// loaded, and invalidateAll() has no current route to re-run. Anything that
// needs either, but can start before that point (e.g. a load function's
// background work), waits on whenHydrated() first.
//
// The root layout calls markHydrated() from onMount: SvelteKit sets `page`
// before it mounts the root component, so by then both are ready.

let resolveHydrated!: () => void;
const hydrated = new Promise<void>((resolve) => {
  resolveHydrated = resolve;
});

/** Resolves once the app's first page is on screen and `page` is current. */
export function whenHydrated(): Promise<void> {
  return hydrated;
}

export function markHydrated(): void {
  resolveHydrated();
}
