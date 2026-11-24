import { assureAdminAuth } from '@atproto/tap';
import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import logger from '$lib/server/logger';
import { recheckAllOccurrenceTaxa } from '$lib/server/occurrence-taxon-check';
import type { RequestHandler } from './$types';

const log = logger.child({ component: 'admin-recheck-taxon-mismatches' });

// Flags targeted occurrences re-identified outside their target before the tap
// webhook checked taxa (https://tangled.org/cuanto.bio/cuanto.bio/issues/122).
// Runs in the background and returns immediately; the result is logged.
// Re-running is safe: a check flags or clears from the current index.
//
//   curl -X POST -H "Authorization: Basic $(echo -n admin:PASSWORD | base64)" \
//     https://HOST/api/admin/recheck-taxon-mismatches
export const POST: RequestHandler = async ({ request }) => {
  try {
    assureAdminAuth(
      env.TAP_ADMIN_PASSWORD,
      request.headers.get('Authorization') ?? '',
    );
  } catch {
    log.warn('unauthorized taxon recheck request');
    return json({ error: 'Unauthorized' }, { status: 401 });
  }

  void (async () => {
    try {
      const result = await recheckAllOccurrenceTaxa();
      log.info(result, 'taxon mismatch recheck complete');
    } catch (err) {
      log.error({ err }, 'taxon mismatch recheck aborted');
    }
  })();

  return json({ status: 'started' }, { status: 202 });
};
