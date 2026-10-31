import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/app-tokens', async () => {
  // isBearerHeader is pure header parsing with no I/O, so the real one is used
  // here — mocking it would just restate the implementation.
  const actual = await vi.importActual<typeof import('$lib/server/app-tokens')>(
    '$lib/server/app-tokens',
  );
  return {
    isBearerHeader: actual.isBearerHeader,
    resolveBearerDid: vi.fn(),
    resolveTokenDid: vi.fn(),
    SESSION_COOKIE: actual.SESSION_COOKIE,
  };
});
vi.mock('$lib/server/db', () => ({ default: vi.fn() }));
vi.mock('$lib/server/logger', () => ({
  default: { child: () => ({ info: vi.fn() }) },
}));

import { resolveBearerDid, resolveTokenDid } from '$lib/server/app-tokens';
import { handle } from './hooks.server';

const COOKIE_DID = 'did:test:from-cookie';
const SESSION = 'session-token';
const TOKEN_DID = 'did:test:from-token';

type EventOptions = {
  session?: string;
  didCookie?: string;
  authorization?: string;
  path?: string;
};

function makeEvent({
  session,
  didCookie,
  authorization,
  path = '/api/me',
}: EventOptions = {}) {
  const cookies: Record<string, string | undefined> = {
    session,
    did: didCookie,
  };
  const headers = new Headers();
  if (authorization) headers.set('authorization', authorization);
  return {
    locals: {} as App.Locals,
    cookies: { get: (name: string) => cookies[name] },
    request: { method: 'GET', headers },
    url: new URL(`http://localhost${path}`),
  };
}

async function run(opts?: EventOptions) {
  const event = makeEvent(opts);
  const resolve = vi
    .fn()
    .mockResolvedValue(new Response('', { status: 200, headers: {} }));
  // biome-ignore lint/suspicious/noExplicitAny: minimal RequestEvent stand-in
  await handle({ event: event as any, resolve });
  return event.locals.did;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveTokenDid).mockResolvedValue(COOKIE_DID);
});

describe('hooks.server handle — authentication', () => {
  test('resolves the DID from the session cookie when there is no auth header', async () => {
    await expect(run({ session: SESSION })).resolves.toBe(COOKIE_DID);
    expect(resolveTokenDid).toHaveBeenCalledWith(SESSION);
    expect(resolveBearerDid).not.toHaveBeenCalled();
  });

  test('a session cookie that does not resolve leaves locals.did undefined', async () => {
    vi.mocked(resolveTokenDid).mockResolvedValue(undefined);
    await expect(run({ session: 'revoked' })).resolves.toBeUndefined();
  });

  // DIDs are public, so a cookie naming one proves nothing about the sender.
  test('a did cookie alone authenticates nobody', async () => {
    await expect(run({ didCookie: COOKIE_DID })).resolves.toBeUndefined();
    expect(resolveTokenDid).not.toHaveBeenCalled();
  });

  // Swallowing this would turn a database outage into a 401, which the /app
  // guard reads as "signed out" and clears the cached user.
  test('a failed session lookup propagates', async () => {
    vi.mocked(resolveTokenDid).mockRejectedValue(new Error('db down'));
    await expect(run({ session: SESSION })).rejects.toThrow('db down');
  });

  test('/api/ping does not look up either credential', async () => {
    await run({
      session: SESSION,
      authorization: 'Bearer tok',
      path: '/api/ping',
    });
    await run({ session: SESSION, path: '/api/ping' });
    expect(resolveTokenDid).not.toHaveBeenCalled();
    expect(resolveBearerDid).not.toHaveBeenCalled();
  });

  // Signing out has to work during a database outage, so the request must get
  // as far as the handler that clears the cookie.
  test('/auth/signout survives a failed session lookup', async () => {
    vi.mocked(resolveTokenDid).mockRejectedValue(new Error('db down'));
    await expect(
      run({ session: SESSION, path: '/auth/signout' }),
    ).resolves.toBeUndefined();
  });

  test('leaves locals.did undefined when neither is present', async () => {
    await expect(run()).resolves.toBeUndefined();
  });

  test('resolves the DID from a valid bearer token', async () => {
    vi.mocked(resolveBearerDid).mockResolvedValue(TOKEN_DID);
    await expect(run({ authorization: `Bearer tok` })).resolves.toBe(TOKEN_DID);
  });

  test('bearer token wins over a cookie when both are sent', async () => {
    vi.mocked(resolveBearerDid).mockResolvedValue(TOKEN_DID);
    await expect(
      run({ session: SESSION, authorization: 'Bearer tok' }),
    ).resolves.toBe(TOKEN_DID);
  });

  // The important one. An Authorization header is a deliberate act by the
  // client, so it decides the outcome: a revoked or expired token must not
  // quietly succeed on the strength of a stale cookie sitting alongside it.
  test('an invalid bearer token does NOT fall back to the cookie', async () => {
    vi.mocked(resolveBearerDid).mockResolvedValue(undefined);
    await expect(
      run({ session: SESSION, authorization: 'Bearer revoked' }),
    ).resolves.toBeUndefined();
  });

  test('a non-Bearer Authorization header leaves the cookie in charge', async () => {
    // resolveBearerDid returns undefined for schemes it does not recognise, so
    // an unrelated Authorization header (a proxy's Basic auth, say) must not
    // lock out a legitimately cookie-authenticated browser request.
    vi.mocked(resolveBearerDid).mockResolvedValue(undefined);
    await expect(
      run({ session: SESSION, authorization: 'Basic abc' }),
    ).resolves.toBe(COOKIE_DID);
  });
});
