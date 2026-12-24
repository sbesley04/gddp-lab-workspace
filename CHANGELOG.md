# Changelog

What changed in each version, newest first. [docs/STATUS.md](docs/STATUS.md) records how each change was verified.

## Unreleased

### New

- Importing an updated workbook with **Carry curator metadata** ticked now also carries formatting decisions: a colour a curator confirmed as a QC warning, or rejected, is read the same way in the new version, so the review is not repeated on every import. A colour the legend now reads differently is left for review. Exclusions of single values are still not carried.

- **Legend profiles.** Under **Data quality → Formatting & QC**, **Save legend profile** writes this version's formatting decisions (which colours are QC warnings, which are not) to a small file, and **Apply legend profile** records them in another project or import, after a preview. Only colours read exactly the same way are decided, a decision a curator already made is kept, and each recorded decision names the file. The file holds colours and decisions only: no values, IDs, reasons or names.

### Fixes

- A save that failed at the last step (another program reading the project file, a full disk) left the project unable to save anything else until the app was restarted, and lost that edit. The failed save is now undone cleanly and later saves work.
- XLSX import: text Excel stores with escapes such as `_x000D_` (a line break pasted from Windows) is decoded, so a number with a stray line break is a number and a header no longer contains `_x000D_`. A numeric cell holding only spaces is missing, not 0. An empty header cell to the right of the data no longer adds blank columns and a false "columns have data but no header" warning.
- Statistics: the Holm adjustment counted pairwise tests that could not be computed (a group with one value, or every value tied) as p = 1, which made the other adjusted p-values too large. They are now left out, as R's `p.adjust` does with NA. A regression that fits perfectly no longer reports p = 0 for an intercept of exactly 0.
- The analysis log named a comparison variable on distribution charts and a grouping variable on scatter charts, which those charts do not use, and the fingerprint changed with them.
- The mean ± 95% CI drawn on a distribution chart now uses the statistics panel's numbers: with a log axis it includes values the axis cannot show, and repeated participants in the "(missing group value)" group no longer stop it being drawn.
- A curator exclusion for a participant whose ID contains "|" was recorded but never applied.
- Measurements: searching or filtering the list while editing the first measure no longer discards the unsaved edit without asking.
- Small fixes: a censored share between 99% and 100% shows as ">99%", not "100%"; the "(group value QC-excluded)" group is drawn last; switching dataset versions quickly can no longer end on the earlier version; a dashboard card can no longer show the data of a view it was showing before; the data table stays reachable with Tab after scrolling.

### MCP server (not in the installers)

- When a group's or visit's analysed count is hidden to protect a small count, its summary is now withheld entirely. Before, whether a summary, a "fewer than k values" note or nothing was returned showed roughly how large the hidden count was, and so which hidden count was which.
- `get_study_overview` returns `headerComments` (comments on column headers) instead of `comments`, a total that included cell comments and could give back a variable's protected count of cell comments by subtraction.

## 0.4.0 (2026-12-07)

The first installers since 0.3.1. The MCP server is still not in the installers; build it from source (see docs/MCP.md).

### Changes that affect existing projects and files

- Two database upgrades happen the first time a project is opened in 0.4.0 (analysis register, record chain). The app keeps a copy of the database as it was, named `workspace.sqlite.before-schema-<n>.bak`, in the project folder.
- After that upgrade, the MCP server refuses a project until the app has opened it once.
- Mac installers: one universal `…-mac.dmg` for Apple Silicon and Intel replaces the separate arm64 and x64 files. The Windows installer is named `…-windows-setup.exe`.
- Every analysis-log fingerprint (formerly "signature") changes. Charts saved earlier keep the old 8-character value in their footer.
- The research-context package has two more files, `analysis_log.R` and `analysis_register.json`. In `manifest.json`, `analysisLog.signature` is now `analysisLog.fingerprint`.
- The chart settings sidecar is now `bari-chart/2` and uses `fingerprint` where it had `signature`. In it and in the package `manifest.json`, a selection limited to listed participants records `participantList` (how many) instead of the IDs.
- MCP results return counts below the minimum cell size as `"<5"` and withhold `min` and `max` unless the server is started with `--show-extremes`.
- MCP disclosure control is stricter: zero is also returned as `"<5"`; some counts are returned as `"suppressed"` so a hidden count cannot be worked out by subtraction; codes, categories and group labels held by fewer than 5 participants are counted, not named. Summaries (mean, SD, median, quartiles, intervals) need at least 10 values by default (`--min-summary-n`), because a handful of summary numbers can give back each value; a median interval is withheld when its ends are among the two lowest or highest values. A kind of value a variable never has in the dataset version (no missing values, say) is shown as 0. See docs/MCP.md.
- **Backup** opens a short form (passphrase or no encryption) instead of saving at once.
- Metadata set by a REDCap data dictionary import now shows as "Data dictionary · …" instead of "Curator · …", including in projects imported earlier, and a later dictionary can replace it. Values a curator set are still never replaced.
- Re-importing a workbook can show new flags for grey (tinted "Text 1") font and for colour set only through rich text, which were missed before.

### Added

- In-app confirmation dialog (keyboard and screen-reader friendly) instead of the system one.
- Leaving Measurements, switching version or closing the project with unsaved metadata edits asks first.
- Buttons that save or create something ignore a second click while the first is still running.
- Range filters explain why a bound is not accepted (blank, not a number, minimum above maximum).
- A "points highlighted · Clear" chip on the scatter chart as on the distribution chart.
- With more than one visit selected, row counts are shown with the number of distinct participants.
- Statistical guardrails: no test, confidence interval or fit when a participant contributes more than one visit, with a one-click fix; percent censored beside every summary; p-values shown without emphasis; visit and participant wording taken from the rows analysed.
- Analysis register: every distinct analysis computed, with its p-values, recorded by the main process and never edited. Shown in History and exported.
- Record check: the audit log, curation history and analysis register are hash-chained. **Verify** in the sidebar and `--verify-project <folder>` report any entry changed, removed or added outside the app.
- Encrypted backups with a passphrase.
- Analysis log in R syntax with fingerprints; chart downloads (SVG, PNG, size presets, footer, settings and log files written by the main process).
- Covariate tags and colour-by; display transforms (log2, log10, square root, Box-Cox, centre, z-score, rank).
- Histograms, correlation matrix, participant × measure heatmap, exploratory PCA with a gap suggestion and biplot.
- Read-only MCP server for AI assistants (aggregate results, small-count suppression, access log).
- **Measurements → Import data dictionary**: labels, definitions, forms and identifier flags from a REDCap data dictionary, recorded as tentative.
- **Data quality → Version changes**: what differs between two imports of the workbook.
- Keyboard access to table values (arrow keys, Enter to inspect), and buttons in rows that were only clickable.
- MCP option `--withhold-free-text`.
- A message instead of a blank window when a page fails to draw.
- Audit entries for quasi-identifier flags, segment names and study context.
- R reference check (`npm run reference:check`) and its CI workflow; end-to-end UI tests in CI.
- `npm run release:lab` builds the lab-server download folder: verified copies, `SHA256SUMS.txt`, an offline download page and plain-text install steps. It never overwrites a published version.
- CI installs and self-tests the files researchers download: the DMG (natively and under Rosetta) and the Windows setup, with a check of the security fuses.
- [Install guide](docs/INSTALL.md) and [lab server guide](docs/LAB_SERVER.md) (hosting the repository and downloads on the lab NAS).
- [Threat model](docs/THREAT_MODEL.md), [validation summary](docs/VALIDATION.md) and [improvement strategy](docs/STRATEGY.md).

### Changed

- A project locked by another computer (for example a folder copied off the NAS) now says how to clear the lock, and that Backup and Restore are the way to move a project. The network-folder warning also recognises Windows network paths and iCloudDrive.
- Install instructions use **Open Anyway** in Privacy & Security; right-click → Open no longer works on macOS 15.
- Reloading after a curation edit no longer re-reads or re-sends the imported data. On a large dataset this takes milliseconds instead of seconds.

### Fixed

- Statistics: Mann–Whitney with every value tied, and a regression on a constant outcome, now give no test instead of p = 0 or R² = 1. Pearson on exactly linear data no longer shows NaN. Shapiro–Wilk refuses data with no real spread, as R does. Numbers never show as "-0.00".
- A real category whose name starts with "(" (such as "(placebo)") is compared like any other group.
- Visits named with negative numbers (Day -14, Day -7, Day 0) are put in study order.
- The analysis log says that on log axes the scatter fit uses log10 values.
- Import: rows and cells without an address, style indexes past the style table, a two-column semicolon CSV, CSV saved as Windows-1252 (read with a warning instead of losing µ, ² and °), numeric text too large for a number, and formula cells without a saved value (now a warning).
- MCP server: `describe_variable` refuses the participant and visit columns and counts free text instead of listing it; rare category labels are merged; correlation matrix, PCA group means and `search_variables` counts are suppressed on distinct participants.
- Exports and chart settings files record how many participants were listed, never their IDs. Snapshots and exports refuse a metadata version newer than the project.
- Backup restore limits how far a backup may expand and requires the database in its manifest. Import and dictionary previews cannot be applied to a different project.
- The message for a locked project no longer says every lock clears by itself, and says how to recover.
- Select area kept working for only one drag (or none); it now stays on until you turn it off.
- Unsaved metadata edits are kept when you tick a checkbox on the same page; a partly failed save says how many fields were saved. Board edits made just before leaving are saved.
- Keyboard: boards open from a real button; participant drawer values and the nested add-filter button can be reached and are named.
- The tour no longer comes back after finishing it with the arrow key. The inspector clears its reason when you pick another cell. Log axes reject bounds at or below zero. Holm-adjusted p-values are no longer bold. A single highlighted point is shown.
- At the minimum window size the Explore header wraps instead of hiding Export, and the metadata form stacks instead of squeezing the text box.
- "Analyze" is spelt "Analyse".
- A corrected REDCap data dictionary now updates the values an earlier dictionary set.
- Colour applied to a whole header, legend label or value through rich text is used for attribution; grey "Text 1" font is no longer taken for the default black.
- Import warns when numeric participant IDs are displayed with leading zeros (shown as 0012, imported as 12), and when IDs or visits are in merged cells it says to unmerge them.
- Numbered visits sort numerically on import (Month 2 before Month 6).
- When the header row was not row 1 (for example, below a title), cell font colours were compared with row 1 instead of the headers. This could mark cells as "differs from the column attribution" wrongly, or miss cells that do differ. Imports are never changed, so import such a workbook again to correct its flags.
- Chart SVG and PNG exports were malformed XML with the system and serif fonts.
- The direct Box-Cox formula lost precision at large |λ|.
- `--self-test` hung when the app was already open (and `--verify-project` would have).
- In a small window, a popover that opened upwards could put its first buttons above the top of the window, out of reach.

## 0.3.1 (2026-10-26)

- Fixed: folders that contain read-only source snapshots could not be deleted on Windows.

## 0.3.0 (2026-10-25)

- Reworked interface: readable callouts and toasts, single-form metadata editing, compact Overview, tabbed side panel in Explore, static background.
- First-run tour.
- Wide tables virtualised in both directions.

## 0.2.0 (2026-10-23)

- On-demand statistics with p-values, confidence intervals and effect sizes; copyable tables, APA summaries and methods text.
- Chart style editor and presets; forced axis bounds; suggested view names.
- Compare boards.

## 0.1.0 (2026-10-22)

- First release: projects, XLSX and CSV import with preserved formatting and comments, measurement catalogue, cohort filters and QC policy, distribution and scatter charts, saved views, research-context export, backup and restore.
