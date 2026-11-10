<script lang="ts">
import type { Snippet } from 'svelte';
import type { HTMLAttributes } from 'svelte/elements';
import { Root as AlertRoot } from '$lib/components/ui/alert';

// Other attributes (data-testid, id, role, ...) pass through to the root.
interface Props extends HTMLAttributes<HTMLDivElement> {
  level?: 'warning';
  children: Snippet;
}

const {
  level = undefined,
  class: className = '',
  children,
  ...restProps
}: Props = $props();

const levelClasses: Record<string, string> = {
  warning: 'border-primary bg-primary/10 text-primary-foreground',
};

const classes = $derived(
  [level && levelClasses[level], className].filter(Boolean).join(' '),
);
</script>

<AlertRoot {...restProps} class={classes}>
  {@render children()}
</AlertRoot>
