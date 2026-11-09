# DarwinCore Data Package

This archive is a [DarwinCore Data Package (DwC-DP)](https://gbif.github.io/dwc-dp/dp/),
an emerging standard format for sharing biodiversity survey data developed by
[TDWG](https://www.tdwg.org/) and [GBIF](https://www.gbif.org/).

## Files

| File                     | Description                                                              |
|--------------------------|--------------------------------------------------------------------------|
| `datapackage.json`       | Package metadata and resource definitions                                |
| `event.csv`              | One row per survey (temporal and spatial context, remarks)               |
| `survey.csv`             | Survey-specific fields extending each event (effort, protocol, duration) |
| `protocol.csv`           | The sampling protocol used in this export                                |
| `survey-protocol.csv`    | Links surveys to the protocol                                            |
| `survey-target.csv`      | Taxa targeted in each survey                                             |
| `occurrence.csv`         | Detections and non-detections of target taxa, and incidental detections  |
| `media.csv`              | Photos documenting occurrences                                           |
| `occurrence-media.csv`   | Links photos to the occurrences they document                            |
| `usage-policy.csv`       | The licenses photos are published under                                  |
| `media-usage-policy.csv` | Links photos to their license                                            |

## Notes

`occurrence.csv` also holds incidental observations: organisms a surveyor
recorded during a survey that are not one of its targets. Their
`surveyTargetID` is empty, and since nobody was looking for them, their absence
from other surveys means nothing.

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

Each photo appears once in `media.csv`, even when it documents more than one
occurrence; `occurrence-media.csv` has a row for each pair. `accessURI` is a
URL that serves the image, and `description` holds the surveyor's alt text.
A photo the surveyor gave no license has no row in `media-usage-policy.csv`.
Each usage policy is identified by its license URI.

Text values are exported as written. A spreadsheet application may treat a
value that begins with `=`, `+`, `-`, or `@` as a formula, so import the CSV
files as text if you open them in one.

## Learn more

- [DwC-DP overview](https://gbif.github.io/dwc-dp/dp/)
- [DwC-DP tables and terms](https://gbif.github.io/dwc-dp/qrg/)
- [DarwinCore terms](https://dwc.tdwg.org/terms/)
