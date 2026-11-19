<script lang="ts">
import { invalidateAll } from '$app/navigation';
import DetachedOccurrences from '$lib/components/DetachedOccurrences.svelte';
import OrphanedOccurrences from '$lib/components/OrphanedOccurrences.svelte';
import SurveyDetail from '$lib/components/SurveyDetail.svelte';
import TaxonMismatches from '$lib/components/TaxonMismatches.svelte';
import { type CachedSurvey, cacheSurvey } from '$lib/offline/db';

let { data } = $props();

const taxonMismatches = $derived(
  data.survey.occurrences.filter(
    (
      o,
    ): o is typeof o & { taxonMismatch: NonNullable<typeof o.taxonMismatch> } =>
      !!o.taxonMismatch,
  ),
);

async function refreshSurvey() {
  const res = await fetch(
    `/api/surveys/${data.survey.handle}/${data.survey.rkey}`,
  );
  if (res.ok) {
    const fresh = (await res.json()) as CachedSurvey;
    await cacheSurvey(fresh);
    await invalidateAll();
  }
}
</script>

{#if data.isOwner && data.survey.detachedOccurrences?.length}
  <DetachedOccurrences
    occurrences={data.survey.detachedOccurrences}
    targets={data.protocol.targets}
    onSuccess={refreshSurvey}
  />
{/if}
{#if data.isOwner}
  <TaxonMismatches
    occurrences={taxonMismatches}
    targets={data.protocol.targets}
    onSuccess={refreshSurvey}
  />
{/if}
<SurveyDetail
  survey={data.survey}
  protocol={data.protocol}
  editable={data.isOwner}
/>
{#if data.isOwner}
  <div>
    <OrphanedOccurrences
      occurrences={data.survey.occurrences}
      targets={data.protocol.targets}
      onSuccess={refreshSurvey}
    />
  </div>
{/if}
