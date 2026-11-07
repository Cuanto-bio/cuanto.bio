import { error } from '@sveltejs/kit';
import { fetchBlob, PdsHostRefusedError } from '$lib/server/pds';

// Reads a response body, or returns null once it passes `maxBytes`. The blob
// proxies fetch from whatever PDS a DID names, so how much that server sends
// is up to whoever runs it. No record can hold a blob past its lexicon's limit.
export async function readCapped(resp: Response, maxBytes: number) {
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

// fetchBlob for the public blob proxies: a DID naming a PDS we refuse to
// contact is the upstream's fault, not ours, so it's a 502 rather than a 500.
export async function fetchBlobOrBadGateway(did: string, cid: string) {
  try {
    return await fetchBlob(did, cid);
  } catch (err) {
    if (err instanceof PdsHostRefusedError) throw error(502, 'Bad gateway');
    throw err;
  }
}
