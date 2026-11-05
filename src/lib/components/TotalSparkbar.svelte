<script lang="ts">
import type { WeeklyTotalPoint } from '$lib/server/db/stats';
import {
  formatTotal,
  markFor,
  monthTicks,
  totalSeriesSummary,
} from '$lib/sparkbar';
import { cn } from '$lib/utils';

let {
  points,
  max,
  axis = true,
  class: className,
}: {
  points: WeeklyTotalPoint[];
  // The largest weekly total across every row in the table, so heights are
  // comparable between rows.
  max: number;
  // Off for the legend swatches, whose weeks are fabricated.
  axis?: boolean;
  class?: string;
} = $props();

const BAR_WIDTH = 6;
const GAP = 2;
const CHART_HEIGHT = 24;
const GEOMETRY = $derived({
  barWidth: BAR_WIDTH,
  chartHeight: CHART_HEIGHT,
  max,
  scale: 'sqrt' as const,
});
const TICK_HEIGHT = 2;
const FONT_SIZE = 9;
const CAP_HEIGHT = 7;
const DESCENDER = 2;
const LABEL_BASELINE = CHART_HEIGHT + TICK_HEIGHT + 1 + CAP_HEIGHT;
const AXIS_HEIGHT = LABEL_BASELINE + DESCENDER - CHART_HEIGHT;

const width = $derived(
  points.length * BAR_WIDTH + Math.max(0, points.length - 1) * GAP,
);
const HEIGHT = $derived(axis ? CHART_HEIGHT + AXIS_HEIGHT : CHART_HEIGHT);
const ticks = $derived(axis ? monthTicks(points.map((p) => p.weekStart)) : []);

function barX(index: number): number {
  return index * (BAR_WIDTH + GAP);
}

function formatWeek(weekStart: string): string {
  return new Date(`${weekStart}T00:00:00Z`).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function pointLabel(point: WeeklyTotalPoint): string {
  const week = `Week of ${formatWeek(point.weekStart)}`;
  const count =
    point.totalCount === 1 ? '1 individual' : `${point.totalCount} individuals`;
  const surveys =
    point.surveyCount === 1 ? '1 survey' : `${point.surveyCount} surveys`;
  return `${week}: ${count} across ${surveys}`;
}

const summary = $derived(totalSeriesSummary(points));
</script>

{#if points.length > 0}
  <svg
    class={cn('overflow-visible text-foreground/80', className)}
    {width}
    height={HEIGHT}
    viewBox="0 0 {width} {HEIGHT}"
    role="img"
    aria-label={summary}
  >
    {#each points as point, i (point.weekStart)}
      {@const x = barX(i)}
      {@const mark = markFor(
        {
          weekStart: point.weekStart,
          mean: point.totalCount,
          surveyCount: point.surveyCount,
          totalCount: point.totalCount,
        },
        x,
        GEOMETRY,
      )}
      {#if mark.kind === 'zero'}
        <rect
          class="fill-none stroke-current"
          x={mark.x + 0.5}
          y={mark.y + 0.5}
          width={mark.width - 1}
          height={mark.height - 1}
          stroke-width="1"
          rx="1"
        />
      {:else if mark.kind === 'none'}
        <circle
          class="fill-muted-foreground/50"
          cx={mark.cx}
          cy={mark.cy}
          r={mark.r}
        />
      {:else}
        <rect
          class="fill-current"
          x={mark.x}
          y={mark.y}
          width={mark.width}
          height={mark.height}
          rx="1.5"
        />
      {/if}
      <rect
        x={x - GAP / 2}
        y="0"
        width={BAR_WIDTH + GAP}
        height={CHART_HEIGHT}
        fill="transparent"
      >
        <title>{pointLabel(point)}</title>
      </rect>
    {/each}
    {#each ticks as tick (tick.index)}
      {@const x = barX(tick.index)}
      <rect
        class="fill-muted-foreground/40"
        x={x + BAR_WIDTH / 2 - 0.5}
        y={CHART_HEIGHT}
        width="1"
        height={TICK_HEIGHT}
      />
      <text
        class="fill-muted-foreground"
        x={x + BAR_WIDTH / 2}
        y={LABEL_BASELINE}
        font-size={FONT_SIZE}
        text-anchor="middle"
      >
        {tick.label}
      </text>
    {/each}
  </svg>
{/if}
