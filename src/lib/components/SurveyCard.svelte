<script lang="ts">
import type { Snippet } from 'svelte';
import * as Card from '$lib/components/ui/card';
import type { PendingSurvey, Survey } from '$lib/offline/db';
import { countFound } from '$lib/targetOccurrences';
import Handle from './handle.svelte';

type Props = {
  survey: Survey | PendingSurvey;
  currentUser?: {
    handle: string;
    avatarUrl?: string | null;
  };
  children?: Snippet;
  // Every call site but one already wraps its <SurveyCard> in its own <a> to
  // the survey itself, where a self-link on the handle would nest anchors.
  // Defaults to false to match; the unwrapped call site opts in.
  linkHandle?: boolean;
};
let { survey, currentUser, children, linkHandle = false }: Props = $props();

const isSurvey = (s: Survey | PendingSurvey): s is Survey => 'record' in s;

const locationName = $derived(
  // record.location can be absent (a GPS-track survey with no named place, or
  // an older record), so guard it rather than crash the whole list.
  isSurvey(survey) ? (survey.record.location?.name ?? '') : survey.locationName,
);
const eventDate = $derived(
  isSurvey(survey) ? (survey.record.eventDate ?? null) : survey.eventDate,
);
const eventDurationValue = $derived(
  isSurvey(survey)
    ? (survey.record.eventDurationValue ?? null)
    : survey.eventDurationValue,
);
const eventDurationUnit = $derived(
  isSurvey(survey)
    ? (survey.record.eventDurationUnit ?? null)
    : survey.eventDurationUnit,
);

function formatDate(iso: string | null): string {
  if (!iso) return 'Unknown date';
  return new Date(iso).toLocaleString();
}

function formatDuration(value: number | null, unit: string | null): string {
  if (value == null) return '';
  const displayUnit = (unit ?? 'minutes') === 'minutes' ? 'mins' : unit;
  return `${value} ${displayUnit}`;
}
</script>

<Card.Root class="hover:bg-muted transition-colors">
  <Card.Header>
    {#if isSurvey(survey)}
      <Handle handle={survey.handle} avatarUrl={survey.avatarUrl} link={linkHandle} />
    {:else if currentUser}
      <Handle handle={currentUser.handle} avatarUrl={currentUser.avatarUrl} link={linkHandle} />
    {/if}
    <Card.Title>{survey.protocolTitle}</Card.Title>
  </Card.Header>
  <Card.Footer class="text-muted-foreground flex flex-col text-sm gap-2 items-start">
    <div class="flex flex-row justify-between gap-2 items-end w-full">
      <div>
        <Card.Description>{locationName}</Card.Description>
        {formatDate(eventDate)}
      </div>
      <div class="flex flex-row gap-2">
        {#if eventDurationValue != null}
          <div>{formatDuration(eventDurationValue, eventDurationUnit)}</div>
        {/if}
        <div>
          {countFound(
            survey.occurrences.map((o) => ({
              protocolTargetUri:
                'surveyTargetUri' in o ? o.surveyTargetUri : o.protocolTargetUri,
            })),
          )}
          found
        </div>
      </div>
    </div>
    {#if children}
      {@render children()}
    {/if}
  </Card.Footer>
</Card.Root>
