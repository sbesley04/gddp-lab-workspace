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

- **Small-cell suppression:** the minimum cell size *k* is 5 by default; change it with `--min-cell-size`. The rules are fixed; no option turns them off.
  - Selections and groups with fewer than *k* participants get no statistics. The error for an empty selection is word for word the one for a selection of 1 to *k* − 1 people.
  - Every other count from 0 to *k* − 1 is returned as `"<5"`, **zero included**: `"<5"` can mean none. This covers participants, rows, observations, complete pairs, exclusion reasons, values not analysed, censored values, text codes, flags, and counts quoted inside warnings.
  - Nothing in a result's shape depends on whether a count is 0 or 1 to *k* − 1. Every group of the grouping variable (taken from the whole dataset version), every selected visit, every QC category and flag status, and every possible number of visits per participant is listed, empty or not. Whether a text column counts as free text is decided on the whole dataset version. A warning that would quote a small count (censored values left out, untransformable values, rows with a group value at another visit, participants seen at several visits) is either given without the count or only when the count is at least *k*. Exclusion reasons are two fixed buckets ("Visit not selected", "Did not match the filters"), not one per combination of failing conditions.
  - Censored values (`<0.5`) and short text codes (`QNS`) are named only when at least *k* participants in the selection have them. Any other censored value or code is counted under "(other …, counted only)". Category labels in `describe_variable` follow the same rule.
  - Group labels (`groupBy` in `summarize`, `compare_groups` and `principal_components`) are named only when at least *k* participants in the whole dataset version have them. Rarer labels are merged into one group, "(other groups, counted only)". `compare_groups` compares that group only if it holds at least *k* participants in the dataset version; otherwise it is listed under `withheldGroups`. Asking for a rare label, or a withheld merged group, by name in `groups` fails with the same message as a label that does not exist.
  - **Complementary suppression.** Where a result reports parts that add up to a total (values not analysed in a group, pair counts, visit patterns in `change_between_visits`, up/down/unchanged, complete and dropped rows in PCA, a visit's counts in `describe_variable`), the server checks that no part shown as `"<5"` could be worked out from the total and the other parts. If one could (for example one small part beside exact ones), it hides the next smallest part(s) too, and every hidden part in that table is then shown as `"suppressed"`. `"suppressed"` can be any value, small or large. A count that would reveal a hidden one is hidden as well: a group's observations and participants (when its parts include a hidden one and they cannot be worked out anyway), PCA group mean scores (scores are centred, so the means give the group's size), a variable's per-visit flagged count when the included count is hidden, and the selection's row count when it would give a hidden visit pattern. Counts that a test already reveals (the n behind a mean, the complete pairs behind a correlation's df) are never the ones hidden.
  - With several visits, participants and rows together say how many people were seen at how many visits (with two visits, rows − participants attended both). The row count is therefore shown only when every "seen at *j* visits" count is at least *k*; otherwise it is `"suppressed"`.
- **What suppression does not stop.**
  - **Differencing across queries.** Suppression works within one result. Two queries whose filters differ by one person (`Age < 70` and `Age < 71`, or a filter and no filter) give two exact counts, means or medians whose difference is that person. Sliding a range filter over groups of five or more can isolate individuals. There is no query budget and no check for overlapping queries.
  - **Zeros next to an n.** When a test's n equals the total it belongs to (every row has a value), the other parts are known to be zero.
  - **Bounds.** A reader can still learn ranges: `"<5"` beside a total says the parts add up to the difference. The rules only guarantee that no hidden count is pinned to one value by the numbers in the same result. Different tables in one result that share totals (for example per-visit counts and selection-wide flag totals) are protected one table at a time.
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
      "args": ["/path/to/BARILabData/out/mcp/server.js", "--project", "/path/to/My Study.bariproj"]
    }
  }
}
```

**Claude Code:**

```bash
claude mcp add bari-cns -- node /path/to/BARILabData/out/mcp/server.js --project "/path/to/My Study.bariproj"
```

**Inspect by hand:**

```bash
npx @modelcontextprotocol/inspector node out/mcp/server.js --project "/path/to/My Study.bariproj"
```

Options: `--project <dir>` (or the `BARI_PROJECT` environment variable), `--min-cell-size <n>` (default 5), `--show-extremes` (return minimum and maximum for variables that are not quasi-identifiers), `--withhold-free-text`, `--no-access-log`.

After an app update that changes the project database, the server refuses the project until the app has opened it once.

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

The code is in `src/mcp/`: `workspace.ts` (read-only project and snapshot cache), `tools.ts` (tool logic and privacy rules), `guide.ts` (instructions, guide and prompt), `server.ts` (MCP registration) and `main.ts` (stdio entry point). `disclosure.ts` holds the suppression rules as pure functions. `tests/mcp.test.ts` drives the server through an in-memory MCP client on synthetic data. It checks results against the core statistics, suppression, read-only access, and that no participant identifier appears in any output. `tests/mcpDisclosure.test.ts` attacks the suppression: it bisects a filter and checks that 0 and 1 to 4 selected people give identical answers in every tool, works out every hidden count it can from the other numbers in a result, and runs the complementary-suppression rule over random tables.
