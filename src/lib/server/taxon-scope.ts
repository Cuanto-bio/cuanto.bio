// Whether a taxon falls within a survey target's taxon, checked against iNat's
// taxonomy (https://tangled.org/cuanto.bio/cuanto.bio/issues/122). Targets are
// iNat taxa; an occurrence's or identification's taxon can also be a GBIF one
// (e.g. when changed via observ.ing), which is matched to an iNat taxon by name.
import logger from '$lib/logger';
import { inatTaxonNumber } from '$lib/targets.svelte';
import { fetchWithRetry } from './fetch-with-retry';
import { inatFetch } from './inat';
import { searchTaxaIncludingInactive } from './inat-taxa';

const log = logger.child({ component: 'taxon-scope' });

// A lookup runs during ingest, so it gives up rather than hold up the webhook.
const TIMEOUT_MS = 15_000;

// iNat's kingdoms have fixed ids, so a candidate's kingdom can be read off the
// ancestor_ids its search result already carries (verified 2026-11-11).
const INAT_KINGDOM_IDS: Record<string, number> = {
  animalia: 1,
  plantae: 47126,
  fungi: 47170,
  protozoa: 47686,
  chromista: 48222,
  bacteria: 67333,
  viruses: 131236,
  archaea: 151817,
};

const GBIF_TAXON_URL = /^https:\/\/www\.gbif\.org\/species\/(\d+)$/;

export interface TaxonToResolve {
  taxonID: string;
  // From the identification naming the taxon; only needed for a GBIF taxonID.
  scientificName?: string;
  taxonRank?: string;
  kingdom?: string;
}

async function gbifKingdom(
  gbifId: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const resp = await fetchWithRetry(
    `https://api.gbif.org/v1/species/${gbifId}`,
    { signal },
  );
  if (!resp.ok) return undefined;
  const data = (await resp.json()) as { kingdom?: string };
  return data.kingdom;
}

/**
 * The single active iNat taxon with the name, rank and kingdom of a taxon
 * from another source, or null if there isn't exactly one. Name and rank alone
 * can match homonyms in different kingdoms.
 */
async function matchInatTaxon(
  { scientificName, taxonRank, kingdom }: TaxonToResolve,
  gbifId: string,
  signal: AbortSignal,
): Promise<number[] | null> {
  if (!scientificName || !taxonRank) return null;
  const kingdomName =
    kingdom ??
    (await gbifKingdom(gbifId, signal).catch((err) => {
      log.warn({ err, gbifId }, 'GBIF species lookup failed');
      return undefined;
    }));
  const kingdomId = kingdomName
    ? INAT_KINGDOM_IDS[kingdomName.toLowerCase()]
    : undefined;
  const params = new URLSearchParams({
    q: scientificName,
    rank: taxonRank.toLowerCase(),
    is_active: 'true',
    per_page: '30',
    fields: 'id,name,rank,ancestor_ids',
  });
  const resp = await inatFetch(`/v2/taxa?${params}`, { signal });
  if (!resp.ok) throw new Error(`iNat taxa search failed with ${resp.status}`);
  const { results } = (await resp.json()) as {
    results: {
      id: number;
      name: string;
      rank: string;
      ancestor_ids?: number[];
    }[];
  };
  // q matches loosely (prefixes, other names), so keep exact matches only.
  const matches = results.filter(
    (t) =>
      t.name.toLowerCase() === scientificName.toLowerCase() &&
      t.rank === taxonRank.toLowerCase() &&
      (kingdomId === undefined || t.ancestor_ids?.includes(kingdomId)),
  );
  return matches.length === 1 ? (matches[0].ancestor_ids ?? null) : null;
}

/**
 * The iNat ancestor_ids of a taxon, which include the taxon itself, or null if
 * it can't be resolved to exactly one iNat taxon, or a lookup fails.
 *
 * When INAT_MOCK=true, an iNat taxon is its own only ancestor and nothing else
 * resolves, so integration tests see exact matches only. See
 * fetchInatClassifications for why iNat can't be mocked any other way.
 */
export async function resolveInatAncestry(
  taxon: TaxonToResolve,
): Promise<number[] | null> {
  const inatId = inatTaxonNumber(taxon.taxonID);
  if (process.env.INAT_MOCK === 'true') return inatId ? [inatId] : null;
  const gbifId = GBIF_TAXON_URL.exec(taxon.taxonID)?.[1];
  if (!inatId && !gbifId) return null;
  if (gbifId && (!taxon.scientificName || !taxon.taxonRank)) return null;

  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    if (inatId) {
      const [found] = await searchTaxaIncludingInactive<{
        id: number;
        ancestor_ids?: number[];
      }>([inatId], 'id,ancestor_ids', signal);
      return found?.ancestor_ids ?? null;
    }
    return await matchInatTaxon(taxon, gbifId as string, signal);
  } catch (err) {
    log.warn({ err, taxonID: taxon.taxonID }, 'taxon lookup failed');
    return null;
  }
}

/**
 * True if a taxon is the target's taxon or within it. False if it isn't, or
 * if that can't be told: the lookup failed, or the target isn't an iNat taxon.
 */
export async function isWithinTarget(
  taxon: TaxonToResolve,
  targetTaxonID: string,
): Promise<boolean> {
  if (taxon.taxonID === targetTaxonID) return true;
  const targetInatId = inatTaxonNumber(targetTaxonID);
  if (!targetInatId) return false;
  const ancestry = await resolveInatAncestry(taxon);
  return ancestry?.includes(targetInatId) ?? false;
}
