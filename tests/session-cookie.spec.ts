import {
  expect,
  seedNativeToken,
  seedProtocol,
  teardownDid,
  test,
} from './fixtures.js';

// A DID is public, so a cookie that merely names one proves nothing about who
// sent it. Each request below carries only what an anonymous client can
// construct: no OAuth flow, no token, and no prior contact with the server.

const VICTIM = 'did:test:session-cookie-spec-victim';
const VICTIM_HANDLE = 'user-session-cookie-spec-victim';
const OWNER = 'did:test:session-cookie-spec-owner';
const OWNER_HANDLE = 'user-session-cookie-spec-owner';

const FORGED = { Cookie: `did=${VICTIM}` };

test.describe('a cookie naming a DID is not a credential', () => {
  test.beforeEach(async ({ sql }) => {
    await sql`
      INSERT INTO users (did, handle) VALUES (${VICTIM}, ${VICTIM_HANDLE})
      ON CONFLICT (did) DO NOTHING
    `;
  });

  test.afterEach(async ({ sql }) => {
    await sql`DELETE FROM app_tokens WHERE did = ${VICTIM}`;
    await teardownDid(sql, VICTIM);
    await teardownDid(sql, OWNER);
  });

  // Control: shows the 401s below come from the auth check and that the route
  // exists, so a failure means the forged cookie is what changed the outcome.
  test('without the cookie, /api/me is 401', async ({ request }) => {
    expect((await request.get('/api/me')).status()).toBe(401);
  });

  test('does not read as the victim', async ({ request }) => {
    const res = await request.get('/api/me', { headers: FORGED });
    expect(res.status()).toBe(401);
  });

  test('does not write as the victim', async ({ request, sql }) => {
    const { protocolRkey } = await seedProtocol(sql, OWNER);

    const res = await request.post(
      `/api/protocols/${OWNER_HANDLE}/${protocolRkey}/follow`,
      { headers: FORGED },
    );

    expect.soft(res.status()).toBe(401);
    const follows = await sql`
      SELECT 1 FROM protocol_follows WHERE did = ${VICTIM}
    `;
    expect(follows).toHaveLength(0);
  });

  test('does not revoke the victim tokens', async ({ request, sql }) => {
    const token = await seedNativeToken(sql, VICTIM, 'victim-phone');

    const res = await request.post('/api/auth/signout?all=1', {
      headers: FORGED,
    });

    expect.soft(res.status()).toBe(401);
    const live = await request.get('/api/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(live.status()).toBe(200);
  });

  test('a real session authenticates until sign-out revokes it', async ({
    request,
    sql,
  }) => {
    const token = await seedNativeToken(sql, VICTIM, 'web');
    const headers = { Cookie: `session=${token}` };

    const me = await request.get('/api/me', { headers });
    expect(me.status()).toBe(200);
    expect((await me.json()).did).toBe(VICTIM);

    await request.get('/auth/signout', { headers, maxRedirects: 0 });

    // Replays the old value, so this passes only if the server forgot it.
    expect((await request.get('/api/me', { headers })).status()).toBe(401);
  });
});
