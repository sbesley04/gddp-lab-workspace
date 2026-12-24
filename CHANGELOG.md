# Changelog

What changed in each version, newest first. [docs/STATUS.md](docs/STATUS.md) records how each change was verified.

## Unreleased

Nothing yet.

## 0.5.0 (2026-12-24)

From a chart to a manuscript draft. If you have shared a scatterplot with a 95% confidence band from an earlier version, read the first entry about it under **Fixed**. The MCP server is still not in the installers.

### Changes that affect existing projects and files

- One database upgrade happens the first time a project is opened in 0.5.0 (paper draft). The app keeps a copy of the database as it was, named `workspace.sqlite.before-schema-<n>.bak`, in the project folder.
- After that upgrade, 0.4.0 can no longer open the project. Update everyone who shares a project at the same time.

### Added

- **Paper** page. **Add to paper** in Explore turns a chart into a numbered figure with its legend. The page adds Table 1, methods and results text and a checklist of what to settle before submitting, and exports a Word draft, figures as PDF, PNG (600 dpi) and SVG at journal column widths, and tables as CSV, including one of every test.
- Compare boards export to a Jupyter notebook with one CSV and one image per chart.

### Changed

- Explore's main button is **Add to paper**. **Export selection** is the main button in the Table view, and the Export page is where it was.
- The statistics panel's **APA summary** is now **Results text**. It uses the wording of the Paper page, and says when Pearson's r uses log10 values. The copied table includes the Brown–Forsythe test.
- The Explore summary rounds to the precision of the data; hover for more digits.
- Chart download sizes are named by their pixels. They were called journal sizes but did not set a printed width.
- Pages are ⌘1–⌘7; Export moved from ⌘6 to ⌘7.
- The installed app's self-test also exports a paper and checks its PDF and Word draft.

### Fixed

- The 95% confidence band on a scatterplot was drawn in the wrong place when its lower bound was below zero, for example with z-scores or log2 values. The fit line and every number were right. Check any such chart you have already shared.
- Values that are missing were left blank in the heatmap and correlation matrix, though the note said they were grey. They are grey now.
- Long measure names on PCA arrows were cut off at the edge of the chart.
- The button that closes a project was cut off at the edge of the sidebar.
- A histogram's axis said “Participants” when some participants had several observations.
- On a log axis, the mean and its interval beside a box left out zero and negative values, so they differed from the statistics panel. They are now left out of the chart there, and a note says so.
- **Select area** selected nothing if the pointer paused during the drag, and could miss points near the edge when the button was released while still moving.
- On a busy computer, closing a confirmation could move keyboard focus away from a control chosen since.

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
