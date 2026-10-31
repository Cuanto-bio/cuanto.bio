import { redirect } from '@sveltejs/kit';
import { revokeToken, SESSION_COOKIE } from '$lib/server/app-tokens';
import logger from '$lib/server/logger';
import type { RequestHandler } from './$types';

const log = logger.child({ component: 'signout' });

export const GET: RequestHandler = async ({ cookies }) => {
  const token = cookies.get(SESSION_COOKIE);
  // Clear the cookie either way: a failed revoke must not leave sign out doing
  // nothing. The token then lives out its TTL with no browser holding it.
  if (token) {
    await revokeToken(token).catch((err) =>
      log.warn({ err }, 'Failed to revoke session token'),
    );
  }
  cookies.delete(SESSION_COOKIE, { path: '/' });
  cookies.delete('did', { path: '/' });
  redirect(302, '/');
};
