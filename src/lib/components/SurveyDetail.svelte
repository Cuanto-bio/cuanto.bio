<script lang="ts">
import EllipsisVertical from '@lucide/svelte/icons/ellipsis-vertical';
import ExternalLink from '@lucide/svelte/icons/external-link';
import Info from '@lucide/svelte/icons/info';
import MapPinIcon from '@lucide/svelte/icons/map-pin';
import PencilIcon from '@lucide/svelte/icons/pencil';
import RectangleHorizontalIcon from '@lucide/svelte/icons/rectangle-horizontal';
import RouteIcon from '@lucide/svelte/icons/route';
import { onMount } from 'svelte';
import { parseAtUri } from '$lib/atUri';
import GeoMap from '$lib/components/GeoMap.svelte';
import TargetFilterControls from '$lib/components/TargetFilterControls.svelte';
import TargetGroupHeading from '$lib/components/TargetGroupHeading.svelte';
import type { TaxonProp } from '$lib/components/Taxon.svelte';
import Taxon from '$lib/components/Taxon.svelte';
import TrackDistance from '$lib/components/TrackDistance.svelte';
import UserText from '$lib/components/UserText.svelte';
import { Badge } from '$lib/components/ui/badge';
import * as Card from '$lib/components/ui/card';
import * as Dialog from '$lib/components/ui/dialog';
import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
import {
  detachedOccurrenceTaxon,
  detachmentSummary,
} from '$lib/detachedOccurrences';
import { generateGpx } from '$lib/gpx';
import { licenseHref, licenseLabel } from '$lib/licenses';
import type {
  Occurrence,
  Protocol,
  Survey,
  TaxonScope,
  VerbatimScope,
} from '$lib/offline/db';
import { type LoadedTrack, loadSurveyTrack } from '$lib/offline/track';
import { parseQuantity } from '$lib/targetOccurrences';
import { createTargetFilter } from '$lib/targets.svelte';
import { taxonMismatchSummary } from '$lib/taxonMismatches';
import Button from './Button.svelte';
import Handle from './handle.svelte';
import * as Table from './ui/table';

interface Props {
  protocol: Protocol;
  survey: Survey;
  editable?: boolean;
}

let { protocol, survey, editable = false }: Props = $props();

function extractGeo(s: Survey): { lat: string | null; lon: string | null } {
  const entry = s.record.location?.locations?.find(
    (l) => (l as { $type?: string }).$type === 'community.lexicon.location.geo',
  ) as { latitude?: string; longitude?: string } | undefined;
  return {
    lat: entry?.latitude ? String(entry.latitude) || null : null,
    lon: entry?.longitude ? String(entry.longitude) || null : null,
  };
}

const geo = $derived(extractGeo(survey));

// Surveyors other than the record's author. surveyorCount counts every
// surveyor, the author included, and is absent on solo surveys.
const otherSurveyorCount = $derived(
  Math.max((survey.record.surveyorCount ?? 1) - 1, 0),
);

let track = $state<LoadedTrack | null>(null);

const displayTrack = $derived(track?.points ?? null);

onMount(async () => {
  track = await loadSurveyTrack(survey);
});

function downloadGpx() {
  if (!displayTrack) return;
  const gpx = generateGpx(survey.protocolTitle, displayTrack);
  const blob = new Blob([gpx], { type: 'application/gpx+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `survey-${survey.rkey}.gpx`;
  a.click();
  URL.revokeObjectURL(url);
}

const targetUris = $derived(new Set(protocol.targets.map((t) => t.atUri)));

const incidentalOccs = $derived(
  survey.occurrences.filter((o) => !o.record.surveyTargetID),
);

const orphanedOccs = $derived(
  survey.occurrences.filter(
    (o) => o.protocolTargetUri && !targetUris.has(o.protocolTargetUri),
  ),
);

// A target can have several occurrences, so this counts targets, not rows.
const targetOccCount = $derived(
  new Set(
    survey.occurrences
      .map((o) => o.protocolTargetUri)
      .filter((uri) => uri && targetUris.has(uri)),
  ).size,
);

function quantityOf(occurrence: Occurrence) {
  return parseQuantity(String(occurrence.record.organismQuantity ?? '0'));
}

const targetFilter = createTargetFilter(
  () => protocol.targets,
  (t) => survey.occurrences.some((o) => o.protocolTargetUri === t.atUri),
  { initialOnlyCounted: true },
);

type LocationEntry = { $type?: string } & Record<string, unknown>;

const surveyBbox = $derived(
  survey.record.location?.locations?.find(
    (l) => (l as LocationEntry).$type === 'community.lexicon.location.bbox',
  ) as { north: string; south: string; east: string; west: string } | undefined,
);

function formatDate(iso: string | null): string {
  if (!iso) return 'Unknown date';
  return new Date(iso).toLocaleString();
}

const externalLinkProps =
  typeof window !== 'undefined' &&
  (window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true)
    ? { target: '_blank', rel: 'noopener noreferrer' }
    : {};
</script>

<!--
  A remark is its own record with its own license, so it is credited rather
  than presented as if it were another field of the survey or occurrence.
-->
{#snippet remarkCredit(license: string, work = 'Text')}
  {@const href = licenseHref(license)}
  <div class="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
    <span>{work} &copy; @{survey.handle}</span>
    {#if href}
      <Badge variant="secondary" {href} rel="license noopener" target="_blank">
        {licenseLabel(license)}
        <ExternalLink />
      </Badge>
    {:else}
      <Badge variant="secondary">
        {licenseLabel(license)}
      </Badge>
    {/if}
  </div>
{/snippet}

<!-- One line per occurrence of a target that has more than one, or has photos. -->
{#snippet occurrenceBreakdown(occurrence: Occurrence)}
  <div
    class="flex items-center justify-between gap-2 border-l-2 ps-3"
    data-testid="target-occurrence"
  >
    <div class="flex flex-col gap-1">
      {#if occurrence.media?.length}
        <div class="flex flex-wrap gap-1">
          {#each occurrence.media as media (media.atUri)}
            <a href={media.url} {...externalLinkProps}>
              <img
                src={media.url}
                alt={media.alt ?? 'Photo of documented individuals'}
                width={media.aspectRatio?.width}
                height={media.aspectRatio?.height}
                loading="lazy"
                class="size-20 rounded object-cover"
              />
            </a>
          {/each}
        </div>
        {#if occurrence.media[0].license}
          {@render remarkCredit(occurrence.media[0].license, 'Photo')}
        {/if}
      {:else}
        <span class="text-muted-foreground text-sm">No media</span>
      {/if}
    </div>
    <div class="flex items-center gap-4">
      <span class="font-mono text-sm" data-testid="occurrence-count">
        {occurrence.record.organismQuantity ?? 0}
      </span>
      {@render occurrenceMenu(occurrence)}
    </div>
  </div>
{/snippet}

{#snippet occurrenceMenu(occurrence: Occurrence)}
  {@const { did, rkey } = parseAtUri(occurrence.atUri)}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger>
      {#snippet child({ props })}
        <button
          class="text-muted-foreground hover:text-foreground p-1"
          aria-label="View occurrence"
          {...props}
        >
          <EllipsisVertical class="size-4" />
        </button>
      {/snippet}
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="end">
      <DropdownMenu.Label>View occurrence</DropdownMenu.Label>
      <DropdownMenu.Item>
        {#snippet child({ props })}
          <a
            href="https://observ.ing/observation/{did}/{rkey}"
            {...externalLinkProps}
            {...props}
          >
            <ExternalLink class="size-4" />
            observ.ing
          </a>
        {/snippet}
      </DropdownMenu.Item>
      <DropdownMenu.Item>
        {#snippet child({ props })}
          <a
            href="https://pds.ls/{occurrence.atUri}"
            {...externalLinkProps}
            {...props}
          >
            <ExternalLink class="size-4" />
            pds.ls
          </a>
        {/snippet}
      </DropdownMenu.Item>
      {#if occurrence.record.taxonID}
        {@const taxonID = occurrence.record.taxonID}
        {@const taxonLabel = taxonID.includes('inaturalist.org') ? 'iNaturalist' : taxonID}
        <DropdownMenu.Separator />
        <DropdownMenu.Label>View taxon</DropdownMenu.Label>
        <DropdownMenu.Item>
          {#snippet child({ props })}
            <a href={taxonID} {...externalLinkProps} {...props}>
              <ExternalLink class="size-4" />
              {taxonLabel}
            </a>
          {/snippet}
        </DropdownMenu.Item>
      {/if}
    </DropdownMenu.Content>
  </DropdownMenu.Root>
{/snippet}

{#snippet surveyTargetRow(opts: {
  verbatimTargetScope?: string,
  taxon?: TaxonProp,
  occurrences: Occurrence[]
})}
  {@const occurrences = opts.occurrences}
  {@const single = occurrences.length === 1 && !occurrences[0].media?.length}
  {@const remarked = occurrences.filter((o) => o.remark)}
  <li
    class="
      flex
      flex-col
      border
      px-4
      py-3
      border-b-0
      last:border-b-1
      first:rounded-t
      last:rounded-b
      gap-2
    "
  >
    <div class="flex items-center justify-between gap-2">
      <div class="flex flex-col gap-1">
        <span class="text-sm">
          {#if opts.taxon}
            <Taxon taxon={opts.taxon} />
          {:else if opts.verbatimTargetScope}
            {opts.verbatimTargetScope ?? 'Unknown'}
          {/if}
        </span>
        <!-- Still counted; the owner resolves it from TaxonMismatches (issue #122). -->
        {#each occurrences.filter((o) => o.taxonMismatch) as occurrence (occurrence.atUri)}
          {#if occurrence.taxonMismatch}
            <span class="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
              <Badge variant="secondary" data-testid="taxon-mismatch-badge">
                Taxon changed outside cuanto
              </Badge>
              {taxonMismatchSummary(occurrence.taxonMismatch.reason)}
            </span>
          {/if}
        {/each}
        {#each remarked as occurrence (occurrence.atUri)}
          {#if occurrence.remark}
            <div class="text-muted-foreground space-y-1 text-sm">
              <UserText text={occurrence.remark.body} />
              {#if occurrence.remark.license}
                {@render remarkCredit(occurrence.remark.license)}
              {/if}
            </div>
          {/if}
        {/each}
      </div>
      <div class="flex items-center gap-4">
        <!-- A lone occurrence shows as recorded: another client's count need not
             be a number, and only a split target has anything to add up. -->
        <span class="font-mono text-sm font-semibold" data-testid="target-count">
          {occurrences.length === 1
            ? (occurrences[0].record.organismQuantity ?? 0)
            : occurrences.reduce((sum, o) => sum + quantityOf(o), 0)}
        </span>
        {#if single}
          {@render occurrenceMenu(occurrences[0])}
        {:else}
          <!-- Holds the menu's place so the total lines up with the counts below. -->
          <span class="w-6" aria-hidden="true"></span>
        {/if}
      </div>
    </div>
    {#if occurrences.length > 0 && !single}
      <div class="flex flex-col gap-3 ps-2">
        {#each occurrences as occurrence (occurrence.atUri)}
          {@render occurrenceBreakdown(occurrence)}
        {/each}
      </div>
    {/if}
  </li>
{/snippet}

<main>
  <div class="mb-4 flex items-center justify-between text-xs">
    <span class="text-muted-foreground">SURVEY</span>
    <div class="flex items-center gap-2">
      <!--
        No auth gate: a survey's GPS track is public data, and Export GPX just
        re-serializes the track already loaded for the map. Shown to anyone,
        signed in or not (issue #71).
      -->
      {#if displayTrack}
        <Button type="button" variant="outline" onclick={downloadGpx}>
          Export GPX
        </Button>
      {/if}
      {#if editable}
        <Button
          href="/app/surveys/{survey.handle}/{survey.rkey}/edit"
          variant="outline"
        >
          <PencilIcon />
          Edit
        </Button>
      {/if}
    </div>
  </div>
  <Card.Root class="mb-6 p-0">
    <div class="flex flex-col md:flex-row">
      <div class="py-6 flex-1">
        <Card.Header>
          <Card.Title>{survey.protocolTitle}</Card.Title>
          <Card.Description>{survey.record.location?.name}</Card.Description>
        </Card.Header>
        <Card.Content class="space-y-2 text-sm">
          <div class="table-compact">
            <Table.Root class="text-sm">
              <Table.Body>
                <Table.Row>
                  <Table.Head>Date</Table.Head>
                  <Table.Cell>{formatDate(survey.record.eventDate ?? null)}</Table.Cell>
                </Table.Row>
                {#if survey.record.eventDurationValue != null}
                  <Table.Row>
                    <Table.Head>Duration</Table.Head>
                    <Table.Cell>
                      {survey.record.eventDurationValue}
                      {survey.record.eventDurationUnit ?? 'min'}
                    </Table.Cell>
                  </Table.Row>
                {/if}
                <Table.Row data-testid="survey-surveyors">
                  <Table.Head>Surveyors</Table.Head>
                  <Table.Cell class="flex flex-row gap-1">
                    <Handle handle={survey.handle} avatarUrl={survey.avatarUrl} link />
                    {#if otherSurveyorCount > 0}
                      and {otherSurveyorCount}
                      {otherSurveyorCount === 1 ? 'other' : 'others'}
                    {/if}
                  </Table.Cell>
                </Table.Row>
                {#if displayTrack && displayTrack.length > 1}
                  <Table.Row>
                    <Table.Head>Distance</Table.Head>
                    <Table.Cell>
                      <TrackDistance points={displayTrack} />
                    </Table.Cell>
                  </Table.Row>
                {/if}
                {#if survey.record.surveyorCount != null}
                  <Table.Row>
                    <Table.Head>Surveyors</Table.Head>
                    <Table.Cell>{survey.record.surveyorCount}</Table.Cell>
                  </Table.Row>
                {/if}
                {#if geo.lat && geo.lon}
                  <Table.Row>
                    <Table.Head>Coordinates</Table.Head>
                    <Table.Cell>
                      <p>
                        <a
                          href="https://www.openstreetmap.org/?mlat={geo.lat}&mlon={geo.lon}"
                          class="flex items-center gap-2"
                        >
                          {geo.lat}, {geo.lon}
                          <ExternalLink class="size-4" />
                        </a>
                      </p>
                    </Table.Cell>
                  </Table.Row>
                {/if}
                <Table.Row>
                  <Table.Head class="ps-0">Protocol</Table.Head>
                  <Table.Cell>
                    <p class="flex items-center gap-2">
                      <a
                        href="/app/protocols/{survey.protocolHandle}/{survey.protocolRkey}"
                      >{survey.protocolTitle}</a>
                      {#if protocol.deletedAt}
                        <Badge variant="gone" title="The protocol's author deleted it">
                          Deleted
                        </Badge>
                      {/if}
                    </p>
                  </Table.Cell>
                </Table.Row>
              </Table.Body>
            </Table.Root>
          </div>
          {#if survey.eventRemark}
            <!--
              The remark is its own record with its own license, so it is credited
              rather than folded into the table above as if it were another
              survey field.
            -->
            <div class="space-y-1">
              <h3 class="text-muted-foreground text-xs font-semibold uppercase">Remarks</h3>
              <UserText text={survey.eventRemark.body} />
              {#if survey.eventRemark.license}
                {@render remarkCredit(survey.eventRemark.license)}
              {/if}
            </div>
          {/if}
        </Card.Content>
      </div>
      {#if (geo.lat && geo.lon) || surveyBbox || displayTrack}
        <div class="min-w-1/3 h-[200px] md:h-auto flex flex-col">
          <GeoMap
            latitude={geo.lat ?? undefined}
            longitude={geo.lon ?? undefined}
            bbox={surveyBbox}
            track={displayTrack ?? undefined}
            class="rounded-t-none h-full flex-1"
          />
          {#if editable}
            <div class="px-4 py-2 flex justify-center">
              <Dialog.Root>
                <Dialog.Trigger>
                  {#snippet child({ props })}
                    <button
                      class="flex gap-2 items-center text-muted-foreground text-xs"
                      {...props}
                    >
                      <Info size={18} />
                      About location visibility
                    </button>
                  {/snippet}
                </Dialog.Trigger>
                <Dialog.Content>
                  <Dialog.Header>
                    <Dialog.Title>Location visibility</Dialog.Title>
                  </Dialog.Header>
                  <ul class="space-y-3 text-sm">
                    {#if geo.lat && geo.lon}
                      <li class="flex gap-3">
                        <MapPinIcon
                          size={18}
                          class="text-muted-foreground mt-0.5 shrink-0"
                        />
                        <span>Lat/lng point is public.</span>
                      </li>
                    {/if}
                    {#if surveyBbox}
                      <li class="flex gap-3">
                        <RectangleHorizontalIcon
                          size={18}
                          class="text-muted-foreground mt-0.5 shrink-0"
                        />
                        <span>Bounding box is public.</span>
                      </li>
                    {/if}
                    {#if track?.source === 'published'}
                      <li class="flex gap-3">
                        <RouteIcon
                          size={18}
                          class="text-muted-foreground mt-0.5 shrink-0"
                        />
                        <span>GPS track is public.</span>
                      </li>
                    {:else if track?.source === 'local'}
                      <li class="flex gap-3">
                        <RouteIcon
                          size={18}
                          class="text-muted-foreground mt-0.5 shrink-0"
                        />
                        <span>
                          GPS track is not public. It is only stored on this device and will be
                          deleted when you sign out.
                        </span>
                      </li>
                    {/if}
                  </ul>
                </Dialog.Content>
              </Dialog.Root>
            </div>
          {/if}
        </div>
      {/if}
    </div>
  </Card.Root>

  <h2 class="mb-3 text-lg font-semibold">
    Targets ({targetOccCount} / {protocol.targets.length})
  </h2>
  <TargetFilterControls filter={targetFilter} class="mb-3" />

  {#if targetFilter.filtered.length === 0}
    <p class="text-muted-foreground text-sm">
      {#if targetFilter.filterQuery.trim()}
        No targets match "{targetFilter.filterQuery.trim()}".
      {:else if targetFilter.onlyCounted}
        No occurrences recorded.
        <button
          class="underline"
          onclick={() => (targetFilter.onlyCounted = false)}
        >Show all targets</button>
      {:else}
        No occurrences recorded.
      {/if}
    </p>
  {:else}
    {#each targetFilter.groups as group (group.key)}
      {#if group.header}
        <TargetGroupHeading header={group.header} class="mb-1 mt-3" />
      {/if}
      <ul class="flex flex-col gap-0">
        {#each group.targets as target (target.atUri)}
          {@const taxonScope = target.record.scope.find(s => s.$type.endsWith('#taxonScope')) as TaxonScope}
          {@const verbatimScope = target.record.scope.find(s => s.$type.endsWith('#verbatimScope')) as VerbatimScope}
          {@const occurrences = survey.occurrences.filter(o => o.protocolTargetUri === target.atUri)}
          {#if taxonScope}
            {@render surveyTargetRow({ occurrences, taxon: taxonScope })}
          {:else if verbatimScope}
            {@render surveyTargetRow({ occurrences, verbatimTargetScope: verbatimScope.verbatimTargetScope })}
          {/if}
        {/each}
      </ul>
    {/each}
  {/if}

  {#if incidentalOccs.length > 0}
    <h2 class="mb-3 mt-6 text-lg font-semibold">Incidentals ({incidentalOccs.length})</h2>
    <ul class="flex flex-col gap-0">
      {#each incidentalOccs as occurrence (occurrence.atUri)}
        {@render surveyTargetRow({ occurrences: [occurrence], taxon: occurrence.identification })}
      {/each}
    </ul>
  {/if}

  <!--
    Explains why counts changed after an edit made outside cuanto (issue #121).
    The owner gets DetachedOccurrences instead, with ways to fix it.
  -->
  {#if !editable && survey.detachedOccurrences?.length}
    <h2 class="mb-3 mt-6 text-lg font-semibold">
      No longer in this survey ({survey.detachedOccurrences.length})
    </h2>
    <ul class="flex flex-col gap-2" data-testid="detached-occurrence-notes">
      {#each survey.detachedOccurrences as occurrence (occurrence.atUri)}
        {@const name = detachedOccurrenceTaxon(occurrence, protocol.targets)}
        <li class="rounded border px-4 py-3">
          <span class="text-sm">
            {#if name.taxon}
              <Taxon taxon={name.taxon} />
            {:else}
              {name.verbatimTargetScope ?? 'Unknown taxon'}
            {/if}
          </span>
          <p class="text-muted-foreground mt-1 text-xs">
            {detachmentSummary(occurrence.detachment.reason)} on
            {new Date(occurrence.detachment.detectedAt).toLocaleDateString()}; not counted here.
          </p>
        </li>
      {/each}
    </ul>
  {/if}
</main>

<style>
  .table-compact {
    :global(th) {
      padding-inline-start: 0;
      line-height: calc(var(--tw-leading, var(--text-sm--line-height)) * 1.6);
      height: auto;
    }
    :global(tr) {
      border: 0;
    }
    :global(td) {
      padding: 0;
      line-height: calc(var(--tw-leading, var(--text-sm--line-height)) * 1.6);
    }
  }
</style>
