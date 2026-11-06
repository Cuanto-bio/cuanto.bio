import { describe, expect, test, vi } from 'vitest';
import { fetchAppShell, rewriteAppShell } from './appShell';

describe('rewriteAppShell', () => {
  test("rebases SvelteKit's base URL to the origin root", () => {
    const html =
      '<script>base: new URL(".", location).pathname.slice(0,-1)</script>';
    expect(rewriteAppShell(html)).toContain('new URL("/", location)');
    expect(rewriteAppShell(html)).not.toContain('new URL(".", location)');
  });

  test('makes every ./_app/ asset reference root-relative', () => {
    const html = [
      '<link href="./_app/immutable/assets/app.css">',
      '<script src="./_app/immutable/entry/start.js"></script>',
      '<link href="./_app/immutable/chunks/x.js">',
    ].join('\n');
    const out = rewriteAppShell(html);
    expect(out).not.toContain('"./_app/');
    expect(out.match(/"\/_app\//g)?.length).toBe(3);
  });

  // The base rewrite is a single `.replace`, which is correct only because
  // SvelteKit emits that expression exactly once. If a future SvelteKit emits
  // it more than once this test still passes but the shell would break at
  // depth, so the asset rewrite deliberately uses replaceAll instead.
  test('leaves unrelated relative URLs alone', () => {
    const html = '<img src="./logo.png"><a href="./about">About</a>';
    expect(rewriteAppShell(html)).toBe(html);
  });

  test('is a no-op on already-rewritten markup', () => {
    const html =
      '<script>new URL("/", location)</script><link href="/_app/x.css">';
    expect(rewriteAppShell(html)).toBe(html);
  });
});

describe('fetchAppShell', () => {
  const build = [
    '/_app/immutable/entry/start.NEW.js',
    '/_app/immutable/entry/app.NEW.js',
  ];
  const shell = (hash: string) =>
    [
      `<link href="./_app/immutable/entry/start.${hash}.js" rel="modulepreload">`,
      `<link href="./_app/immutable/entry/app.${hash}.js" rel="modulepreload">`,
      '<script>',
      '  base: new URL(".", location).pathname.slice(0, -1),',
      `  import("./_app/immutable/entry/start.${hash}.js"),`,
      `  import("./_app/immutable/entry/app.${hash}.js"),`,
      '</script>',
    ].join('\n');
  const fetchReturning = (response: Response | Error) =>
    vi.fn<typeof fetch>(async () => {
      if (response instanceof Error) throw response;
      return response;
    });

  // The prerendered /app is served with last-modified but no cache-control, so
  // the HTTP cache can call the previous build's shell fresh and answer an
  // install with it (https://tangled.org/cuanto.bio/cuanto.bio/issues/113)
  test('revalidates with the server instead of trusting the HTTP cache', async () => {
    const fetchFn = fetchReturning(new Response(shell('NEW')));
    await fetchAppShell(fetchFn, build);
    expect(fetchFn).toHaveBeenCalledWith(
      '/app/',
      expect.objectContaining({ cache: 'no-cache' }),
    );
  });

  test('returns the rewritten shell when it belongs to this build', async () => {
    const html = await fetchAppShell(
      fetchReturning(new Response(shell('NEW'))),
      build,
    );
    expect(html).toBe(rewriteAppShell(shell('NEW')));
  });

  test("rejects a shell that loads another build's entry scripts", async () => {
    await expect(
      fetchAppShell(fetchReturning(new Response(shell('OLD'))), build),
    ).rejects.toThrow('/_app/immutable/entry/start.OLD.js');
  });

  test('returns null when offline', async () => {
    expect(
      await fetchAppShell(fetchReturning(new TypeError('offline')), build),
    ).toBeNull();
  });

  test('returns null for an error response', async () => {
    expect(
      await fetchAppShell(
        fetchReturning(new Response('', { status: 503 })),
        build,
      ),
    ).toBeNull();
  });
});
