<script lang="ts">
// Shown to a survey's owner: occurrences edited outside cuanto so they no
// longer belong to this survey, with ways to put them back or let them go
// (https://tangled.org/cuanto.bio/cuanto.bio/issues/121).
import LinkIcon from '@lucide/svelte/icons/link';
import Trash2Icon from '@lucide/svelte/icons/trash-2';
import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
import { parseAtUri } from '$lib/atUri';
import * as Alert from '$lib/components/alert';
import Taxon from '$lib/components/Taxon.svelte';
import * as AlertDialog from '$lib/components/ui/alert-dialog';
import { Badge } from '$lib/components/ui/badge';
import * as Button from '$lib/components/ui/button';
import {
  detachedOccurrenceTaxon,
  detachmentSummary,
} from '$lib/detachedOccurrences';
import type { DetachedOccurrence, Target } from '$lib/offline/db';

interface Props {
  occurrences: DetachedOccurrence[];
  targets: Target[];
  onSuccess: () => Promise<void>;
}

let { occurrences, targets, onSuccess }: Props = $props();

let busy = $state<Record<string, boolean>>({});
let error = $state<Record<string, string>>({});

async function act(
  occ: DetachedOccurrence,
  action: 'reattach' | 'remove-from-survey',
) {
  const k = occ.atUri;
  busy[k] = true;
  error[k] = '';
  try {
    const res = await fetch(`/api/occurrences/${parseAtUri(occ.atUri).rkey}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    if (!res.ok) throw new Error(await res.text());
    await onSuccess();
  } catch (e) {
    error[k] = String(e);
  } finally {
    busy[k] = false;
  }
}
</script>

{#snippet occurrenceName(occ: DetachedOccurrence)}
  {@const name = detachedOccurrenceTaxon(occ, targets)}
  {#if name.taxon}
    <Taxon taxon={name.taxon} />
  {:else}
    {name.verbatimTargetScope ?? 'Unknown taxon'}
  {/if}
{/snippet}

{#if occurrences.length > 0}
  <Alert.Root class="mb-6" data-testid="detached-occurrences" level="warning">
    <TriangleAlert />
    <Alert.Title>
      {occurrences.length === 1
        ? '1 occurrence no longer points to this survey'
        : `${occurrences.length} occurrences no longer point to this survey`}
    </Alert.Title>
    <Alert.Description>
      <p>
        They were changed outside cuanto and aren't counted here. Re-link one to put it back in
        this survey, or remove it to stop seeing it here.
      </p>
      <ul class="mt-2 flex w-full flex-col gap-3">
        {#each occurrences as occ (occ.atUri)}
          {@const k = occ.atUri}
          <li class="rounded border px-3 py-2 bg-background" data-testid="detached-occurrence">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-foreground text-sm font-medium">
                {@render occurrenceName(occ)}
              </span>
              <span class="font-mono text-sm">{occ.record.organismQuantity ?? 0}</span>
            </div>
            <div class="mt-1 flex flex-wrap items-center gap-2 text-xs">
              <Badge variant="secondary">Changed outside cuanto</Badge>
              <span>
                {detachmentSummary(occ.detachment.reason)} on
                {new Date(occ.detachment.detectedAt).toLocaleDateString()}
              </span>
            </div>
            {#if error[k]}
              <p class="text-destructive mt-2 text-xs">{error[k]}</p>
            {/if}
            <div class="mt-2 flex flex-wrap gap-2">
              <Button.Root
                size="sm"
                disabled={busy[k]}
                onclick={() => act(occ, 'reattach')}
              >
                <LinkIcon />
                Re-link
              </Button.Root>
              <AlertDialog.Root>
                <AlertDialog.Trigger>
                  {#snippet child({ props })}
                    <Button.Root
                      size="sm"
                      variant="destructive"
                      disabled={busy[k]} {...props}
                    >
                      <Trash2Icon />
                      Remove from survey
                    </Button.Root>
                  {/snippet}
                </AlertDialog.Trigger>
                <AlertDialog.Content>
                  <AlertDialog.Header>
                    <AlertDialog.Title>Remove from this survey?</AlertDialog.Title>
                    <AlertDialog.Description>
                      cuanto will stop showing this occurrence here. The record itself stays as
                      it is in your account.
                    </AlertDialog.Description>
                  </AlertDialog.Header>
                  <AlertDialog.Footer>
                    <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
                    <AlertDialog.Action onclick={() => act(occ, 'remove-from-survey')}>
                      Remove
                    </AlertDialog.Action>
                  </AlertDialog.Footer>
                </AlertDialog.Content>
              </AlertDialog.Root>
            </div>
          </li>
        {/each}
      </ul>
    </Alert.Description>
  </Alert.Root>
{/if}
