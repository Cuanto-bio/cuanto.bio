<script lang="ts" generics="T">
import ArrowLeft from '@lucide/svelte/icons/arrow-left';
import LoaderCircle from '@lucide/svelte/icons/loader-circle';
import { type Snippet, untrack } from 'svelte';
import type { HTMLInputAttributes } from 'svelte/elements';
import { Button } from '$lib/components/ui/button';
import { Input } from '$lib/components/ui/input';
import { IsMobile } from '$lib/hooks/is-mobile.svelte';

type Props = Omit<HTMLInputAttributes, 'value' | 'onselect'> & {
  value?: string;
  items: T[];
  onselect: (item: T) => void;
  item: Snippet<[T, boolean]>;
  portalTarget?: HTMLElement;
  loading?: boolean;
  ref?: HTMLInputElement | null;
  /** On phones, expand into a full-screen search instead of a popover */
  fullScreenOnMobile?: boolean;
};

let {
  value = $bindable(''),
  items,
  onselect,
  item,
  portalTarget,
  loading = false,
  ref = $bindable(null),
  fullScreenOnMobile = false,
  class: className,
  ...inputProps
}: Props = $props();

let activeIndex = $state(-1);
let showDropdown = $state(false);
let dropdownStyle = $state('');
let fullScreenStyle = $state('');
let searching = $state(false);
// A prefilled value (e.g. editing a saved record) searches on mount; only pop
// results up once the user has typed something themselves. Comparing against
// the mounted value also catches typing that lands before hydration, which
// syncs into `value` without an input event.
const mountedValue = untrack(() => value);
let edited = $state(false);
const typed = $derived(edited || value !== mountedValue);
let fixedOrigin = $state<HTMLElement | null>(null);

const isMobile = new IsMobile();
// On phones the input itself expands to fill the screen rather than moving to a
// new one, so it keeps focus and the keyboard stays open. It lives in the same
// DOM position, which also keeps it inside any focus trap around it.
const fullScreen = $derived(
  fullScreenOnMobile && searching && isMobile.current,
);

$effect(() => {
  // Results that land after the input lost focus (e.g. the search was closed
  // mid-request) would otherwise pop up under a field nobody is using
  if (items.length > 0 && typed && document.activeElement === ref) {
    updateDropdownPosition();
    showDropdown = true;
    activeIndex = -1;
  } else {
    showDropdown = false;
  }
});

function portal(node: HTMLElement) {
  (portalTarget ?? document.body).appendChild(node);
  return {
    destroy() {
      node.remove();
    },
  };
}

$effect(() => {
  if (!showDropdown && !fullScreen) return;
  // Lifting the input out of its container can resize that container, so
  // measure after the DOM has settled
  if (fullScreen) updateDropdownPosition();
  const viewport = window.visualViewport;
  window.addEventListener('resize', updateDropdownPosition);
  viewport?.addEventListener('resize', updateDropdownPosition);
  viewport?.addEventListener('scroll', updateDropdownPosition);
  return () => {
    window.removeEventListener('resize', updateDropdownPosition);
    viewport?.removeEventListener('resize', updateDropdownPosition);
    viewport?.removeEventListener('scroll', updateDropdownPosition);
  };
});

function updateDropdownPosition() {
  if (!ref) return;
  const rect = ref.getBoundingClientRect();
  // window.innerHeight ignores the on-screen keyboard; visualViewport does not
  const visibleTop = window.visualViewport?.offsetTop ?? 0;
  const visibleHeight = window.visualViewport?.height ?? window.innerHeight;
  const visibleBottom = visibleTop + visibleHeight;
  // A transformed ancestor (e.g. a sheet) re-anchors position: fixed to itself
  const origin = fixedOrigin?.getBoundingClientRect();
  // Cover the whole layout viewport so nothing behind shows while the keyboard
  // animates, and pad the content into the part the keyboard leaves visible.
  // Being fixed, this escapes .mobile-main's safe-area padding, so edge-to-edge
  // (viewport-fit=cover) it needs its own to stay clear of the status bar and
  // gesture bar.
  const keyboardHeight = Math.max(window.innerHeight - visibleBottom, 0);
  fullScreenStyle = [
    `top: ${-(origin?.top ?? 0)}px`,
    `left: ${-(origin?.left ?? 0)}px`,
    `width: ${window.innerWidth}px`,
    `height: ${window.innerHeight}px`,
    `padding-top: calc(${visibleTop}px + env(safe-area-inset-top, 0px))`,
    `padding-bottom: max(${keyboardHeight}px, env(safe-area-inset-bottom, 0px))`,
    'padding-left: env(safe-area-inset-left, 0px)',
    'padding-right: env(safe-area-inset-right, 0px)',
  ].join('; ');
  const spaceBelow = visibleBottom - rect.bottom;
  const spaceAbove = rect.top - visibleTop;
  const placeAbove = spaceBelow < 160 && spaceAbove > spaceBelow;
  const space = placeAbove ? spaceAbove : spaceBelow;
  const maxHeight = `max-height: ${Math.max(space - 8, 0)}px`;
  if (portalTarget) {
    const targetRect = portalTarget.getBoundingClientRect();
    const left = `left: ${rect.left - targetRect.left + portalTarget.scrollLeft}px`;
    const width = `width: ${rect.width}px`;
    const position = placeAbove
      ? `bottom: ${targetRect.bottom - rect.top + 4}px`
      : `top: ${rect.bottom - targetRect.top + portalTarget.scrollTop + 4}px`;
    dropdownStyle = [
      'position: absolute',
      position,
      left,
      width,
      maxHeight,
    ].join('; ');
  } else {
    const position = placeAbove
      ? `bottom: ${window.innerHeight - rect.top + 4}px`
      : `top: ${rect.bottom + 4}px`;
    dropdownStyle = [
      'position: fixed',
      position,
      `left: ${rect.left}px`,
      `width: ${rect.width}px`,
      maxHeight,
    ].join('; ');
  }
}

function select(suggestion: T) {
  onselect(suggestion);
  showDropdown = false;
  activeIndex = -1;
  closeFullScreen();
}

function openFullScreen() {
  searching = true;
}

function handleInput() {
  edited = true;
  openFullScreen();
}

function closeFullScreen() {
  const wasFullScreen = fullScreen;
  // Reset on wider screens too, or narrowing to a phone layout later would
  // open the search unprompted
  searching = false;
  if (!wasFullScreen) return;
  // The input may already have blurred while full screen (e.g. dismissing the
  // keyboard), when handleBlur leaves the list alone, so the popover would
  // otherwise reappear
  showDropdown = false;
  activeIndex = -1;
  ref?.blur();
}

function preventFocus(e: MouseEvent) {
  // A focused Back button gets removed on close, and a surrounding focus trap
  // (e.g. a sheet) then refocuses the input, undoing the blur in
  // closeFullScreen and reopening the keyboard
  e.preventDefault();
}

function handleKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && (fullScreen || showDropdown)) {
    // Close the search, not a sheet or dialog around it
    e.stopPropagation();
    closeFullScreen();
  }
  if (!showDropdown) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    activeIndex = Math.min(activeIndex + 1, items.length - 1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    activeIndex = Math.max(activeIndex - 1, -1);
  } else if (e.key === 'Enter' && activeIndex >= 0) {
    e.preventDefault();
    select(items[activeIndex]);
  } else if (e.key === 'Escape') {
    showDropdown = false;
    activeIndex = -1;
  }
}

function handleListMousedown(e: MouseEvent) {
  // A press on the scrollbar targets the list itself. Keep focus in the input
  // so handleBlur doesn't close the list mid-scroll.
  if (e.target === e.currentTarget) e.preventDefault();
}

function handleBlur() {
  // Dismissing the keyboard shouldn't dismiss the results it was covering
  if (fullScreen) return;
  searching = false;
  // Delay so mousedown on a suggestion fires before the dropdown hides
  setTimeout(() => {
    showDropdown = false;
    activeIndex = -1;
  }, 150);
}
</script>

{#snippet rows()}
  {#each items as suggestion, i}
    <li>
      <button
        type="button"
        class="flex w-full justify-start items-center gap-2 px-3 py-2 text-sm hover:bg-accent {fullScreen ? 'min-h-11' : ''} {i === activeIndex ? 'bg-accent' : ''}"
        onmousedown={() => select(suggestion)}
      >
        {@render item(suggestion, i === activeIndex)}
      </button>
    </li>
  {/each}
{/snippet}

<div bind:this={fixedOrigin} class="fixed top-0 left-0" aria-hidden="true"></div>
<div
  data-autocomplete-fullscreen={fullScreen ? '' : undefined}
  class={fullScreen ? 'bg-background fixed z-50 flex flex-col' : ''}
  style={fullScreen ? fullScreenStyle : undefined}
>
  <div class={fullScreen ? 'flex items-center gap-1 border-b p-2' : ''}>
    {#if fullScreen}
      <Button
        variant="ghost"
        size="icon"
        aria-label="Close search"
        onmousedown={preventFocus}
        onclick={closeFullScreen}
      >
        <ArrowLeft />
      </Button>
    {/if}
    <div class="relative flex-1">
      <Input
        bind:ref
        bind:value
        class="{loading ? 'pr-8' : ''} {className ?? ''}"
        {...(inputProps as any)}
        onclick={openFullScreen}
        oninput={handleInput}
        onkeydown={handleKeydown}
        onblur={handleBlur}
      />
      {#if loading}
        <LoaderCircle
          class="text-muted-foreground absolute right-2.5 top-1/2 size-4 -translate-y-1/2 animate-spin"
          aria-hidden="true"
        />
      {/if}
    </div>
  </div>
  {#if fullScreen}
    <ul class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      {@render rows()}
    </ul>
  {/if}
</div>

{#if showDropdown && !fullScreen}
  <!-- The handler only guards scrollbar presses; rows are the interactive elements -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <ul
    use:portal
    class="z-50 overflow-y-auto overscroll-contain rounded-md border border-border bg-card shadow-md"
    style={dropdownStyle}
    onmousedown={handleListMousedown}
  >
    {@render rows()}
  </ul>
{/if}
