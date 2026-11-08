<script lang="ts">
import { getPendingPhoto } from '$lib/offline/db';
import type { DocumentPhoto } from '$lib/targetOccurrences';
import { cn } from '$lib/utils';

interface Props {
  photo: DocumentPhoto;
  class?: string;
}

let { photo, class: className = 'size-12' }: Props = $props();

// A photo in a draft has no URL yet, so show its stored bytes. That works
// offline, which a request to the server would not.
let objectUrl = $state<string | undefined>();

// Derived so the effect below follows the id alone. `photo` becomes a new object
// whenever the target's state is reassigned, which shouldn't reload the bytes,
// but a different id has to: this component outlives the photo in a preview that
// gets replaced. A published photo has no stored bytes, even before its URL is
// known.
const pendingId = $derived(photo.url || photo.ref ? undefined : photo.localId);

$effect(() => {
  const localId = pendingId;
  if (!localId) return;
  let url: string | undefined;
  let stale = false;
  getPendingPhoto(localId)
    .then((pending) => {
      if (!pending || stale) return;
      url = URL.createObjectURL(
        new Blob([pending.bytes], { type: pending.mimeType }),
      );
      objectUrl = url;
    })
    // Unreadable storage only costs the preview; the placeholder stays.
    .catch(() => {});
  return () => {
    stale = true;
    if (url) URL.revokeObjectURL(url);
    objectUrl = undefined;
  };
});

const src = $derived(photo.url ?? objectUrl);
</script>

{#if src}
  <img
    {src}
    alt={photo.alt ?? 'Photo of documented individuals'}
    class={cn('rounded object-cover', className)}
  />
{:else}
  <div class={cn('bg-muted rounded', className)}></div>
{/if}
