<script lang="ts">
// Shown to a survey's owner: occurrences whose accepted taxon was changed
// outside cuanto so it no longer fits the target they count toward, with ways
// to resolve each (https://tangled.org/cuanto.bio/cuanto.bio/issues/122).
// They still count while flagged; nothing changes until the owner acts.
import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
import { parseAtUri } from '$lib/atUri';
import * as Alert from '$lib/components/alert';
import Taxon from '$lib/components/Taxon.svelte';
import { Badge } from '$lib/components/ui/badge';
import * as Button from '$lib/components/ui/button';
import * as Dialog from '$lib/components/ui/dialog';
import { detachedOccurrenceTaxon } from '$lib/detachedOccurrences';
import type { Occurrence, Target } from '$lib/offline/db';
import { targetLabel } from '$lib/targets.svelte';
import {
  type TaxonMismatchOptions,
  taxonMismatchSummary,
} from '$lib/taxonMismatches';

type Flagged = Occurrence & {
  taxonMismatch: NonNullable<Occurrence['taxonMismatch']>;
};

interface Props {
  occurrences: Flagged[];
  targets: Target[];
  onSuccess: () => Promise<void>;
}

let { occurrences, targets, onSuccess }: Props = $props();

let resolving = $state<Flagged | null>(null);
let options = $state<TaxonMismatchOptions | null>(null);
let loadError = $state('');
let busy = $state(false);
let actError = $state('');
// Which open() is current, so options loaded for one the owner has since
// closed or switched from aren't shown for (and acted on as) another.
let openCount = 0;

function endpoint(occ: Occurrence) {
  return `/api/occurrences/${parseAtUri(occ.atUri).rkey}/taxon-mismatch`;
}

function targetName(protocolTargetUri: string | undefined) {
  const target = targets.find((t) => t.atUri === protocolTargetUri);
  return target ? targetLabel(target.record.scope) : 'another target';
}

async function open(occ: Flagged) {
  const current = ++openCount;
  resolving = occ;
  options = null;
  loadError = '';
  actError = '';
  try {
    const res = await fetch(endpoint(occ));
    if (!res.ok) throw new Error(await res.text());
    const loaded: TaxonMismatchOptions = await res.json();
    if (current === openCount) options = loaded;
  } catch (e) {
    if (current === openCount) loadError = String(e);
  }
}

async function act(body: {
  action: string;
  identificationUri?: string;
  surveyTargetUri?: string;
}) {
  if (!resolving) return;
  busy = true;
  actError = '';
  try {
    const res = await fetch(endpoint(resolving), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await res.text());
    resolving = null;
    await onSuccess();
  } catch (e) {
    actError = String(e);
  } finally {
    busy = false;
  }
}
</script>

{#snippet occurrenceName(occ: Occurrence)}
  {@const name = detachedOccurrenceTaxon(occ, targets)}
  {#if name.taxon}
    <Taxon taxon={name.taxon} />
  {:else}
    {name.verbatimTargetScope ?? 'Unknown target'}
  {/if}
{/snippet}

{#if occurrences.length > 0}
  <Alert.Root class="mb-6" data-testid="taxon-mismatches" level="warning">
    <TriangleAlert />
    <Alert.Title>
      {occurrences.length === 1
        ? "1 occurrence's taxon no longer fits its target"
        : `${occurrences.length} occurrences' taxa no longer fit their targets`}
    </Alert.Title>
    <Alert.Description>
      <p>
        They were changed outside cuanto and still count toward their targets here. Resolve each
        to say what it should count as.
      </p>
      <ul class="mt-2 flex w-full flex-col gap-3">
        {#each occurrences as occ (occ.atUri)}
          <li class="rounded border px-3 py-2 bg-background" data-testid="taxon-mismatch">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-foreground text-sm font-medium">
                {@render occurrenceName(occ)}
              </span>
              <span class="font-mono text-sm">{occ.record.organismQuantity ?? 0}</span>
            </div>
            <div class="mt-1 flex flex-wrap items-center gap-2 text-xs">
              <Badge variant="secondary">Taxon changed outside cuanto</Badge>
              <span>
                {taxonMismatchSummary(occ.taxonMismatch.reason)} on
                {new Date(occ.taxonMismatch.detectedAt).toLocaleDateString()}
              </span>
            </div>
            <div class="mt-2">
              <Button.Root size="sm" onclick={() => open(occ)}>Resolve</Button.Root>
            </div>
          </li>
        {/each}
      </ul>
    </Alert.Description>
  </Alert.Root>
{/if}

<Dialog.Root
  open={resolving !== null}
  onOpenChange={(o) => {
    if (!o) resolving = null;
  }}
>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>What should this occurrence count as?</Dialog.Title>
      <Dialog.Description>
        {#if resolving}
          {taxonMismatchSummary(resolving.taxonMismatch.reason)}. Choosing an option updates the
          record in your account.
        {/if}
      </Dialog.Description>
    </Dialog.Header>
    {#if loadError}
      <p class="text-destructive text-sm">{loadError}</p>
    {:else if !options}
      <p class="text-muted-foreground text-sm">Loading options…</p>
    {:else}
      <div class="flex flex-col gap-4 text-sm">
        {#if options.original || options.candidates.length > 0}
          <section class="flex flex-col gap-2">
            <h3 class="font-medium">Keep counting it toward a target</h3>
            {#if options.original}
              <Button.Root
                variant="outline"
                disabled={busy}
                onclick={() => act({ action: 'relink-original' })}
              >
                Relink to {options.original.scientificName ?? 'its original taxon'}
              </Button.Root>
            {/if}
            {#each options.candidates as candidate (candidate.identificationUri)}
              {#each candidate.targets as t (t.surveyTargetUri)}
                <Button.Root
                  variant="outline"
                  class="h-auto whitespace-normal text-left"
                  disabled={busy}
                  onclick={() =>
                    act({
                      action: 'relink-identification',
                      identificationUri: candidate.identificationUri,
                      surveyTargetUri: t.surveyTargetUri,
                    })}
                >
                  Count as {candidate.scientificName} toward {targetName(t.protocolTargetUri)}
                </Button.Root>
              {/each}
            {/each}
          </section>
        {/if}
        {#if options.identifications.length > 0}
          <section class="flex flex-col gap-2">
            <h3 class="font-medium">Make it incidental</h3>
            {#each options.identifications as ident (ident.identificationUri)}
              <Button.Root
                variant="outline"
                class="h-auto whitespace-normal text-left"
                disabled={busy}
                onclick={() =>
                  act({
                    action: 'make-incidental',
                    identificationUri: ident.identificationUri,
                  })}
              >
                Make incidental as {ident.scientificName}
              </Button.Root>
            {/each}
          </section>
        {/if}
        <section class="flex flex-wrap gap-2">
          <Button.Root
            variant="destructive"
            disabled={busy}
            onclick={() => act({ action: 'remove-from-survey' })}
          >
            Remove from survey
          </Button.Root>
          {#if options.canKeep}
            <Button.Root
              variant="secondary"
              disabled={busy}
              onclick={() => act({ action: 'keep' })}
            >
              Keep as is
            </Button.Root>
          {/if}
        </section>
        {#if actError}
          <p class="text-destructive text-xs">{actError}</p>
        {/if}
      </div>
    {/if}
  </Dialog.Content>
</Dialog.Root>
