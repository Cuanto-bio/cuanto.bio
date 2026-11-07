import { error, json } from '@sveltejs/kit';
import { isGpxDocument } from '$lib/gpx';
import { fetchBlobOrBadGateway, readCapped } from '$lib/server/blob-proxy';
import { isIndexedTrackBlob } from '$lib/server/db/surveys';
import { type BlobRefResponse, uploadBlob } from '$lib/server/pds';
import { pdsAuthErrorResponse } from '$lib/server/pds-error-response';
import type { RequestHandler } from './$types';

const GPX_CONTENT_TYPE = 'application/gpx+xml';
const MAX_BYTES = 10_000_000; // ~10 MB, the survey lexicon's track.gpx maxSize

// The text of a GPX body, or null if it isn't UTF-8 shaped like a GPX file.
function gpxText(body: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return null;
  }
  return isGpxDocument(text) ? text : null;
}

export const GET: RequestHandler = async ({ url }) => {
  const did = url.searchParams.get('did');
  const cid = url.searchParams.get('cid');
  if (!did) throw error(422, 'did query parameter is required');
  if (!cid) throw error(422, 'cid query parameter is required');

  // Only tracks the app has indexed. Otherwise anyone could serve any file
  // from our domain, and have us fetch from whatever PDS a DID names.
  if (!(await isIndexedTrackBlob(did, cid))) throw error(404, 'Not found');

  const resp = await fetchBlobOrBadGateway(did, cid);
  if (!resp.ok) {
    throw error(resp.status, `PDS blob fetch failed: ${resp.status}`);
  }
  const body = await readCapped(resp, MAX_BYTES);
  const text = body && gpxText(body);
  if (!text) throw error(415, 'Blob is not a GPX file');
  return new Response(text, {
    status: 200,
    headers: {
      'Content-Type': GPX_CONTENT_TYPE,
      // Browsers can render +xml types as documents, and XML can carry script
      // (the XHTML namespace), so never sniff it, render it, or run it.
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'attachment',
      'Content-Security-Policy': 'sandbox',
      // Blob refs are content-addressed (CID), so the bytes never change.
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  });
};

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.did) return json({ error: 'Unauthorized' }, { status: 401 });

  const contentType = request.headers.get('content-type')?.split(';')[0].trim();
  if (contentType !== GPX_CONTENT_TYPE) {
    throw error(422, `Content-Type must be ${GPX_CONTENT_TYPE}`);
  }

  const buf = await request.arrayBuffer();
  if (buf.byteLength === 0) throw error(422, 'Empty body');
  if (buf.byteLength > MAX_BYTES) {
    throw error(413, `GPX exceeds ${MAX_BYTES} bytes`);
  }

  try {
    const blob: BlobRefResponse = await uploadBlob(
      locals.did,
      new Uint8Array(buf),
      GPX_CONTENT_TYPE,
    );
    return json({ blob });
  } catch (err) {
    // A dead session and a live-but-under-scoped one need different UI copy.
    const authResp = pdsAuthErrorResponse(err);
    if (authResp) return authResp;
    throw err;
  }
};
