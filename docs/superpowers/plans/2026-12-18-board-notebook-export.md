# Board notebook export Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Export a saved board as a folder with per-chart PNGs, per-chart data CSVs, per-chart Python files and one Jupyter notebook whose code cells redraw every chart with the app's semantics.

**Architecture:** A pure generator in `src/core/boardNotebook.ts` turns (snapshot, selection, chart) into CSV text and Python code and assembles the notebook. `src/main/boardExport.ts` loads the board and views from the database, recomputes everything, adds the renderer's PNGs and writes the folder. The board's Download menu gets a "Notebook package…" dialog.

**Tech Stack:** TypeScript (core/main/renderer), Electron IPC + zod, Vitest; generated code: Python 3, pandas, numpy, matplotlib, scipy (CI overlays only).

**Spec:** `docs/superpowers/specs/2026-12-18-board-notebook-export-design.md`

## Global Constraints

- No participant source IDs in any written file or image: pseudonyms (`P-…` project, `R-…` random).
- Missing ≠ 0, censored ≠ its bound; QC-excluded values unavailable; nothing imputed.
- Main process never trusts renderer data except the drawn PNGs.
- No network; no new runtime dependency.
- Docs: British spelling, plain sentences; CHANGELOG Unreleased, STATUS, README "What works", test counts.

## Review Focus

- A board with a deleted view, a note, a table card, and a chart whose PCA cannot be computed → skipped/explained, never a crash. (Test in Task 1.)
- Variable labels / board names with quotes, backslashes, newlines, non-ASCII → valid Python string literals and safe file names. (Task 1: `pyString` test + slug test.)
- Log axis with non-positive values, forced bounds, Box-Cox λ not estimable → same drops as the app. (Task 2 Python parity.)
- Participant contributing several visits → overlays not drawn, matching `overlaysAllowed`. (Task 2.)
- Quasi-identifier variable used by a chart → export refused unless confirmed. (Task 3.)

---

### Task 1: Generator (`src/core/boardNotebook.ts`)

**Files:** Create `src/core/boardNotebook.ts`, `tests/boardNotebook.test.ts`.

**Produces:**
- `chartVariables(chart: Required<ChartConfig>): string[]` — keys a chart uses.
- `chartCsv(sel, keys, keyFor): string` — columns `participant, visit, visit_order`, then per key `k, k__kind, k__raw, k__qc`.
- `chartPython(input: ChartCodeInput): string` — self-contained cell.
- `buildBoardPackage(input: BoardPackageInput): BoardPackage` — `{ files: Record<string,string>, charts: ChartEntry[], skipped: {title, reason}[], notebook: string }`; images passed in as base64 by card id.
- `pyString(s)`, `slugify(s)`.

- [ ] Tests: CSV omits unselected rows, writes pseudonyms not source IDs, blank value for censored/missing with kind recorded; python code contains `DATA_DIR`, reads its CSV, and contains no source ID; notebook JSON parses as nbformat 4 with attachments; deleted view → skipped.
- [ ] Implement; run `npx vitest run tests/boardNotebook.test.ts`; commit.

### Task 2: Python parity test

**Files:** Create `tests/boardNotebookPython.test.ts` (skips when `python3 -c "import pandas, matplotlib, scipy"` fails).

- [ ] For each chart type on the synthetic fixture (distribution box/histogram with group + colour + log + bounds + Box-Cox, scatter with fit/bands + log + transforms, PCA + vectors, correlation pearson/spearman, heatmap, table), run the generated code with `MPLBACKEND=Agg` and a `BARI_PARITY` dump of the drawn numbers; compare with `distributionData`/`scatterData`/`pcaPlot`/`correlationFromSelection`/`heatmapData`/`linearFit` to 1e-9.
- [ ] Execute the whole notebook with nbclient when available.
- [ ] Commit.

### Task 3: Main process + IPC

**Files:** Create `src/main/boardExport.ts`; modify `src/shared/channels.ts`, `src/shared/ipc.ts`, `src/main/index.ts`; test `tests/boardExport.test.ts`.

**Produces:** `previewBoardExport(project, boardId, opts)`, `writeBoardExport(project, boardId, opts, images, destDir, author)`; channels `export:boardPreview`, `export:board`.

- [ ] Tests on a synthetic project: folder written with expected files; manifest SHA-256s match; refused when a quasi-identifier is unconfirmed; refuses an existing non-empty folder; audit + export_record rows.
- [ ] Implement; commit.

### Task 4: Renderer

**Files:** Modify `src/renderer/src/components/Board.tsx`, `chartOptions.ts` (heatmap `hideRowLabels`), `EChart.tsx` (offscreen render helper).

- [ ] "Notebook package…" in Download menu → dialog with preview, key mode, quasi-identifier confirmation, Export; saves layout first; images from offscreen renders with participant labels hidden.
- [ ] E2E: extend the board spec to export and check files. Commit.

### Task 5: Docs

- [ ] USER_GUIDE section, CHANGELOG Unreleased, STATUS, README table, test counts (README, DEVELOPING, STATUS, VALIDATION). Commit, push, PR.
