# Issue 89: show incidentals in the stats explorer

Issue: https://tangled.org/cuanto.bio/cuanto.bio/issues/89

## Problem

Incidental occurrences (occurrences with no `surveyTargetID`) never appear in
the stats explorer. Every query in `src/lib/server/db/stats.ts` inner-joins
`survey_targets` on `o.record->>'surveyTargetID'`, so incidental rows are read
via `survey_uri` and then discarded. A protocol with no targets shows 0 species
even when its surveys recorded many incidentals.

Omitting them was partly intentional: incidentals are presence-only, unbounded
in taxonomic breadth, and their counts aren't effort-based, so mixing them into
targeted stats changes what those stats mean. Surveyors still want to see them.

## Decisions

1. **Separate "Incidentals" tab** alongside Species, Taxa, Targets. Existing
   tabs and stat cards stay targeted-only. A taxon that is both targeted and
   incidental appears in both tabs with that tab's counts.
2. **New "Incidentals" stat card** showing the count of distinct incidental
   taxa. Species, Taxa counted, and Individuals keep their current meaning.
3. **Incidental sparkbars show weekly totals**, not per-survey means. Surveys
   that didn't record an incidental are not non-detections, so a mean would
   be misleading.
4. **Cap the incidental list at 1000 taxa**, ordered by total count, with a
   total count of incidental taxa and a "show more" control that fetches the
   next 1000.
5. **Let `getProtocolActivity` skip unused queries.** It currently runs the
   taxa and taxon-weekly queries and discards them; it should skip those and
   the new incidental queries too.

## Design

### Incidental predicate

Match the existing export query
(`streamIncidentalOccurrencesByProtocolUri` in `src/lib/server/db/surveys.ts`):

```sql
(o.record->>'surveyTargetID' IS NULL OR o.record->>'surveyTargetID' = '')
```

Taxon resolution, also matching that query:

- `taxon_id`: `COALESCE(i.record->>'taxonID', o.record->>'taxonID')`
- `scientific_name`: `COALESCE(i.record->>'scientificName', o.record->>'scientificName')`
- `taxon_rank`: `COALESCE(i.record->>'taxonRank', o.record->>'taxonRank')`

where `i` is the accepted identification (same LEFT JOIN as the taxa query).
The server rejects incidentals without a `taxonID`, but keep the
`IS NOT NULL` guard for records arriving from the firehose.

### `src/lib/server/db/stats.ts`

- `StatsParams`
  - `incidentalOffset?: number` (default 0)
  - an option to skip taxon-level queries, e.g. `includeTaxa?: boolean`
    (default true). When false, skip the taxa, taxon-weekly, incidental, and
    incidental-weekly queries and return empty arrays/objects for them.
- New exported constant `INCIDENTAL_PAGE_SIZE = 1000`.
- `StatsResult` additions:
  - `incidentals: TaxonStat[]` (the requested page)
  - `incidentalTaxonCount: number` (total distinct incidental taxa, for the
    card, the tab label, and deciding whether to show "show more")
  - `incidentalWeekly: Record<string, WeeklyPoint[]>` keyed by taxonID, only
    for taxa in the returned page
- `WeeklyPoint` for incidentals: `totalCount` is the weekly sum; `mean` is
  null and `surveyCount` is the number of surveys that recorded it. Consider
  whether a distinct type (e.g. `WeeklyTotalPoint`) reads more clearly than
  reusing `WeeklyPoint` with `mean: null`, since `mean: null` currently means
  "no qualifying surveys", not "not applicable".
- New queries (run in the same `Promise.all`):
  - **Incidental taxa page**: `surveys s JOIN occurrences o` with the incidental
    predicate, LEFT JOIN accepted identification, same survey filters, `GROUP
    BY taxon_id`, `ORDER BY total_count DESC, taxon_id` (tiebreaker so pages
    are stable), `LIMIT 1000 OFFSET incidentalOffset`. Include
    `COUNT(*) OVER ()` to get the total distinct taxon count in the same
    query, or a separate count query if that turns out to be clearer.
  - **Incidental weekly totals**: reuse the `binned` CTE, join incidental
    occurrences, group by `taxon_id, week_start`, restricted to the taxon IDs
    on the returned page. Either run it after the page query (two round trips)
    or join it to the page query in one CTE; prefer one CTE so it stays in the
    `Promise.all`.
- Existing queries are unchanged: targeted stats keep their inner join.

### `src/routes/api/stats/+server.ts`

- Accept `incidentalOffset` as a non-negative integer; 422 otherwise.
- Pass through to `getProtocolStats`.

### `src/lib/server/db/protocol-activity.ts`

- Call `getProtocolStats({ protocolUris: [protocolUri], includeTaxa: false })`.

### `src/routes/stats/+page.svelte`

- Add an "Incidentals" stat card (`stats.incidentalTaxonCount`). The grid is
  currently `sm:grid-cols-5`; adjust so six cards lay out cleanly, including
  the `col-span-2` on Individuals at narrow widths.
- Add an `Incidentals (N)` tab trigger and content. Reuse the `taxonTable`
  snippet if it can take the weekly map and sparkbar mode as parameters;
  otherwise add a sibling snippet. Sparkbars use totals, with their own max
  scale (don't share `taxonSparkbarMax`).
- "Show more" button below the table when `incidentals.length <
  incidentalTaxonCount`. It fetches `/api/stats?...&incidentalOffset=<n>` and
  appends `incidentals` and merges `incidentalWeekly`. Reset accumulated rows
  whenever filters change.
- The incidental weekly totals for appended pages must share the same weeks
  as the first page; they will, since weeks are anchored on `end`.

## Performance

- No new indexes: incidental rows are reached through
  `occurrences_survey_uri_idx` and `identifications_occurrence_uri_idx`, the
  same paths the taxa query already uses.
- The incidental page query is a scan of the filtered surveys' occurrences
  plus a group-by; cost is comparable to the existing taxa query.
- The 1000 cap bounds response size and DOM rows (roughly 1000 rows x 10
  sparkbar points) regardless of how many taxa have been recorded.
- The protocol page gets cheaper than today, since it stops running the
  taxa and taxon-weekly queries.
- Local data is too small to benchmark (about 140 surveys, 135 incidental
  occurrences). If needed, check production row counts for the largest
  protocols before tuning.

## Tests (write first)

`src/lib/server/db/stats.test.ts`:

- A protocol with no targets and incidental occurrences returns them in
  `incidentals` with correct `totalCount`, `surveyCount`, name, and rank, and
  `incidentalTaxonCount` matches.
- Incidentals don't appear in `taxa`, `targets`, `totalIndividuals`, or
  `distinctTargetCount`.
- A taxon recorded both as a target and as an incidental appears in `taxa`
  with only targeted counts and in `incidentals` with only incidental counts.
- The accepted identification's taxon wins over the occurrence's `taxonID`.
- Date, bbox, and `surveyedBy` filters apply to incidentals.
- Paging: with more than the page size (use a small injectable size or test
  the ordering/offset behavior at the query level), `incidentalOffset` returns
  the next page with no overlap, and ordering is stable on ties.
- `incidentalWeekly` contains weekly totals for taxa on the page and nothing
  for taxa off the page.
- `includeTaxa: false` returns empty `taxa`, `taxonWeekly`, `incidentals`,
  `incidentalWeekly`, and still returns correct targets and `targetWeekly`.

`src/routes/api/stats/stats.test.ts`:

- `incidentalOffset` validation (negative, non-integer, non-numeric -> 422).

Integration (`pnpm test:integration`):

- The stats explorer shows the Incidentals card and tab for a protocol with
  only incidentals.

## Open questions

- Testing the 1000 cap without inserting 1000+ rows: either make page size a
  parameter of `getProtocolStats` (with `INCIDENTAL_PAGE_SIZE` as the default),
  or accept a slower test. Per project rules, prefer not to change code just
  for testability, but a page size parameter is a reasonable API on its own.
