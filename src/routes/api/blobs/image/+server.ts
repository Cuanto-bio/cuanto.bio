import { error, json } from '@sveltejs/kit';
import { MEDIA_MAX_BYTES, MEDIA_MIME_TYPES, sniffImageType } from '$lib/media';
import { isIndexedMediaBlob } from '$lib/server/db/media';
import { type BlobRefResponse, fetchBlob, uploadBlob } from '$lib/server/pds';
import { pdsAuthErrorResponse } from '$lib/server/pds-error-response';
import type { RequestHandler } from './$types';

// Reads a response body, or returns null once it passes `maxBytes`. Anyone can
// ask for any DID here and a DID names its own PDS, so how much that server
// sends is up to whoever runs it. No media record can hold more than the limit.
async function readCapped(resp: Response, maxBytes: number) {
  if (!resp.body) return null;
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let read = await reader.read();
  while (!read.done) {
    size += read.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(read.value);
    read = await reader.read();
  }
  return Buffer.concat(chunks);
}

export const GET: RequestHandler = async ({ url }) => {
  const did = url.searchParams.get('did');
  const cid = url.searchParams.get('cid');
  if (!did) throw error(422, 'did query parameter is required');
  if (!cid) throw error(422, 'cid query parameter is required');
  // Only photos the app has indexed. Otherwise anyone could serve any image
  // from our domain, and have us fetch from whatever PDS a DID names.
  if (!(await isIndexedMediaBlob(did, cid))) throw error(404, 'Not found');

  const resp = await fetchBlob(did, cid);
  if (!resp.ok) {
    throw error(resp.status, `PDS blob fetch failed: ${resp.status}`);
  }
  const body = await readCapped(resp, MEDIA_MAX_BYTES);
  const contentType = body && sniffImageType(body);
  if (!body || !contentType) throw error(415, 'Blob is not an accepted image');
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
      // Blob refs are content-addressed (CID), so the bytes never change.
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  });
};

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.did) return json({ error: 'Unauthorized' }, { status: 401 });

  const contentType = request.headers.get('content-type')?.split(';')[0].trim();
  if (!contentType || !MEDIA_MIME_TYPES.includes(contentType)) {
    throw error(422, 'Content-Type must be a JPEG, PNG or WebP image');
  }

  const buf = await request.arrayBuffer();
  if (buf.byteLength === 0) throw error(422, 'Empty body');
  if (buf.byteLength > MEDIA_MAX_BYTES) {
    throw error(413, `Image exceeds ${MEDIA_MAX_BYTES} bytes`);
  }
  // Passed on byte for byte: a follow-up reads eventDate and coordinates from
  // the photo's EXIF, so nothing here may strip or re-encode it.
  const bytes = new Uint8Array(buf);
  if (sniffImageType(bytes) !== contentType) {
    throw error(422, `Body is not a ${contentType} image`);
  }

  try {
    const blob: BlobRefResponse = await uploadBlob(
      locals.did,
      bytes,
      contentType,
    );
    return json({ blob });
  } catch (err) {
    // A dead session and a live-but-under-scoped one need different UI copy.
    const authResp = pdsAuthErrorResponse(err);
    if (authResp) return authResp;
    throw err;
  }
};
