import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/app-tokens', () => ({
  revokeToken: vi.fn(),
  SESSION_COOKIE: 'session',
}));
vi.mock('$lib/server/logger', () => ({
  default: { child: () => ({ warn: vi.fn() }) },
}));

import { revokeToken } from '$lib/server/app-tokens';
import { GET } from './+server';

function makeCookies(session?: string) {
  return {
    get: vi.fn((name: string) => (name === 'session' ? session : undefined)),
    delete: vi.fn(),
  };
}

async function signOut(cookies: ReturnType<typeof makeCookies>) {
  // biome-ignore lint/suspicious/noExplicitAny: minimal RequestEvent stand-in
  await expect(GET({ cookies } as any)).rejects.toMatchObject({
    status: 302,
    location: '/',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(revokeToken).mockResolvedValue(undefined);
});

describe('GET /auth/signout', () => {
  test('revokes the session token and deletes both cookies', async () => {
    const cookies = makeCookies('tok');
    await signOut(cookies);
    expect(revokeToken).toHaveBeenCalledWith('tok');
    expect(cookies.delete).toHaveBeenCalledWith('session', { path: '/' });
    expect(cookies.delete).toHaveBeenCalledWith('did', { path: '/' });
  });

  // Same rule as the native branch of signOut() in $lib/offline/auth: a failed
  // revoke must not leave sign out doing nothing.
  test('still clears cookies when the revoke fails', async () => {
    vi.mocked(revokeToken).mockRejectedValue(new Error('db down'));
    const cookies = makeCookies('tok');
    await signOut(cookies);
    expect(cookies.delete).toHaveBeenCalledWith('session', { path: '/' });
    expect(cookies.delete).toHaveBeenCalledWith('did', { path: '/' });
  });

  test('still clears cookies when there is no session token', async () => {
    const cookies = makeCookies();
    await signOut(cookies);
    expect(revokeToken).not.toHaveBeenCalled();
    expect(cookies.delete).toHaveBeenCalledWith('did', { path: '/' });
  });
});
