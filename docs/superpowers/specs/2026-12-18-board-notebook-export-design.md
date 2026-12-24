# Board export: images plus a Jupyter notebook that redraws every chart

Status: agreed in conversation on 2026-12-18 (researcher's request; "keep working until it's done").

## Why

Today a board downloads as one SVG or PNG of the whole canvas. A researcher who wants to carry the charts on in
Python (or hand them to someone who will) has no per-chart image and no code. The request: a clean export of every
visual on a saved board, with images and a code chunk that recreates each chart when pasted into a Jupyter notebook.

## Decisions taken with the researcher

- The code reads data **written by the export** (option B), with the app's interpretation already applied: censored
  values marked, QC flags in their own column, missing blank. It does not re-read the source workbook.
- **Python**: pandas, numpy, matplotlib (scipy only where a confidence interval needs a t quantile).
- The code must keep the app's behaviour: display transforms, QC point shapes, missing ≠ 0, censored ≠ its bound,
  QC policy, log axes, forced axis bounds, colour-by, the independence guard on overlays.
- Output: a notebook plus separate PNGs (and one `.py` per chart for pasting).

## Goals

- One click on a board → a folder:
  ```
  <Board name>/
    README.md                 what is here, how to run, what the code does and does not redo
    <board name>.ipynb        title + one markdown cell (app image, selection, notices) and one code cell per chart; notes as markdown
    board.png                 the whole board
    charts/NN-<slug>.png      each chart as drawn in the app (2×)
    charts/NN-<slug>.py       the same code as the notebook cell, for pasting anywhere
    data/NN-<slug>.csv        exactly the rows that chart's selection includes, only the variables it uses
    manifest.json             versions, fingerprints, file SHA-256s, integrity chain head
  ```
- Each code cell is **self-contained**: imports, `DATA_DIR`, reads its own CSV, applies the QC policy, transforms,
  draws. Pasting one cell into any notebook works once `DATA_DIR` points at the folder.
- Every chart type on a board: distribution (box + points, histogram), scatter (+ fit line, confidence and
  prediction bands), PCA (scores, biplot vectors), correlation matrix, heatmap, table.
- Numbers the Python code draws agree with the app's: checked by a test that runs the generated code.

## Non-goals

- No statistical tests or p-values in the notebook (the app's statistics panel and register stay the source of those).
- No re-implementation of the cohort filter in Python: the CSV holds exactly the selected rows; the filter is
  described in the cell's header.
- No Python bundled with the app, nothing executed by the app.

## Anti-goals

- Participant identifiers leaving the app: keys are pseudonyms (project pseudonym by default, or random per export);
  the heatmap image drawn for export hides participant labels; the notebook labels rows with pseudonyms.
- Code that silently differs from the app (e.g. imputes, drops censored values into zeros, or recomputes Box-Cox λ
  differently).
- Trusting the renderer: the main process reads the board layout and views from the database, recomputes every
  selection, builds the data, code and manifest. Only the drawn PNGs come from the renderer.

## Approach

Pure generator in `src/core/boardNotebook.ts` (snapshot + selection + chart → CSV text, Python code, notebook JSON),
called by `src/main/boardExport.ts`, which loads the board and its views, builds snapshots, derives pseudonyms,
writes the folder atomically (`.partial` then rename) and records an `export_record` row and an audit entry.
Two IPC channels: `export:boardPreview` (files, rows, participants, skipped cards, quasi-identifiers) and
`export:board` (images + options; opens the folder dialog in main). The board's Download menu gets
"Notebook package…", which shows the preview, asks for confirmation of any quasi-identifier, then exports.

Box-Cox λ is estimated in the app and written into the code as a constant (with a comment), so the drawing matches
exactly. Every other transform is recomputed in Python from the CSV.

Alternatives rejected: Python reads the source workbook (would re-implement the importer and lose curation);
code reads a separate context package (two exports to keep in step).

## Left to the builder

CSV column naming, helper layout inside cells, matplotlib styling details (follow the chart's ChartStyle colours,
font size, point size and opacity, grid, title/subtitle).
