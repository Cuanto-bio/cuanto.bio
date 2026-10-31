import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/public';

// This instance's analytics config, for src/lib/analytics.ts. Served from here
// rather than read client-side because importing $env/dynamic/public in client
// code makes the prerendered /app shell import /_app/env.js before it can boot,
// which puts a network request on the offline boot path.
export function GET() {
  const scriptUrl = env.PUBLIC_UMAMI_SCRIPT_URL;
  const websiteId = env.PUBLIC_UMAMI_WEBSITE_ID;
  const headers = { 'Cache-Control': 'public, max-age=3600' };
  if (!scriptUrl || !websiteId) {
    return new Response(null, { status: 204, headers });
  }
  return json({ scriptUrl, websiteId }, { headers });
}
