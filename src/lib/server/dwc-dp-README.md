# DarwinCore Data Package

This archive is a [DarwinCore Data Package (DwC-DP)](https://gbif.github.io/dwc-dp/dp/),
an emerging standard format for sharing biodiversity survey data developed by
[TDWG](https://www.tdwg.org/) and [GBIF](https://www.gbif.org/).

## Files

| File                  | Description                                                              |
|-----------------------|--------------------------------------------------------------------------|
| `datapackage.json`    | Package metadata and resource definitions                                |
| `event.csv`           | One row per survey (temporal and spatial context, remarks)               |
| `survey.csv`          | Survey-specific fields extending each event (effort, protocol, duration) |
| `protocol.csv`        | The sampling protocol used in this export                                |
| `survey-protocol.csv` | Links surveys to the protocol                                            |
| `survey-target.csv`   | Taxa targeted in each survey                                             |
| `occurrence.csv`      | Detections and non-detections of target taxa                             |

## Notes

Incidental observations not linked to a survey target are excluded from
`occurrence.csv`. Only occurrences explicitly recorded against one of the
protocol's targets appear in the export.

Non-detections (`occurrenceStatus: notDetected`) are only reported for targets
whose validity window contains the survey date: from the target's `createdAt`
timestamp up to (but not including) its `retiredAt` timestamp, if any. Targets
added to the protocol after a survey was completed are not reported as
not-detected for that survey, nor are targets retired (their source
protocolTarget removed by the author) before the survey took place.

A survey target can have more than one row in `occurrence.csv`, for instance
when a surveyor photographed some of the individuals they counted. Those rows
never overlap, so add up their `organismQuantity` values to get the target's
total. `isLeastSpecificTargetCategoryQuantityInclusive` in `survey.csv` says so:
it is always `false`.

`eventRemarks` and `occurrenceRemarks` hold the remarks the surveyor wrote
about a survey or an occurrence. The app lets remarks use a small markdown
subset (`**bold**`, `*italic*`, `_italic_`); those markers are removed here,
so the text can differ slightly from the source remark record.

Text values are exported as written. A spreadsheet application may treat a
value that begins with `=`, `+`, `-`, or `@` as a formula, so import the CSV
files as text if you open them in one.

## Learn more

- [DwC-DP overview](https://gbif.github.io/dwc-dp/dp/)
- [DwC-DP tables and terms](https://gbif.github.io/dwc-dp/qrg/)
- [DarwinCore terms](https://dwc.tdwg.org/terms/)
