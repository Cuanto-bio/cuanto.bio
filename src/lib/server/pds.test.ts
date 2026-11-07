import { TokenRefreshError } from '@atproto/oauth-client-node';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/db', () => {
  const tag = Object.assign(
    vi.fn(() => Promise.resolve([])),
    {
      json: (v: unknown) => v,
    },
  );
  return { default: tag };
});

vi.mock('./auth', () => ({
  getClient: vi.fn(),
  isScopeSufficient: vi.fn(),
}));

const mockLog = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn() }));
vi.mock('$lib/server/logger', () => ({
  default: { child: () => mockLog },
}));

const mockResolveAtprotoData = vi.hoisted(() => vi.fn());
vi.mock('@atproto/identity', () => ({
  IdResolver: class {
    did = { resolveAtprotoData: mockResolveAtprotoData };
  },
}));

const mockLookup = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({
  default: { lookup: mockLookup },
  lookup: mockLookup,
}));

import sql from '$lib/server/db';
import { getClient, isScopeSufficient } from './auth';
import {
  applyWrites,
  createRecord,
  fetchAtRecord,
  fetchAvatarUrl,
  fetchBlob,
  fetchBskyProfile,
  isPdsSessionError,
  listAtRecords,
  PdsHostRefusedError,
  PdsScopeInsufficientError,
  PdsSessionExpiredError,
} from './pds';

const mockSql = sql as unknown as ReturnType<typeof vi.fn>;
const mockGetClient = getClient as unknown as ReturnType<typeof vi.fn>;
const mockIsScopeSufficient = isScopeSufficient as unknown as ReturnType<
  typeof vi.fn
>;

describe('isPdsSessionError', () => {
  test('returns true for OAuth invalid_request error message', () => {
    expect(
      isPdsSessionError(
        new Error(
          'OAuth "invalid_request" error: client authentication method "private_key_jwt" required a "client_assertion"',
        ),
      ),
    ).toBe(true);
  });

  test('returns true for OAuth invalid_token error message', () => {
    expect(
      isPdsSessionError(
        new Error('OAuth "invalid_token" error: token expired'),
      ),
    ).toBe(true);
  });

  test('returns true for OAuth invalid_grant error message', () => {
    expect(
      isPdsSessionError(
        new Error('OAuth "invalid_grant" error: refresh token revoked'),
      ),
    ).toBe(true);
  });

  test('returns true for TokenRefreshError (session deleted by another process)', () => {
    expect(
      isPdsSessionError(
        new TokenRefreshError(
          'did:test:1',
          'The session was deleted by another process',
        ),
      ),
    ).toBe(true);
  });

  test('returns false for unrelated errors', () => {
    expect(isPdsSessionError(new Error('Network error'))).toBe(false);
    expect(isPdsSessionError(new Error('PDS unreachable'))).toBe(false);
    expect(isPdsSessionError(new TypeError('fetch failed'))).toBe(false);
  });

  test('returns false for non-Error values', () => {
    expect(isPdsSessionError('some string')).toBe(false);
    expect(isPdsSessionError(null)).toBe(false);
    expect(isPdsSessionError(undefined)).toBe(false);
    expect(isPdsSessionError(42)).toBe(false);
  });
});

describe('withSessionErrorHandling scope check (via createRecord)', () => {
  const did = 'did:plc:test';
  const restore = vi.fn();
  const fetchHandler = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.PDS_MOCK;
    mockGetClient.mockResolvedValue({ restore });
    restore.mockResolvedValue({ fetchHandler });
    fetchHandler.mockResolvedValue(
      new Response(
        JSON.stringify({ uri: 'at://x/bio.cuanto.survey/z', cid: 'bafy' }),
        {
          status: 200,
        },
      ),
    );
  });

  test('throws PdsScopeInsufficientError and deletes the session without contacting the PDS when scope is insufficient', async () => {
    mockSql.mockResolvedValueOnce([{ scope: 'atproto' }]);
    mockIsScopeSufficient.mockReturnValue(false);

    let caught: unknown;
    try {
      await createRecord(did, 'bio.cuanto.survey', {});
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PdsScopeInsufficientError);
    // PdsScopeInsufficientError extends PdsSessionExpiredError, so existing
    // `instanceof PdsSessionExpiredError` checks across the app keep working.
    expect(caught).toBeInstanceOf(PdsSessionExpiredError);
    expect(fetchHandler).not.toHaveBeenCalled();

    const deleteCall = mockSql.mock.calls.find((args) =>
      String(args[0][0]).includes('DELETE FROM oauth_sessions'),
    );
    expect(deleteCall).toBeDefined();
  });

  test('proceeds to the real write when scope is sufficient', async () => {
    mockSql.mockResolvedValueOnce([
      { scope: 'atproto repo:bio.cuanto.survey' },
    ]);
    mockIsScopeSufficient.mockReturnValue(true);

    const result = await createRecord(did, 'bio.cuanto.survey', {});

    expect(result).toEqual({ uri: 'at://x/bio.cuanto.survey/z', cid: 'bafy' });
    expect(fetchHandler).toHaveBeenCalledOnce();
  });
});

describe('applyWrites', () => {
  const did = 'did:plc:test';
  const restore = vi.fn();
  const fetchHandler = vi.fn();
  const remark = { subject: 'at://x', dwcTerm: 'eventRemarks', body: 'b' };

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.PDS_MOCK;
    mockGetClient.mockResolvedValue({ restore });
    restore.mockResolvedValue({ fetchHandler });
    mockSql.mockResolvedValue([{ scope: 'atproto' }]);
    mockIsScopeSufficient.mockReturnValue(true);
  });

  afterEach(() => {
    delete process.env.PDS_MOCK;
  });

  test('sends every write in one com.atproto.repo.applyWrites call', async () => {
    fetchHandler.mockResolvedValue(
      new Response(
        JSON.stringify({
          commit: { cid: 'bafycommit', rev: 'r' },
          results: [
            {
              $type: 'com.atproto.repo.applyWrites#createResult',
              uri: `at://${did}/c.one/a`,
              cid: 'bafyone',
            },
            {
              $type: 'com.atproto.repo.applyWrites#updateResult',
              uri: `at://${did}/c.two/b`,
              cid: 'bafytwo',
            },
            { $type: 'com.atproto.repo.applyWrites#deleteResult' },
          ],
        }),
        { status: 200 },
      ),
    );

    const results = await applyWrites(did, [
      { action: 'create', collection: 'c.one', rkey: 'a', record: remark },
      { action: 'update', collection: 'c.two', rkey: 'b', record: remark },
      { action: 'delete', collection: 'c.three', rkey: 'c' },
    ]);

    expect(fetchHandler).toHaveBeenCalledOnce();
    const [path, init] = fetchHandler.mock.calls[0];
    expect(path).toBe('/xrpc/com.atproto.repo.applyWrites');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      repo: did,
      writes: [
        {
          $type: 'com.atproto.repo.applyWrites#create',
          collection: 'c.one',
          rkey: 'a',
          value: remark,
        },
        {
          $type: 'com.atproto.repo.applyWrites#update',
          collection: 'c.two',
          rkey: 'b',
          value: remark,
        },
        {
          $type: 'com.atproto.repo.applyWrites#delete',
          collection: 'c.three',
          rkey: 'c',
        },
      ],
    });
    expect(results).toEqual([
      { uri: `at://${did}/c.one/a`, cid: 'bafyone' },
      { uri: `at://${did}/c.two/b`, cid: 'bafytwo' },
      {},
    ]);
  });

  test('throws with the PDS error body when the call fails', async () => {
    fetchHandler.mockResolvedValue(
      new Response('{"error":"InternalServerError"}', { status: 500 }),
    );
    await expect(
      applyWrites(did, [{ action: 'delete', collection: 'c', rkey: 'a' }]),
    ).rejects.toThrow('InternalServerError');
  });

  test('turns a dead session into PdsSessionExpiredError', async () => {
    fetchHandler.mockRejectedValue(
      new Error('OAuth "invalid_grant" error: refresh token revoked'),
    );
    await expect(
      applyWrites(did, [{ action: 'delete', collection: 'c', rkey: 'a' }]),
    ).rejects.toBeInstanceOf(PdsSessionExpiredError);
  });

  test('refuses more writes than a PDS accepts in one call', async () => {
    const writes = Array.from({ length: 201 }, (_, i) => ({
      action: 'delete' as const,
      collection: 'c',
      rkey: `k${i}`,
    }));
    await expect(applyWrites(did, writes)).rejects.toThrow('200');
    expect(fetchHandler).not.toHaveBeenCalled();
  });

  test('with PDS_MOCK, returns each record its own URI and real CID without calling the PDS', async () => {
    process.env.PDS_MOCK = 'true';
    const results = await applyWrites(did, [
      { action: 'create', collection: 'c.one', rkey: 'a', record: remark },
      { action: 'delete', collection: 'c.two', rkey: 'b' },
    ]);
    expect(fetchHandler).not.toHaveBeenCalled();
    expect(results).toEqual([
      {
        uri: `at://${did}/c.one/a`,
        cid: expect.stringMatching(/^bafyrei/),
      },
      {},
    ]);
  });
});

describe('fetchBskyProfile', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('returns avatar, displayName, and description on success', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            avatar: 'https://example.com/avatar.jpg',
            displayName: 'Ken-ichi',
            description: 'Naturalist',
          }),
          { status: 200 },
        ),
      ),
    );

    const profile = await fetchBskyProfile('did:plc:test');

    expect(profile).toEqual({
      avatar: 'https://example.com/avatar.jpg',
      displayName: 'Ken-ichi',
      description: 'Naturalist',
    });
    vi.unstubAllGlobals();
  });

  // An account with no avatar, displayName, or description has nothing
  // resembling an app.bsky.actor.profile worth showing as a Bluesky profile,
  // so callers should treat it the same as no profile at all.
  test('returns null when avatar, displayName, and description are all absent', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify({}), { status: 200 })),
    );

    expect(await fetchBskyProfile('did:plc:test')).toBeNull();
    vi.unstubAllGlobals();
  });

  test('returns a profile when only description is set', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ description: 'Naturalist' }), {
          status: 200,
        }),
      ),
    );

    const profile = await fetchBskyProfile('did:plc:test');

    expect(profile).toEqual({
      avatar: null,
      displayName: null,
      description: 'Naturalist',
    });
    vi.unstubAllGlobals();
  });

  // Bluesky's getProfile returns displayName: "" (not an absent field) for an
  // account that never set one, e.g. {"displayName":"","avatar":"..."}. Only
  // nullish-coalescing that would leave callers rendering an empty heading.
  test('treats an empty-string displayName/description as absent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            avatar: 'https://example.com/avatar.jpg',
            displayName: '',
            description: '',
          }),
          { status: 200 },
        ),
      ),
    );

    const profile = await fetchBskyProfile('did:plc:test');

    expect(profile).toEqual({
      avatar: 'https://example.com/avatar.jpg',
      displayName: null,
      description: null,
    });
    vi.unstubAllGlobals();
  });

  // A non-ok response and a genuinely absent profile both return null, which
  // otherwise makes a rate limit or outage indistinguishable from "this
  // account has no Bluesky profile" -- both from the profile page and from
  // whoever is trying to debug why it's not showing up.
  test('returns null and logs a warning when the profile request fails', async () => {
    mockLog.warn.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('not found', { status: 404 })),
    );

    expect(await fetchBskyProfile('did:plc:test')).toBeNull();
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.objectContaining({ did: 'did:plc:test', status: 404 }),
      expect.any(String),
    );
    vi.unstubAllGlobals();
  });

  test('returns null and logs an error when the fetch throws', async () => {
    mockLog.error.mockClear();
    const err = new Error('network down');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(err));

    expect(await fetchBskyProfile('did:plc:test')).toBeNull();
    expect(mockLog.error).toHaveBeenCalledWith(
      expect.objectContaining({ did: 'did:plc:test', err }),
      expect.any(String),
    );
    vi.unstubAllGlobals();
  });
});

describe('fetchAvatarUrl', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test('returns just the avatar from the Bluesky profile', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            avatar: 'https://example.com/avatar.jpg',
            displayName: 'Ken-ichi',
          }),
          { status: 200 },
        ),
      ),
    );

    expect(await fetchAvatarUrl('did:plc:test')).toBe(
      'https://example.com/avatar.jpg',
    );
  });

  test('returns null when there is no avatar', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify({}), { status: 200 })),
    );

    expect(await fetchAvatarUrl('did:plc:test')).toBeNull();
  });
});

describe('PDS host checks', () => {
  const DID = 'did:web:example.com';

  function pdsAt(pds: string, addresses: string[] = []) {
    mockResolveAtprotoData.mockResolvedValue({ did: DID, pds, handle: 'h' });
    mockLookup.mockResolvedValue(
      addresses.map((address) => ({
        address,
        family: address.includes(':') ? 6 : 4,
      })),
    );
  }

  let mockFetch: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    mockResolveAtprotoData.mockReset();
    mockLookup.mockReset();
    mockFetch = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test.each([
    ['loopback', 'http://127.0.0.1:2583', ['127.0.0.1']],
    ['IPv6 loopback', 'http://[::1]:2583', ['::1']],
    ['private', 'https://pds.internal', ['10.0.0.5']],
    ['cloud metadata', 'http://169.254.169.254', ['169.254.169.254']],
    ['carrier-grade NAT', 'https://pds.tail', ['100.100.1.1']],
    ['IPv6 unique local', 'https://pds.v6', ['fd00::1']],
    ['IPv4-mapped loopback', 'https://pds.mapped', ['::ffff:127.0.0.1']],
    ['unspecified', 'http://0.0.0.0', ['0.0.0.0']],
    [
      'one private address of several',
      'https://pds.mixed',
      ['93.184.216.34', '192.168.1.2'],
    ],
  ])('fetchBlob refuses a %s PDS without fetching', async (_, pds, addrs) => {
    pdsAt(pds, addrs);
    await expect(fetchBlob(DID, 'bafy')).rejects.toBeInstanceOf(
      PdsHostRefusedError,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('fetchBlob refuses a PDS host that does not resolve', async () => {
    pdsAt('https://nowhere.example', []);
    await expect(fetchBlob(DID, 'bafy')).rejects.toBeInstanceOf(
      PdsHostRefusedError,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('fetchBlob fetches from a public PDS', async () => {
    pdsAt('https://pds.example.com', ['93.184.216.34', '2606:2800:220:1::1']);
    const resp = await fetchBlob(DID, 'bafy');
    expect(resp.ok).toBe(true);
    const url = new URL(String(mockFetch.mock.calls[0][0]));
    expect(url.origin).toBe('https://pds.example.com');
    expect(url.pathname).toBe('/xrpc/com.atproto.sync.getBlob');
  });

  test('fetchAtRecord refuses a private PDS', async () => {
    pdsAt('https://pds.internal', ['10.0.0.5']);
    await expect(
      fetchAtRecord(`at://${DID}/bio.cuanto.survey/abc`),
    ).rejects.toBeInstanceOf(PdsHostRefusedError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('listAtRecords refuses a private PDS', async () => {
    pdsAt('https://pds.internal', ['10.0.0.5']);
    await expect(
      listAtRecords(DID, 'bio.cuanto.survey'),
    ).rejects.toBeInstanceOf(PdsHostRefusedError);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
