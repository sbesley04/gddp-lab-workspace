# MCP server (AI assistant access)

The MCP server lets an AI assistant that supports the [Model Context Protocol](https://modelcontextprotocol.io), such as Claude Desktop, Claude Code, Cursor or Gemini CLI, explore a project. It reuses the app's own selection engine and R-validated statistics, so its numbers match what the app shows for the same selection.

## Before you connect it: where data goes

The server itself makes no network requests. **The assistant does:** every tool result is sent to the AI provider as part of the conversation. Only connect a project if your IRB approval, data use agreement and institutional policy allow aggregate study results to be shared with that provider.

What the server returns, and what it never returns:

| Returned | Never returned |
| --- | --- |
| Counts, descriptive statistics, test results, correlations, PCA variance and loadings | Participant identifiers, row numbers, row-by-row values, minimum and maximum (by default), PCA scores |
| Variable metadata, aliases, source attribution, comments on column headers | Text of comments on individual cells (counted only); comment and curator authors |
| Short text codes in numeric columns (e.g. `QNS`) and censored values (e.g. `<0.5`) | Free-text cell values (counted only) |
| The imported file's SHA-256 checksum | The imported file's name |

- **Small-cell suppression:** the minimum cell size *k* is 5 by default; change it with `--min-cell-size`. The rules are fixed; no option turns them off (`--min-cell-size 1` with `--min-summary-n 1` comes closest).
  - **A selection of fewer than *k* participants is treated as empty.** Every tool then answers exactly as it would for a selection of no one: the statistics tools refuse with the same message, and `cohort_counts`, `describe_variable` and `qc_overview` show every count as `"<5"` or `"suppressed"`, whatever the rows, visits, observations or values behind them. A test runs every tool on the same filter selecting 0 people in one synthetic project and 3 in its twin, and requires byte-identical results.
  - Every other count from 0 to *k* − 1 is returned as `"<5"`, **zero included**: `"<5"` can mean none. The one exception is a **structural zero**: a kind of value (missing, QC-excluded, censored, text, no transform for log or square root) that a variable never has anywhere in the dataset version, a QC category or flag status with no flags at all, or a pair count that must be zero for that reason. It is 0 in every selection, so it says nothing about who was selected; it is shown as 0 and treated as known. Without this, a variable with no missing or flagged values anywhere would still have its group counts hidden behind always-empty cells. This covers participants, rows, observations, complete pairs, exclusion reasons, values not analysed, censored values, text codes and flags. Warnings quote no counts below *k*.
  - Nothing in a result's shape depends on whether a count is 0 or 1 to *k* − 1. Every group of the grouping variable (taken from the whole dataset version), every selected visit, every QC category and flag status, and every possible number of visits per participant is listed, empty or not. Whether a text column counts as free text is decided on the whole dataset version. Warnings about values left out (censored values, text, values with no transform) are given whenever the variable has such values in the dataset version, or whenever a transform is asked for, never because of the selection. Other warnings are given either always (pooled visits) or only when their count is at least *k* (rows with a group value at another visit). Box-Cox λ is estimated only from at least max(3, *k*) positive values; with fewer it is "not estimable (fewer than 5 positive values, possibly none, or no spread)". Exclusion reasons are two fixed buckets ("Visit not selected", "Did not match the filters"), not one per combination of failing conditions. Each is the difference of two row counts, so it is shown only when both of those are.
  - Censored values (`<0.5`) and short text codes (`QNS`) are named only when at least *k* participants in the selection have them. Any other censored value or code is counted under "(other …, counted only)". Category labels in `describe_variable` follow the same rule.
  - Group labels (`groupBy` in `summarize`, `compare_groups` and `principal_components`) are named only when at least *k* participants in the whole dataset version have them. Rarer labels are merged into one group, "(other groups, counted only)". `compare_groups` compares that group only if it holds at least *k* participants in the dataset version; otherwise it is listed under `withheldGroups`. Asking for a rare label, or a withheld merged group, by name in `groups` fails with the same message as a label that does not exist.
  - **Counts of observations are thresholded on people.** A QC category's observations span variables and visits, so one participant can give five or more: they are shown only when at least *k* participants contribute, and are otherwise `"suppressed"`, as for none. The same applies to the per-variable columns of `qc_overview` and the QC flags in `describe_variable` when several visits are selected. In `summarize`, `correlate`, `correlation_matrix` and `principal_components` on several pooled visits, every count of rows (a group's values analysed or not analysed, pair counts, complete and dropped rows, group sizes, rows missing per variable, influential points) is treated as empty when it comes from fewer than *k* participants: a group of 6 rows from 3 people is shown exactly as an empty group would be (`"suppressed"`), and statistics on it are refused or withheld as for a small group. In these pooled tables every hidden count is shown as `"suppressed"`. Statistics need at least *k* values from at least *k* participants.
  - **Complementary suppression.** Where a result reports parts that add up to a total (values not analysed in a group, pair counts, the participants seen at both visits in `change_between_visits` split by usability and group, up/down/unchanged, complete and dropped rows in PCA, a visit's counts in `describe_variable`), every part below *k* is hidden. If fewer than two parts are hidden, or the hidden parts are all equal, the next smallest value (with every part equal to it) is hidden too, until at least two parts with different values are hidden. Which parts are hidden depends only on their values, never on their order, and every hidden part in one table gets the same marker: `"<5"` when all are below *k*, otherwise `"suppressed"` (any value, small or large). A reader who knows this rule can swap the hidden values between the hidden parts without changing the result, so no hidden part has only one possible value; a test checks this by brute force over random tables. Sums of parts (a group's observations, a visit's included or censored count) are shown only when they can be worked out from what is shown anyway. The complete pairs behind a correlation (its df gives them) are never the ones hidden. A group's or visit's analysed count is protected like the other parts: when it is hidden, its summary is one fixed text whatever the values, because a summary (or the reason for withholding one) would tell whether the hidden count is below *k*, small or large, and so tell the hidden parts apart.
  - **One answer per selection.** Participants, rows, participants at each visit and visits per participant are one function of the selection, shared by every tool, so `cohort_counts`, `change_between_visits`, `describe_variable` and the rest show the same values for the same selection. With several visits these are sums of one partition of the participants by attendance pattern (the set of selected visits at which a person was seen; with two visits: only the first, only the second, both). Together they would give a pattern back by subtraction, so they are shown only when every attendance pattern, empty ones included, holds at least *k* participants. Otherwise all of them are `"suppressed"` and only the participants are shown. With three or more visits this is usually the case; select one visit at a time to see its participants.
  - **Minimum n for a distribution summary.** With few values, a summary gives the values back: with 5, the quartiles are the 2nd to 4th values and the mean and SD solve for the other two; with 6 or 7, the median interval ran from the lowest to the highest value. So a mean, SD, median, quartiles, intervals, skewness, geometric mean or Shapiro–Wilk p is computed only from at least max(10, 2*k*) values (`--min-summary-n` changes it). Below that, only n is returned (through the count rules), with the reason. This applies to `summarize`, `describe_variable` per visit, `compare_groups` (each group), `change_between_visits` (each group's change), `correlate` and `correlation_matrix` (pairs), and `principal_components` (rows used and group mean scores). Above it: when all values are equal (SD 0) the summary says so and the value is withheld unless extremes may be returned; when at least half are equal (Q1 = Q3) the median and quartiles are withheld; a median interval is withheld when an end is one of the two lowest or highest values. Tests replay the 5- and 6-value reconstructions and show they now fail.
  - **Overlapping counts.** Pair counts in `correlation_matrix` overlap each other and the selection's rows (rows − n is the rows missing either variable; two n sharing a variable differ by the rows that have one and not the other). The diagonal is no longer returned. The pair counts are shown only when no difference of two, or sum of two minus a third, or a third minus two, among them and the selection's rows falls between 1 and *k* − 1; otherwise every n is `"suppressed"`. With pooled visits they are never shown. Coefficients are still shown when the pair has at least the minimum summary n from at least *k* participants. The same check is applied to the counts of rows missing per variable in `principal_components` (with the rows, complete and dropped rows). A test helper searches each result's counts for such combinations and finds none in `correlation_matrix`, `principal_components` and `describe_variable`.
  - **PCA group mean scores.** Scores are centred, so the groups' sizes times their means add up to zero. A group's means are withheld when its size is not shown exactly or it has fewer than *k* rows or participants. If that leaves exactly one group withheld, the means of the smallest group shown are withheld as well, so the hidden means cannot be solved for.
- **What suppression does not stop.**
  - **Differencing across queries.** Suppression works within one result. Two queries whose filters differ by one person (`Age < 70` and `Age < 71`, or a filter and no filter) give two exact counts, means or medians whose difference is that person. Asking for one visit at a time gives the participants at each visit, which the attendance-pattern rule hides within one multi-visit result. Sliding a range filter over groups of five or more can isolate individuals. There is no query budget and no check for overlapping queries.
  - **Zeros next to a correlation's df.** When the complete pairs (from the df) equal the rows, the other pair counts are known to be zero. Structural zeros are shown on purpose; they describe the dataset version, not the selection.
  - **Larger combinations.** The overlap check looks at combinations of up to three counts within one result. Longer chains, and combinations across results, are not checked.
  - **Bounds.** A reader can still learn ranges: `"<5"` beside a total says the hidden parts add up to the difference, and `"<5"` itself says each is below 5. The rules guarantee only that no hidden count has a single possible value given the numbers in the same table. Different tables in one result that share totals (a visit's counts and the QC flag totals, the PCA group sizes and their means) are protected one table at a time.
- **Free text passes through by default:** comments on column headers, the curator's study context, saved-view names and descriptions, and the project name are returned as written, because that text is how a workbook explains itself. Keep identifying details out of them, or start the server with `--withhold-free-text` to withhold all of it (header comments are then only counted, and saved views are referred to by id).
- These rules reduce risk but are **not anonymisation**. Treat the conversation as containing study data. Using the server on a real project is still an IRB and data use agreement decision.
- **Read-only:** the server opens the database read-only, never takes the project lock and cannot change anything. It works while the app has the project open, and it picks up curation changes made in the app on the next call.
- **Access log:** every call is appended to `mcp-access.jsonl` in the project folder: tool name, arguments, success and result size, never results. Turn it off with `--no-access-log`.

## Build

```bash
npm run build:mcp
```

This writes one self-contained file, `out/mcp/server.js`. It needs Node.js 22.13 or later (for `node:sqlite`) and no `node_modules`.

## Connect

Use absolute paths. Desktop apps often cannot see a Node installed with nvm or Homebrew, so give the full path to `node` (run `which node`).

**Claude Desktop:** add this to `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "bari-cns": {
      "command": "/usr/local/bin/node",
      "args": ["/path/to/bari-cns-workspace/out/mcp/server.js", "--project", "/path/to/My Study.bariproj"]
    }
  }
}
```

**Claude Code:**

```bash
claude mcp add bari-cns -- node /path/to/bari-cns-workspace/out/mcp/server.js --project "/path/to/My Study.bariproj"
```

**Inspect by hand:**

```bash
npx @modelcontextprotocol/inspector node out/mcp/server.js --project "/path/to/My Study.bariproj"
```

Options: `--project <dir>` (or the `BARI_PROJECT` environment variable), `--min-cell-size <n>` (default 5), `--min-summary-n <n>` (fewest values for a distribution summary; default max(10, 2 × min cell size)), `--show-extremes` (return minimum and maximum for variables that are not quasi-identifiers), `--withhold-free-text`, `--no-access-log`.

After an app update that changes the project database, the server refuses the project until the app has opened it once. Projects last opened in the 0.3.1 installer use an older schema, which only 0.4.0 or newer can upgrade; after that, 0.3.1 can no longer open them.

## What the assistant gets

**Instructions**, sent when it connects: how the data is laid out, the rules for missing and censored values, QC policy, metadata status, privacy and reporting.

**Tools** (all read-only):

| Tool | Purpose |
| --- | --- |
| `get_study_overview` | Dataset versions, visits, variable groups, covariates, QC totals, open curation items, study context |
| `search_variables` | Fuzzy search by name, alias, group, unit or definition; returns the keys other tools take |
| `describe_variable` | Metadata with status and provenance, aliases, source attribution, header comments, per-visit counts and statistics |
| `cohort_counts` | What a selection keeps, per visit, and why rows were excluded |
| `summarize` | Descriptive statistics, optionally by group and transform (log2, log10, sqrt, Box-Cox, centre, z-score, rank; Box-Cox states its λ in the warnings) |
| `compare_groups` | Welch t, Hedges g and Mann–Whitney (2 groups); Welch and classic ANOVA, Kruskal–Wallis and Holm-adjusted pairwise tests (3 or more groups) |
| `correlate` | Spearman, Pearson or Kendall with CI, plus an OLS fit |
| `correlation_matrix` | Pairwise-complete coefficients and the strongest pairs |
| `principal_components` | Variance explained, top loadings, dropped rows and which variables cause the gaps, group mean scores |
| `change_between_visits` | Within-participant change between two visits, paired by participant (descriptive) |
| `qc_overview` | QC flags by category and status, and the variables most affected |
| `list_saved_views` | Researchers' saved views; pass `savedView` to other tools to reuse a view's selection |

Every analysis tool takes the same selection fields: `datasetVersion`, `visits`, `where` (filters), `match`, `qcExclude`, or `savedView`. Every result includes a `selection` block (dataset version, metadata version, visits, filter, QC policy, n) so the analysis can be rebuilt in the app, and a `warnings` list. Warnings cover censoring, repeated visits per participant, covariates recorded at only one visit, complete-case losses and untransformable values.

The repeated-visits check is the app's own independence guard (`src/core/independence.ts`). The app refuses to run tests on a selection in which a participant contributes more than one visit. The server still returns the result with a warning, so the assistant must act on it. Analyses run through the server are not written to the app's analysis register (the server is read-only), so they are missing from its count of tests.

**Resources:** `bari://guide` (how to read the data) and `bari://data-dictionary` (every variable, as CSV).

**Prompt:** `exploratory_analysis`, a step-by-step workflow for a research question.

## Limits

- Statistics are exploratory and not adjusted across a conversation. Paired significance tests, mixed models and covariate adjustment are not offered: they have not been validated against R yet.
- Only aggregate mode exists. A pseudonymous row-level mode, and writing saved views back to the app, are possible later additions.

## Development

The code is in `src/mcp/`: `workspace.ts` (read-only project and snapshot cache), `tools.ts` (tool logic and privacy rules), `guide.ts` (instructions, guide and prompt), `server.ts` (MCP registration) and `main.ts` (stdio entry point). `disclosure.ts` holds the suppression rules as pure functions. `tests/mcp.test.ts` drives the server through an in-memory MCP client on synthetic data. It checks results against the core statistics, suppression, read-only access, and that no participant identifier appears in any output. `tests/mcpDisclosure.test.ts` attacks the suppression: it bisects a filter and checks that 0 and 1 to 4 selected people give identical answers in every tool, runs every tool on twin projects where the same filter selects 0 or 3 people (one visit and two) and requires byte-identical results and identical warnings, checks on twin projects that a group or count of rows from 3 people over two visits reads exactly as an empty one in `summarize`, `compare_groups`, `correlate` and `principal_components`, checks that every tool reports the same selection counts, works out every hidden count it can from the other numbers in a result, and runs the complementary-suppression rule over random tables, including a brute-force reader who knows the rule.
