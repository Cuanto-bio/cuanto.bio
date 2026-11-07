import { isHttpError } from '@sveltejs/kit';
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/server/pds', () => {
  class PdsSessionExpiredError extends Error {
    constructor() {
      super('PDS session expired');
    }
  }
  class PdsScopeInsufficientError extends PdsSessionExpiredError {}
  class PdsHostRefusedError extends Error {}
  return {
    uploadBlob: vi.fn(),
    fetchBlob: vi.fn(),
    PdsSessionExpiredError,
    PdsScopeInsufficientError,
    PdsHostRefusedError,
  };
});

vi.mock('$lib/server/db/media', () => ({
  isIndexedMediaBlob: vi.fn(),
}));

import { MEDIA_MAX_BYTES } from '$lib/media';
import { isIndexedMediaBlob } from '$lib/server/db/media';
import {
  fetchBlob,
  PdsHostRefusedError,
  PdsSessionExpiredError,
  uploadBlob,
} from '$lib/server/pds';
import { GET, POST } from './+server';

const DID = 'did:test:blobs-image';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBP = new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ');
const SVG = new TextEncoder().encode('<svg onload="alert(1)"></svg>');

function postRequest(body: BodyInit, contentType: string) {
  return new Request('http://localhost/api/blobs/image', {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body,
  });
}

async function call<T>(
  handler: (a: T) => Response | Promise<Response>,
  args: unknown,
) {
  try {
    return await handler(args as T);
  } catch (e) {
    if (isHttpError(e)) return new Response(null, { status: e.status });
    throw e;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isIndexedMediaBlob).mockResolvedValue(true);
  vi.mocked(uploadBlob).mockResolvedValue({
    $type: 'blob',
    ref: { $link: 'bafyfake' },
    mimeType: 'image/jpeg',
    size: JPEG.byteLength,
  });
});

describe('POST /api/blobs/image', () => {
  test('401 when signed out', async () => {
    const resp = await call(POST, {
      request: postRequest(JPEG, 'image/jpeg'),
      locals: {},
    });
    expect(resp.status).toBe(401);
  });

  test('uploads the bytes untouched, so EXIF survives', async () => {
    const resp = await call(POST, {
      request: postRequest(JPEG, 'image/jpeg'),
      locals: { did: DID },
    });
    expect(resp.status).toBe(200);
    const [, bytes, mime] = vi.mocked(uploadBlob).mock.calls[0];
    expect(bytes).toEqual(JPEG);
    expect(mime).toBe('image/jpeg');
  });

  test.each([
    ['image/png', PNG],
    ['image/webp', WEBP],
  ])('accepts %s', async (type, bytes) => {
    const resp = await call(POST, {
      request: postRequest(bytes, type),
      locals: { did: DID },
    });
    expect(resp.status).toBe(200);
  });

  test('422 for a type the media lexicon does not accept', async () => {
    const resp = await call(POST, {
      request: postRequest(SVG, 'image/svg+xml'),
      locals: { did: DID },
    });
    expect(resp.status).toBe(422);
  });

  test('422 when the bytes are not the declared image type', async () => {
    const resp = await call(POST, {
      request: postRequest(SVG, 'image/jpeg'),
      locals: { did: DID },
    });
    expect(resp.status).toBe(422);
  });

  test('413 over the lexicon limit', async () => {
    const big = new Uint8Array(10_000_001);
    big.set(JPEG);
    const resp = await call(POST, {
      request: postRequest(big, 'image/jpeg'),
      locals: { did: DID },
    });
    expect(resp.status).toBe(413);
  });

  test('reports a dead session', async () => {
    vi.mocked(uploadBlob).mockRejectedValue(new PdsSessionExpiredError());
    const resp = await call(POST, {
      request: postRequest(JPEG, 'image/jpeg'),
      locals: { did: DID },
    });
    expect(resp.status).toBe(401);
  });
});

describe('GET /api/blobs/image', () => {
  function get(query: string) {
    return call(GET, {
      url: new URL(`http://localhost/api/blobs/image?${query}`),
    });
  }

  test('serves the image with its sniffed type, signed out', async () => {
    vi.mocked(fetchBlob).mockResolvedValue(
      new Response(PNG, { headers: { 'Content-Type': 'text/html' } }),
    );
    const resp = await get(`did=${DID}&cid=bafy`);
    expect(resp.status).toBe(200);
    expect(resp.headers.get('Content-Type')).toBe('image/png');
    expect(resp.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(resp.headers.get('Cache-Control')).toContain('immutable');
  });

  test('refuses to serve a blob that is not an accepted image', async () => {
    vi.mocked(fetchBlob).mockResolvedValue(new Response(SVG));
    const resp = await get(`did=${DID}&cid=bafy`);
    expect(resp.status).toBe(415);
  });

  test('refuses a blob past the lexicon size limit', async () => {
    const oversized = new Uint8Array(MEDIA_MAX_BYTES + 1);
    oversized.set(PNG);
    vi.mocked(fetchBlob).mockResolvedValue(new Response(oversized));
    const resp = await get(`did=${DID}&cid=bafy`);
    expect(resp.status).toBe(415);
  });

  test('stops reading a body that runs past the limit', async () => {
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(MEDIA_MAX_BYTES).fill(0xff));
      },
    });
    vi.mocked(fetchBlob).mockResolvedValue(new Response(endless));
    const resp = await get(`did=${DID}&cid=bafy`);
    expect(resp.status).toBe(415);
    expect(pulls).toBeLessThan(5);
  });

  test('404 for a blob no indexed media record names, without fetching it', async () => {
    vi.mocked(isIndexedMediaBlob).mockResolvedValue(false);
    const resp = await get(`did=${DID}&cid=bafy`);
    expect(resp.status).toBe(404);
    expect(isIndexedMediaBlob).toHaveBeenCalledWith(DID, 'bafy');
    expect(fetchBlob).not.toHaveBeenCalled();
  });

  test('502 when the PDS host is refused', async () => {
    vi.mocked(fetchBlob).mockRejectedValue(
      new PdsHostRefusedError('http://127.0.0.1'),
    );
    const resp = await get(`did=${DID}&cid=bafy`);
    expect(resp.status).toBe(502);
  });

  test('422 without did or cid', async () => {
    expect((await get('cid=bafy')).status).toBe(422);
    expect((await get(`did=${DID}`)).status).toBe(422);
  });
});
