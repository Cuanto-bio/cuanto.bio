import type { Handle } from '@sveltejs/kit';
import {
  isBearerHeader,
  resolveBearerDid,
  resolveTokenDid,
  SESSION_COOKIE,
} from '$lib/server/app-tokens';
import logger from '$lib/server/logger';

const log = logger.child({ component: 'request' });

const CREDENTIAL_FREE_PATHS = new Set(['/api/ping', '/auth/signout']);

export const handle: Handle = async ({ event, resolve }) => {
  // Assign the signed in user's DID for every request, from either credential:
  //
  // - `Authorization: Bearer <token>` for the native wrapper. It loads
  //   cuanto.bio same-origin, so no CORS is involved, but App-Bound Domains
  //   blocks the in-webview OAuth redirect — sign-in happens in the system
  //   browser and the webview authenticates with a bearer token instead of the
  //   cookie.
  // - the `session` cookie, for the web app. It holds an opaque token, resolved
  //   the same way as a bearer token.
  //
  // A Bearer header decides the outcome with no fallback to the cookie: a
  // revoked or expired token must not quietly succeed because a stale cookie
  // happened to be sitting alongside it. Any other Authorization scheme (a
  // proxy's Basic auth, say) is ignored and leaves the cookie in charge.
  //
  // /api/ping is skipped because it reports connectivity: a database outage
  // must not read as being offline. /auth/signout is skipped because an outage
  // must not stop it clearing the cookie. Neither one reads locals.did.
  if (!CREDENTIAL_FREE_PATHS.has(event.url.pathname)) {
    const authorization = event.request.headers.get('authorization');
    const sessionToken = event.cookies.get(SESSION_COOKIE);
    event.locals.did = isBearerHeader(authorization)
      ? await resolveBearerDid(authorization)
      : sessionToken
        ? await resolveTokenDid(sessionToken)
        : undefined;
  }

  const response = await resolve(event);

  log.info(
    {
      did: event.locals.did ?? undefined,
      method: event.request.method,
      path: event.url.pathname,
      status: response.status,
      bytes: response.headers.get('content-length') ?? undefined,
    },
    'request',
  );

  return response;
};
