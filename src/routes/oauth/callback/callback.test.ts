import { beforeEach, describe, expect, test, vi } from 'vitest';

const DID = 'did:test:callback';

const mocks = vi.hoisted(() => ({
  callback: vi.fn(),
  issueToken: vi.fn(),
  revokeToken: vi.fn(),
  sweepExpiredTokens: vi.fn(),
  sweepExpiredCodes: vi.fn(),
  issueCode: vi.fn(),
}));

vi.mock('@atproto/oauth-client-node', () => ({
  createDidResolver: () => ({ resolve: async () => ({ alsoKnownAs: [] }) }),
}));
vi.mock('$env/dynamic/private', () => ({ env: { TAP_URL: 'http://tap' } }));
vi.mock('$env/dynamic/public', () => ({
  env: { PUBLIC_URL: 'https://cuanto.test' },
}));
vi.mock('$lib/server/auth', () => ({
  getClient: async () => ({ callback: mocks.callback }),
}));
vi.mock('$lib/server/app-tokens', () => ({
  issueToken: mocks.issueToken,
  revokeToken: mocks.revokeToken,
  sweepExpiredTokens: mocks.sweepExpiredTokens,
  SESSION_COOKIE: 'session',
  SESSION_TTL_MS: 30 * 24 * 60 * 60 * 1000,
}));
vi.mock('$lib/server/db/users', () => ({ insertUser: vi.fn() }));
vi.mock('$lib/server/logger', () => ({
  default: { child: () => ({ warn: vi.fn() }) },
}));
vi.mock('$lib/server/native-auth', () => ({
  issueCode: mocks.issueCode,
  isValidChallenge: (c?: string) => !!c,
  NATIVE_CHALLENGE_COOKIE: 'native_challenge',
  sweepExpiredCodes: mocks.sweepExpiredCodes,
}));
vi.mock('$lib/server/native-handoff', () => ({
  nativeHandoffPage: () => new Response('handoff'),
}));
vi.mock('$lib/server/pds', () => ({ fetchAvatarUrl: vi.fn() }));

import { GET } from './+server';

function makeCookies(values: Record<string, string> = {}) {
  return {
    get: vi.fn((name: string) => values[name]),
    set: vi.fn(),
    delete: vi.fn(),
  };
}

function run(cookies: ReturnType<typeof makeCookies>) {
  return GET({
    url: new URL('https://cuanto.test/oauth/callback?code=x'),
    cookies,
    // biome-ignore lint/suspicious/noExplicitAny: minimal RequestEvent stand-in
  } as any);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response()));
  mocks.callback.mockResolvedValue({ session: { did: DID } });
  mocks.issueToken.mockResolvedValue({
    token: 'new-token',
    expiresAt: new Date(),
  });
  mocks.revokeToken.mockResolvedValue(undefined);
  mocks.sweepExpiredTokens.mockResolvedValue(undefined);
  mocks.sweepExpiredCodes.mockResolvedValue(undefined);
  mocks.issueCode.mockResolvedValue('code');
});

describe('GET /oauth/callback', () => {
  test('sets an opaque session cookie, never the DID', async () => {
    const cookies = makeCookies();
    await expect(run(cookies)).rejects.toMatchObject({ status: 302 });

    expect(mocks.issueToken).toHaveBeenCalledWith(
      DID,
      'web',
      30 * 24 * 60 * 60 * 1000,
    );
    expect(cookies.set).toHaveBeenCalledWith('session', 'new-token', {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: true,
      maxAge: 60 * 60 * 24 * 30,
    });
    expect(cookies.set).not.toHaveBeenCalledWith(
      'did',
      expect.anything(),
      expect.anything(),
    );
    expect(cookies.delete).toHaveBeenCalledWith('did', { path: '/' });
  });

  test('revokes a session the browser already holds', async () => {
    const cookies = makeCookies({ session: 'old-token' });
    await expect(run(cookies)).rejects.toMatchObject({ status: 302 });
    expect(mocks.revokeToken).toHaveBeenCalledWith('old-token');
  });

  test('a failed sweep does not fail the sign-in', async () => {
    mocks.sweepExpiredTokens.mockRejectedValue(new Error('db went away'));
    await expect(run(makeCookies())).rejects.toMatchObject({ status: 302 });
    expect(mocks.sweepExpiredTokens).toHaveBeenCalledOnce();
  });

  test('native sign-ins stay cookieless', async () => {
    const cookies = makeCookies({ native_challenge: 'challenge' });
    await expect(run(cookies)).resolves.toBeInstanceOf(Response);
    expect(mocks.issueToken).not.toHaveBeenCalled();
    expect(cookies.set).not.toHaveBeenCalled();
    expect(mocks.sweepExpiredTokens).toHaveBeenCalledOnce();
  });
});
