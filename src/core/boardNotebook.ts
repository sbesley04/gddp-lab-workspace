// Board notebook export: for every chart on a saved board, a data CSV with exactly the rows its selection includes,
// a self-contained Python cell that redraws it, and one Jupyter notebook that holds them all with the app's images.
// Pure: snapshots, pseudonyms and images are handed in by the main process, which also writes the files.

import type { ChartConfig, ChartStyle, DatasetSnapshot, SelectionSpec, VariableInfo } from './types'
import { overlaysAllowed } from './analysisRun'
import { computeSelection, describeFilter, filterVariables, getObservation, type SelectionResult } from './selection'
import { distributionData, numericColumn, scatterData } from './chartData'
import { transformParams, transformedVariable, type TransformId } from './transforms'
import { normalizeChart } from './chartStyle'
import { pcaPlot } from './pca'
import { heatmapData } from './matrix'
import { toCsv } from './csv'
import { axisTitle, label, qcPolicyText } from './labels'
import { shortFingerprint } from './provenance'
import { countOf } from './reportFormat'
import { CATEGORIES, DIVERGING, DRAWING, HISTOGRAM_BINS, IMPORTS, JITTER, LINEAR_FIT, MEAN_CI, TRANSFORM, VALUES, comment, py } from './boardNotebookPython'

export const BOARD_EXPORT_SCHEMA = 'bari-board-notebook/1'

export type BoardKeyMode = 'project_pseudonym' | 'random_per_export'

export interface BoardNoteCard {
  kind: 'note'
  id: string
  x: number
  y: number
  text: string
}

export interface BoardViewCard {
  kind: 'view'
  id: string
  x: number
  y: number
  w: number
  h: number
  /** Null when the saved view was deleted. */
  view: {
    id: string
    name: string
    datasetVersionNumber: number
    metadataVersion: number
    metadataChangedSince: number
    spec: { selection: SelectionSpec; chart: ChartConfig }
  } | null
  /** The style the board draws this card with (card style, else board style); null = the view's own. */
  style: ChartStyle | null
  snapshot: DatasetSnapshot | null
  /** Full analysis-log fingerprint of the view, computed by the main process. */
  fingerprint: string | null
}

export type BoardCardInput = BoardNoteCard | BoardViewCard

export interface BoardPackageInput {
  boardName: string
  createdAt: string
  appVersion: string
  keyMode: BoardKeyMode
  keyFor: (participantId: string) => string
  cards: BoardCardInput[]
  /** PNG bytes as base64 (no data: prefix) by card id, as drawn in the app. Optional: a preview builds without them. */
  images?: Record<string, string>
  /** Part of a paper export: the images and the manifest are elsewhere in that folder, so the text does not promise them here. */
  inPaper?: boolean
  /** The whole board as a base64 PNG. */
  boardImage?: string | null
}

export type EffectiveType = 'distribution' | 'histogram' | 'scatter' | 'pca' | 'correlation' | 'heatmap' | 'table'

export interface BoardChartEntry {
  cardId: string
  number: number
  name: string
  type: EffectiveType
  slug: string
  data: string
  code: string
  image: string | null
  rows: number
  participants: number
  variables: string[]
  quasiIdentifiers: string[]
  datasetVersionNumber: number
  metadataVersion: number
  fingerprint: string | null
}

export interface BoardPackage {
  folderName: string
  notebookName: string
  /** Text files by path relative to the export folder (CSV, Python, notebook, README). Images are added by the caller. */
  files: Record<string, string>
  charts: BoardChartEntry[]
  notes: number
  skipped: { title: string; reason: string }[]
  /** Rows and distinct participants across every chart CSV. */
  rows: number
  participants: number
  quasiIdentifiers: { key: string; label: string }[]
}

/** File-name part: lower case letters, digits and dashes, at most 40 characters. */
export function slugify(s: string): string {
  const out = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')
  return out || 'chart'
}

/** A folder name that is valid on macOS and Windows. */
export function safeFolderName(s: string): string {
  const out = s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/[. ]+$/, '').trim().slice(0, 80)
  return out || 'Board'
}

/** Which chart the board draws for a view, with the same fallbacks as the board card (Board.tsx ViewChart). */
export function effectiveType(chart: Required<ChartConfig>, byKey: Map<string, VariableInfo>): EffectiveType {
  const has = (k: string | null) => !!k && byKey.has(k)
  const set = chart.variableSet.filter((k) => byKey.has(k))
  if (chart.type === 'distribution' && has(chart.measureKey)) return chart.distStyle === 'histogram' ? 'histogram' : 'distribution'
  if (chart.type === 'correlation') return set.length >= 2 ? 'correlation' : 'table'
  if (chart.type === 'heatmap') return set.length >= 1 ? 'heatmap' : 'table'
  if (chart.type === 'pca') return 'pca'
  if (chart.type === 'scatter' && has(chart.measureKey) && has(chart.compareKey)) return 'scatter'
  return 'table'
}

function tableKeys(chart: Required<ChartConfig>): string[] {
  return (chart.tableColumns.length ? chart.tableColumns : [chart.measureKey, chart.compareKey, chart.groupKey]).filter((k): k is string => !!k)
}

/** Variable keys a chart reads, in a stable order, without duplicates. */
export function chartVariables(chart: Required<ChartConfig>, type: EffectiveType, byKey: Map<string, VariableInfo>): string[] {
  const keys: (string | null)[] = []
  if (type === 'distribution') keys.push(chart.measureKey, chart.groupKey, chart.colorKey)
  else if (type === 'histogram') keys.push(chart.measureKey, chart.groupKey)
  else if (type === 'scatter') keys.push(chart.compareKey, chart.measureKey, chart.colorKey)
  else if (type === 'pca' || type === 'heatmap') keys.push(...chart.variableSet, chart.colorKey)
  else if (type === 'correlation') keys.push(...chart.variableSet)
  else keys.push(...tableKeys(chart))
  return [...new Set(keys.filter((k): k is string => !!k && byKey.has(k)))]
}

function visitName(snapshot: DatasetSnapshot, visitId: string) {
  return snapshot.visits.find((v) => v.id === visitId)
}

/**
 * The CSV a chart's code reads: one line per selected row, in selection order. Per variable: the number (blank unless
 * the value is a number), its kind (number, censored, text or missing), the source text and the QC categories of its
 * flags (curator-rejected flags left out, as in the app). The QC policy is applied by the code, so it stays visible.
 */
export function chartCsv(sel: SelectionResult, keys: string[], keyFor: (pid: string) => string): string {
  const snapshot = sel.ctx.snapshot
  const vars = keys.map((k) => sel.ctx.varByKey.get(k)!)
  const header = ['participant', 'visit', 'visit_order', ...vars.flatMap((v) => [v.key, `${v.key}__kind`, `${v.key}__raw`, `${v.key}__qc`])]
  const lines: (string | number | null)[][] = [header]
  for (const row of sel.rows) {
    const r = snapshot.rows[row]
    const visit = visitName(snapshot, r.visitId)
    const line: (string | number | null)[] = [keyFor(r.participantId), visit?.name ?? r.visitId, visit?.order ?? null]
    for (const v of vars) {
      const o = getObservation(sel.ctx, row, v.index)
      const cats = [...new Set(o.flags.map((f) => f.category).filter((c): c is NonNullable<typeof c> => !!c))].sort()
      line.push(o.value.k === 'number' ? o.value.v : null, o.value.k, o.value.k === 'missing' ? null : o.value.raw, cats.join(';') || null)
    }
    lines.push(line)
  }
  return toCsv(lines).text
}

// ---------------------------------------------------------------- code

const FONT_FAMILY: Record<ChartStyle['font'], string> = { system: 'sans-serif', sans: 'sans-serif', serif: 'serif', mono: 'monospace' }

function styleDict(style: ChartStyle): string {
  const dark = style.background === 'black'
  const text = style.textColor ?? (dark ? '#f3f4f6' : '#111827')
  return py({
    point: style.pointColor,
    flag: style.flagColor,
    unresolved: style.unresolvedColor,
    box: style.preset === 'glass' ? '#475569' : style.boxColor,
    fit: style.fitColor,
    text,
    text2: style.textColor ?? (dark ? '#cbd5e1' : '#4b5563'),
    grid: dark ? '#3a3f4a' : '#e2e5ea',
    background: dark ? '#0b0f17' : '#ffffff',
    font_family: FONT_FAMILY[style.font],
    font_size: style.fontSize,
    point_size: style.pointSize,
    opacity: style.pointOpacity,
    show_grid: style.showGrid,
    show_title: style.showTitle,
    show_subtitle: style.showSubtitle,
    box_fill: style.boxFill
  })
}

interface CodeContext {
  number: number
  name: string
  boardName: string
  csvPath: string
  sel: SelectionResult
  spec: SelectionSpec
  chart: Required<ChartConfig>
  type: EffectiveType
  byKey: Map<string, VariableInfo>
  view: NonNullable<BoardViewCard['view']>
  fingerprint: string | null
  subtitle: string
  width: number
  height: number
}

function header(c: CodeContext, what: string): string {
  const snapshot = c.sel.ctx.snapshot
  const visits = c.spec.visitIds === 'all' ? 'all visits' : c.spec.visitIds.map((id) => visitName(snapshot, id)?.name ?? id).join(', ')
  const filter = describeFilter(c.sel.ctx, c.spec.filter)
  return [
    comment(`${c.number}. ${c.name} (${what})`),
    comment(`From the BARI-CNS board "${c.boardName}". Saved view pinned to dataset v${c.view.datasetVersionNumber}, metadata rev. ${c.view.metadataVersion}${c.fingerprint ? `; analysis fingerprint ${shortFingerprint(c.fingerprint)}` : ''}.`),
    comment(`Rows: ${c.sel.rows.length} (${c.sel.participantIds.length} participants), exactly the app's selection: ${visits}; cohort filter: ${filter === 'All rows' ? 'none' : filter}.`),
    comment(`QC policy: ${qcPolicyText(c.spec.qc.exclude)}. Kept values with a QC flag are triangles; unresolved formatting is an open diamond.`),
    comment('Nothing is imputed: missing, censored ("<0.5") and text values are left out and never turned into numbers.'),
    comment('Participants are pseudonymised keys, not study IDs.')
  ].join('\n')
}

function preamble(c: CodeContext, blocks: string[]): string {
  return [
    IMPORTS,
    '',
    'DATA_DIR = Path(".")  # the exported board folder; change this if you paste the cell elsewhere',
    `df = pd.read_csv(DATA_DIR / ${py(c.csvPath)}, dtype=str, keep_default_na=False)`,
    '',
    '# QC categories whose flagged values this view excludes (its saved QC policy). Remove one to see its effect.',
    `QC_EXCLUDE = ${pySet(c.spec.qc.exclude)}`,
    `STYLE = ${styleDict(c.chart.style)}`,
    ...blocks
  ].join('\n')
}

const pySet = (xs: string[]) => (xs.length ? `{${xs.map(py).join(', ')}}` : 'set()')

function lambdaFor(sel: SelectionResult, key: string | null, tf: TransformId): number | null {
  if (tf !== 'boxcox' || !key) return null
  const v = sel.ctx.varByKey.get(key)
  if (!v) return null
  return transformParams('boxcox', numericColumn(sel, v.index))!.lambda
}

const lambdaComment = (tf: TransformId) =>
  tf === 'boxcox' ? '  # estimated in the app by maximum likelihood from this selection (None: not estimable)' : ''

function distributionCode(c: CodeContext): string {
  const { chart, sel, byKey } = c
  const m = byKey.get(chart.measureKey!)!
  const g = chart.groupKey ? byKey.get(chart.groupKey) ?? null : null
  const cv = chart.colorKey ? byKey.get(chart.colorKey) ?? null : null
  const data = distributionData(sel, m.index, g?.index ?? null, chart.yScale, { transform: chart.transformMeasure, colorVar: cv?.index ?? null })
  const meanCi = chart.analysis.requested && chart.analysis.meanCi
  const blocks = [VALUES, ...(g || cv ? [CATEGORIES] : []), TRANSFORM, DRAWING, JITTER, ...(meanCi ? [MEAN_CI] : [])]
  return `${header(c, 'box plot with points')}
${preamble(c, blocks)}
MEASURE = ${py(m.key)}
GROUP = ${py(g?.key ?? null)}
COLOUR = ${py(cv?.key ?? null)}
TRANSFORM = ${py(chart.transformMeasure)}
BOXCOX_LAMBDA = ${py(lambdaFor(sel, m.key, chart.transformMeasure))}${lambdaComment(chart.transformMeasure)}
Y_SCALE = ${py(chart.yScale)}
Y_MIN, Y_MAX = ${py(chart.yMin)}, ${py(chart.yMax)}  # forced axis bounds; points outside are counted, not drawn
SHOW_MEAN_CI = ${py(meanCi)}
GROUP_ORDER = ${py(data.groups.map((x) => x.label))}
COLOUR_ORDER = ${py(data.categories)}
TITLE = ${py(axisTitle(transformedVariable(m, chart.transformMeasure)))}
SUBTITLE = ${py(c.subtitle)}
Y_LABEL = TITLE
X_LABEL = ${py(g ? label(g) : '')}
COLOUR_TITLE = ${py(cv ? label(cv) : null)}

raw = usable(MEASURE)
y = transform(raw, TRANSFORM, BOXCOX_LAMBDA)
undefined = raw.notna() & y.isna()  # the transform cannot define these values; they leave the chart
groups = category(GROUP) if GROUP else pd.Series("All selected", index=df.index)
order = ordered(groups, GROUP_ORDER) if GROUP else ["All selected"]
colours = category_colours(ordered(category(COLOUR)[y.notna()], COLOUR_ORDER)) if COLOUR else None
point_colour = category(COLOUR).map(colours) if COLOUR else None
is_flagged, is_unresolved = flagged(MEASURE), unresolved(MEASURE)

fig, ax = new_figure(${py(c.width)}, ${py(c.height)})
plot_data = {"groups": [], "transform_dropped": int(undefined.sum()), "outside_bounds": 0}
n_flag = n_unres = 0
drawn_ids = []
for i, g in enumerate(order):
    in_group = (groups == g) & y.notna()
    values = y[in_group]
    shown = in_group & (y > 0) if Y_SCALE == "log" else in_group  # a log axis cannot show values <= 0
    box = None
    if len(values) and not (Y_SCALE == "log" and (values <= 0).any()):
        box = np.percentile(values, [0, 25, 50, 75, 100])  # quartiles as R type 7; whiskers at min and max
        lo, hi = (-np.inf if Y_MIN is None else Y_MIN), (np.inf if Y_MAX is None else Y_MAX)
        q = np.clip(box, lo, hi)
        ax.bxp([{"whislo": q[0], "q1": q[1], "med": q[2], "q3": q[3], "whishi": q[4], "fliers": []}], positions=[i],
               widths=0.45, showfliers=False, patch_artist=True, zorder=1,
               boxprops={"facecolor": STYLE["box"] + "2e" if STYLE["box_fill"] else "none", "edgecolor": STYLE["box"]},
               whiskerprops={"color": STYLE["box"]}, capprops={"color": STYLE["box"]}, medianprops={"color": STYLE["box"]})
    drawn_ids += list(df.loc[shown, "participant"])
    visible = shown & in_bounds(y, Y_MIN, Y_MAX)
    plot_data["outside_bounds"] += int((shown & ~visible).sum())
    positions = np.flatnonzero(visible.to_numpy())
    xs = i + jitter(positions + 1) * 0.12
    f, u = draw_points(ax, xs, y[visible], is_flagged[visible], is_unresolved[visible],
                       None if point_colour is None else point_colour[visible])
    n_flag, n_unres = n_flag + f, n_unres + u
    plot_data["groups"].append({"label": g, "n": int(len(values)), "box": None if box is None else box.tolist(),
                                "points": y[shown].tolist()})

# A confidence interval assumes independent observations: not drawn when a participant contributes several rows.
independent = not pd.Series(drawn_ids).duplicated().any()
plot_data["overlays_drawn"] = bool(SHOW_MEAN_CI and independent)
if SHOW_MEAN_CI and not independent:
    print("Mean ± 95% CI not drawn: some participants contribute more than one visit. Restrict the selection to one visit.")
if SHOW_MEAN_CI and independent:
    for i, g in enumerate(order):
        values = y[(groups == g) & y.notna()]  # every value of the group, as in the app's results text
        ci = mean_ci(values)
        if ci and Y_SCALE == "log" and ((values <= 0).any() or ci[1] <= 0):
            print(f"Mean ± 95% CI not drawn for {g}: the log axis cannot show a value or an interval at zero or below.")
        elif ci:
            ax.errorbar([i + 0.32], [ci[0]], yerr=[[ci[0] - ci[1]], [ci[2] - ci[0]]], fmt="o", color=STYLE["fit"], capsize=5, zorder=4)

ax.set_xticks(range(len(order)), [f"{g}\\nn = {d['n']}" for g, d in zip(order, plot_data["groups"])])
ax.set_xlim(-0.6, len(order) - 0.4)
ax.set_xlabel(X_LABEL)
ax.set_ylabel(Y_LABEL)
if Y_SCALE == "log" and (y > 0).any():
    ax.set_yscale("log")
ax.set_ylim(bottom=Y_MIN, top=Y_MAX)
legend(ax, colours, COLOUR_TITLE, n_flag, n_unres)
titles(fig, TITLE, SUBTITLE)
if plot_data["transform_dropped"]:
    print(f"{plot_data['transform_dropped']} value(s) cannot be transformed and are left out of this chart.")
if plot_data["outside_bounds"]:
    print(f"{plot_data['outside_bounds']} point(s) lie outside the forced Y bounds and are not drawn.")
plt.show()
`
}

function histogramCode(c: CodeContext): string {
  const { chart, sel, byKey } = c
  const m = byKey.get(chart.measureKey!)!
  const g = chart.groupKey ? byKey.get(chart.groupKey) ?? null : null
  const data = distributionData(sel, m.index, g?.index ?? null, 'linear', { transform: chart.transformMeasure })
  const blocks = [VALUES, ...(g ? [CATEGORIES] : []), TRANSFORM, DRAWING, HISTOGRAM_BINS]
  return `${header(c, 'histogram')}
${preamble(c, blocks)}
MEASURE = ${py(m.key)}
GROUP = ${py(g?.key ?? null)}
TRANSFORM = ${py(chart.transformMeasure)}
BOXCOX_LAMBDA = ${py(lambdaFor(sel, m.key, chart.transformMeasure))}${lambdaComment(chart.transformMeasure)}
GROUP_ORDER = ${py(data.groups.map((x) => x.label))}
TITLE = ${py(axisTitle(transformedVariable(m, chart.transformMeasure)))}
SUBTITLE = ${py(c.subtitle)}
GROUP_TITLE = ${py(g ? label(g) : null)}

raw = usable(MEASURE)
y = transform(raw, TRANSFORM, BOXCOX_LAMBDA)
groups = category(GROUP) if GROUP else pd.Series("All selected", index=df.index)
order = ordered(groups, GROUP_ORDER) if GROUP else ["All selected"]
bins = histogram_bins(y.dropna())
fig, ax = new_figure(${py(c.width)}, ${py(c.height)})
plot_data = {"transform_dropped": int((raw.notna() & y.isna()).sum()), "series": []}
if bins is None:
    print("No usable values to draw.")
else:
    start, width, nbins = bins
    plot_data.update({"start": start, "width": width, "bins": nbins})
    stacked = GROUP is not None and len(order) > 1
    colours = category_colours(order) if stacked else {"All selected": STYLE["point"]}
    bottom = np.zeros(nbins)
    for g in (order if stacked else ["All selected"]):
        v = y[(groups == g) & y.notna()] if stacked else y.dropna()
        counts = np.bincount(bin_of(v, start, width, nbins), minlength=nbins)
        ax.bar(start + width * np.arange(nbins), counts, width=width * 0.96, bottom=bottom, align="edge",
               color=colours[g], alpha=STYLE["opacity"], label=g)
        bottom += counts
        plot_data["series"].append({"label": g, "counts": counts.tolist()})
    if stacked:
        ax.legend(title=GROUP_TITLE, loc="upper left", bbox_to_anchor=(1.01, 1), frameon=False)
    SUBTITLE += f" · bin width {width:g} (Freedman-Diaconis, rounded)"
ax.set_xlabel(TITLE)
ax.set_ylabel(${py(overlaysAllowed(data.groups.flatMap((x) => x.points)) ? 'Participants' : 'Observations')})
titles(fig, TITLE, SUBTITLE)
if plot_data["transform_dropped"]:
    print(f"{plot_data['transform_dropped']} value(s) cannot be transformed and are left out of this chart.")
plt.show()
`
}

function scatterCode(c: CodeContext): string {
  const { chart, sel, byKey } = c
  const x = byKey.get(chart.compareKey!)!
  const yv = byKey.get(chart.measureKey!)!
  const cv = chart.colorKey ? byKey.get(chart.colorKey) ?? null : null
  const data = scatterData(sel, x.index, yv.index, chart.xScale, chart.yScale, { transformX: chart.transformCompare, transformY: chart.transformMeasure, colorVar: cv?.index ?? null })
  const a = chart.analysis
  const overlays = a.requested && (a.fitLine || a.confidenceBand || a.predictionBand)
  const blocks = [VALUES, ...(cv ? [CATEGORIES] : []), TRANSFORM, DRAWING, ...(overlays ? [LINEAR_FIT] : [])]
  const xl = transformedVariable(x, chart.transformCompare)
  const yl = transformedVariable(yv, chart.transformMeasure)
  return `${header(c, 'scatter plot')}
${preamble(c, blocks)}
X, Y = ${py(x.key)}, ${py(yv.key)}
COLOUR = ${py(cv?.key ?? null)}
X_TRANSFORM, Y_TRANSFORM = ${py(chart.transformCompare)}, ${py(chart.transformMeasure)}
X_BOXCOX_LAMBDA = ${py(lambdaFor(sel, x.key, chart.transformCompare))}${lambdaComment(chart.transformCompare)}
Y_BOXCOX_LAMBDA = ${py(lambdaFor(sel, yv.key, chart.transformMeasure))}${lambdaComment(chart.transformMeasure)}
X_SCALE, Y_SCALE = ${py(chart.xScale)}, ${py(chart.yScale)}
X_MIN, X_MAX, Y_MIN, Y_MAX = ${py(chart.xMin)}, ${py(chart.xMax)}, ${py(chart.yMin)}, ${py(chart.yMax)}  # forced bounds
FIT_LINE, CONFIDENCE_BAND, PREDICTION_BAND = ${py(!!(overlays && a.fitLine))}, ${py(!!(overlays && a.confidenceBand))}, ${py(!!(overlays && a.predictionBand))}
COLOUR_ORDER = ${py(data.categories)}
TITLE = ${py(`${label(yl)} and ${label(xl)}`)}
SUBTITLE = ${py(c.subtitle)}
X_LABEL, Y_LABEL = ${py(axisTitle(xl))}, ${py(axisTitle(yl))}
COLOUR_TITLE = ${py(cv ? label(cv) : null)}

xu, yu = usable(X), usable(Y)
pair = xu.notna() & yu.notna()  # both values usable numbers
x = transform(xu, X_TRANSFORM, X_BOXCOX_LAMBDA)  # each transform uses all usable values of its measure
y = transform(yu, Y_TRANSFORM, Y_BOXCOX_LAMBDA)
ok = pair & x.notna() & y.notna()
hidden = ok & (((x <= 0) if X_SCALE == "log" else False) | ((y <= 0) if Y_SCALE == "log" else False))
drawn = ok & ~hidden
visible = drawn & in_bounds(x, X_MIN, X_MAX) & in_bounds(y, Y_MIN, Y_MAX)
colours = category_colours(ordered(category(COLOUR)[drawn], COLOUR_ORDER)) if COLOUR else None
point_colour = category(COLOUR).map(colours)[visible] if COLOUR else None

fig, ax = new_figure(${py(c.width)}, ${py(c.height)})
n_flag, n_unres = draw_points(ax, x[visible], y[visible], (flagged(X) | flagged(Y))[visible],
                              (unresolved(X) | unresolved(Y))[visible], point_colour, size=STYLE["point_size"] + 1)
plot_data = {"x": x[drawn].tolist(), "y": y[drawn].tolist(), "transform_dropped": int((pair & ~ok).sum()),
             "hidden_on_log_axis": int(hidden.sum()), "outside_bounds": int((drawn & ~visible).sum()), "fit": None}

# The fit and its bands assume independent observations: not drawn when a participant contributes several rows.
independent = not df.loc[drawn, "participant"].duplicated().any()
plot_data["overlays_drawn"] = bool((FIT_LINE or CONFIDENCE_BAND or PREDICTION_BAND) and independent)
if (FIT_LINE or CONFIDENCE_BAND or PREDICTION_BAND) and not independent:
    print("Fit line and bands not drawn: some participants contribute more than one visit. Restrict the selection to one visit.")
if plot_data["overlays_drawn"]:
    fx = np.log10(x[drawn]) if X_SCALE == "log" else x[drawn]  # on a log axis the fit is computed on log10 values
    fy = np.log10(y[drawn]) if Y_SCALE == "log" else y[drawn]
    grid = np.linspace(fx.min(), fx.max(), 61)
    fit = linear_fit(fx, fy, grid)
    if fit:
        gx = 10 ** grid if X_SCALE == "log" else grid
        back = (lambda v: 10 ** v) if Y_SCALE == "log" else (lambda v: v)
        plot_data["fit"] = {"intercept": fit["intercept"], "slope": fit["slope"]}
        if CONFIDENCE_BAND:
            ax.fill_between(gx, back(fit["lower"]), back(fit["upper"]), color=STYLE["fit"], alpha=0.14, linewidth=0, zorder=1)
        if PREDICTION_BAND:
            ax.plot(gx, back(fit["pred_lower"]), "--", color=STYLE["fit"], linewidth=1, zorder=2)
            ax.plot(gx, back(fit["pred_upper"]), "--", color=STYLE["fit"], linewidth=1, zorder=2)
        if FIT_LINE:
            ax.plot(gx, back(fit["fit"]), color=STYLE["fit"], linewidth=2.2, zorder=2)

if X_SCALE == "log" and (x[ok] > 0).any():
    ax.set_xscale("log")
if Y_SCALE == "log" and (y[ok] > 0).any():
    ax.set_yscale("log")
ax.set_xlim(left=X_MIN, right=X_MAX)
ax.set_ylim(bottom=Y_MIN, top=Y_MAX)
ax.set_xlabel(X_LABEL)
ax.set_ylabel(Y_LABEL)
legend(ax, colours, COLOUR_TITLE, n_flag, n_unres)
titles(fig, TITLE, f"{SUBTITLE} · {int(drawn.sum())} complete pairs")
for count, what in ((plot_data["transform_dropped"], "pair(s) include a value that cannot be transformed"),
                    (plot_data["hidden_on_log_axis"], "pair(s) have a value <= 0 and cannot be shown on a log axis"),
                    (plot_data["outside_bounds"], "pair(s) lie outside the forced axis bounds")):
    if count:
        print(f"{count} {what}; they are not drawn.")
plt.show()
`
}

function variableSetBlock(c: CodeContext, keys: string[]): string {
  return `VARIABLES = ${py(keys)}
LABELS = ${py(keys.map((k) => label(c.byKey.get(k)!)))}`
}

function pcaCode(c: CodeContext): string {
  const { chart, sel, byKey } = c
  const keys = chart.variableSet.filter((k) => byKey.has(k))
  const cv = chart.colorKey ? byKey.get(chart.colorKey) ?? null : null
  const plot = pcaPlot(sel, keys.map((k) => byKey.get(k)!), cv?.index ?? null)
  const blocks = [VALUES, ...(cv ? [CATEGORIES] : []), DRAWING]
  return `${header(c, 'principal component analysis')}
${preamble(c, blocks)}
${variableSetBlock(c, keys)}
COLOUR = ${py(cv?.key ?? null)}
COLOUR_ORDER = ${py(plot.categories)}
VECTORS = ${py(chart.pcaVectors)}  # draw loading vectors (a correlation biplot)
MAX_VECTORS = 10
SUBTITLE = ${py(c.subtitle)}
COLOUR_TITLE = ${py(cv ? label(cv) : null)}

# Complete cases only: a row with any missing, censored, text or QC-excluded value in these variables is left out.
X = pd.DataFrame({k: usable(k) for k in VARIABLES})
complete = X.notna().all(axis=1)
M = X[complete].to_numpy(float)
n, p = M.shape
if n < 3 or p < 2:
    raise ValueError("PCA needs at least 3 complete observations and 2 variables.")
# Standardised variables (R: prcomp(scale. = TRUE)); eigenvectors of the correlation matrix.
Z = (M - M.mean(axis=0)) / M.std(axis=0, ddof=1)
eigenvalues, eigenvectors = np.linalg.eigh(Z.T @ Z / (n - 1))
desc = np.argsort(eigenvalues)[::-1]
k = min(p, n - 1)
loadings = eigenvectors[:, desc][:, :k].copy()
for comp in range(k):  # signs are arbitrary: make each component's largest loading positive, as the app does
    best = 0
    for j in range(1, p):
        if abs(loadings[j, comp]) > abs(loadings[best, comp]) + 1e-12:
            best = j
    if loadings[best, comp] < 0:
        loadings[:, comp] *= -1
variances = np.clip(eigenvalues[desc][:k], 0, None)
explained = variances / p
sdev = np.sqrt(variances)
scores = Z @ loadings
print(f"Left out: {int((~complete).sum())} row(s) without a usable value in every variable.")

fig, ax = new_figure(${py(c.width)}, ${py(c.height)})
colours = category_colours(ordered(category(COLOUR)[complete], COLOUR_ORDER)) if COLOUR else None
point_colour = category(COLOUR).map(colours)[complete] if COLOUR else None
any_flag = pd.concat([flagged(v) for v in VARIABLES], axis=1).any(axis=1)[complete]
any_unres = pd.concat([unresolved(v) for v in VARIABLES], axis=1).any(axis=1)[complete]
n_flag, n_unres = draw_points(ax, scores[:, 0], scores[:, 1], any_flag, any_unres, point_colour,
                              size=STYLE["point_size"] + 1, flag_extra=2)
plot_data = {"n": n, "explained": explained.tolist(), "loadings": loadings.tolist(), "scores": scores[:, :2].tolist(), "vectors": []}
if VECTORS:
    # Each arrow is a variable's correlation with PC1 and PC2 (loading x component SD), longest first.
    vec = [(j, loadings[j, 0] * sdev[0], loadings[j, 1] * sdev[1]) for j in range(p)]
    vec.sort(key=lambda t: (-np.hypot(t[1], t[2]), t[0]))
    shown = vec[:MAX_VECTORS]
    reach = max(max(abs(vx), abs(vy)) for _, vx, vy in shown)
    f = 0.85 * min(np.abs(scores[:, 0]).max(), np.abs(scores[:, 1]).max()) / reach if reach > 0 else 1
    for j, vx, vy in shown:
        ax.annotate("", xy=(vx * f, vy * f), xytext=(0, 0), arrowprops={"arrowstyle": "-|>", "color": STYLE["fit"], "lw": 1.6}, zorder=4)
        ax.text(vx * f * 1.06, vy * f * 1.06, LABELS[j], fontsize=STYLE["font_size"] - 1,
                ha="left" if vx >= 0 else "right", va="bottom" if vy >= 0 else "top")
    plot_data["vectors"] = [[LABELS[j], vx, vy] for j, vx, vy in shown]
    print(f"Arrows drawn x{f:.3g} to fit the scores; {len(shown)} of {p} variables shown.")
ax.set_xlabel(f"PC1 ({explained[0] * 100:.1f}%)")
ax.set_ylabel(f"PC2 ({explained[1] * 100:.1f}%)")
legend(ax, colours, COLOUR_TITLE, n_flag, n_unres)
titles(fig, ("PCA biplot" if VECTORS else "PCA") + ": PC1 vs PC2", f"{SUBTITLE} · {n} complete observations, {p} variables (standardised)")
plt.show()
`
}

function correlationCode(c: CodeContext): string {
  const keys = c.chart.variableSet.filter((k) => c.byKey.has(k))
  const k = keys.length
  return `${header(c, 'correlation matrix')}
${preamble(c, [VALUES, DRAWING, DIVERGING])}
${variableSetBlock(c, keys)}
METHOD = ${py(c.chart.corrMethod)}  # "pearson" or "spearman"
SUBTITLE = ${py(c.subtitle)}

# Pairwise-complete observations (R: use = "pairwise.complete.obs"); Spearman ranks each pair's complete subset.
G = pd.DataFrame({k: usable(k) for k in VARIABLES})
p = len(VARIABLES)
r = np.full((p, p), np.nan)
n = np.zeros((p, p), int)
for i in range(p):
    for j in range(i, p):
        both = G.iloc[:, i].notna() & G.iloc[:, j].notna()
        a, b = G.iloc[:, i][both], G.iloc[:, j][both]
        n[i, j] = n[j, i] = len(a)
        if len(a) < 3:
            continue
        if i == j:
            r[i, j] = 1.0 if a.nunique() > 1 else np.nan
            continue
        if METHOD == "spearman":
            a, b = a.rank(), b.rank()
        da, db = a - a.mean(), b - b.mean()
        denom = np.sqrt((da ** 2).sum() * (db ** 2).sum())
        r[i, j] = r[j, i] = np.clip((da * db).sum() / denom, -1, 1) if denom > 0 else np.nan

side = max(4.0, 0.45 * p + 2.5)
fig, ax = new_figure(side + 2, side + 1)
ax.grid(False)
image = ax.imshow(np.ma.masked_invalid(r), cmap=DIVERGING, vmin=-1, vmax=1)
ax.set_xticks(range(p), LABELS, rotation=45, ha="right")
ax.set_yticks(range(p), LABELS)
if p <= 14:
    for i in range(p):
        for j in range(p):
            text = "—" if np.isnan(r[i, j]) else f"{r[i, j]:.2f}"
            ax.text(j, i, text, ha="center", va="center", fontsize=STYLE["font_size"] - 2,
                    color="#ffffff" if not np.isnan(r[i, j]) and abs(r[i, j]) >= 0.6 else "#111827")
fig.colorbar(image, ax=ax, shrink=0.7)
off = n[np.triu_indices(p, 1)]
titles(fig, ("Pearson" if METHOD == "pearson" else "Spearman") + " correlations", f"{SUBTITLE} · {p} variables")
if off.size:
    print(f"Pairwise complete observations: n = {off.min()}-{off.max()} per pair. Coefficients only; no p-values.")
plot_data = {"r": [[None if np.isnan(v) else float(v) for v in row] for row in r], "n": n.tolist()}
plt.show()
`
}

function heatmapCode(c: CodeContext): string {
  const { chart, sel, byKey } = c
  const keys = chart.variableSet.filter((k) => byKey.has(k))
  const cv = chart.colorKey ? byKey.get(chart.colorKey) ?? null : null
  return `${header(c, 'heatmap of z-scores')}
${preamble(c, [VALUES, ...(cv ? [CATEGORIES] : []), DRAWING, DIVERGING])}
${variableSetBlock(c, keys)}
COLOUR = ${py(cv?.key ?? null)}
COLOUR_ORDER = ${py(cv ? heatmapData(sel, keys.map((k) => byKey.get(k)!), cv.index).categories : [])}
COLOUR_TITLE = ${py(cv ? label(cv) : null)}
SUBTITLE = ${py(c.subtitle)}
Z_CLIP = 3  # colours are capped at +/- 3 SD; the values themselves are not changed

G = pd.DataFrame({k: usable(k) for k in VARIABLES})
# z-score per variable over its usable values in this selection; undefined with fewer than 2 values or no spread.
sd = G.std(ddof=1)
z = (G - G.mean()) / sd.where((G.notna().sum() >= 2) & (sd > 0))
flags = pd.concat([flagged(k) for k in VARIABLES], axis=1) & G.notna().to_numpy()
# Rows: by colour-by category, then participant key (the app sorts by study ID, which is not exported).
natural = lambda s: [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\\d+)", s)]
cats = category(COLOUR) if COLOUR else None
order_cats = ordered(cats, COLOUR_ORDER) if COLOUR else []
rows = sorted(range(len(df)), key=lambda i: ((order_cats.index(cats.iloc[i]),) if COLOUR else ()) + (natural(df["participant"].iloc[i]), i))
Zs = z.iloc[rows].to_numpy(float)

fig, ax = new_figure(min(16, 3.5 + 0.38 * len(VARIABLES)), min(20, 2.5 + 0.16 * len(rows)))
ax.grid(False)
image = ax.imshow(np.ma.masked_invalid(np.clip(Zs, -Z_CLIP, Z_CLIP)), cmap=DIVERGING, vmin=-Z_CLIP, vmax=Z_CLIP, aspect="auto")
for i, j in zip(*np.nonzero(flags.iloc[rows].to_numpy())):  # outlined cells carry a QC flag (included)
    ax.add_patch(plt.Rectangle((j - 0.5, i - 0.5), 1, 1, fill=False, edgecolor="#111827", linewidth=1.2))
ax.set_xticks(range(len(VARIABLES)), LABELS, rotation=45, ha="left")
ax.xaxis.tick_top()
ax.set_yticks(range(len(rows)), df["participant"].iloc[rows] if len(rows) <= 60 else [""] * len(rows),
              fontsize=STYLE["font_size"] - 2)
if COLOUR:
    colours = category_colours(order_cats)
    for i, row in enumerate(rows):
        ax.add_patch(plt.Rectangle((-1.6, i - 0.5), 0.8, 1, color=colours[cats.iloc[row]], clip_on=False))
    legend(ax, colours, COLOUR_TITLE)
fig.colorbar(image, ax=ax, shrink=0.6, label="z (SD units)")
titles(fig, "Heatmap (z-scores per variable)", f"{SUBTITLE} · {len(rows)} participants x {len(VARIABLES)} variables")
print(f"{int(np.isnan(Zs).sum())} cell(s) have no usable value (missing, censored, text or QC-excluded) and are grey.")
plot_data = {"rows": [[df["participant"].iloc[i], df["visit"].iloc[i]] for i in rows],
             "z": [[None if np.isnan(v) else float(v) for v in row] for row in Zs]}
plt.show()
`
}

function tableCode(c: CodeContext): string {
  const keys = tableKeys(c.chart).filter((k) => c.byKey.has(k))
  return `${header(c, 'table')}
${preamble(c, [VALUES])}
${variableSetBlock(c, keys)}

# The app's table: one row per selected row; "—" where a value is missing or excluded by the QC policy.
table = pd.DataFrame({"Participant": df["participant"], "Visit": df["visit"]})
for key, name in zip(VARIABLES, LABELS):
    shown = (df[key + "__kind"] != "missing") & ~_qc(key).map(lambda c: bool(c & QC_EXCLUDE))
    table[name] = df[key + "__raw"].where(shown, "—")
plot_data = {"rows": len(table)}
table
`
}

// ---------------------------------------------------------------- package

const TYPE_TEXT: Record<EffectiveType, string> = {
  distribution: 'Box plot with points',
  histogram: 'Histogram',
  scatter: 'Scatter plot',
  pca: 'Principal component analysis',
  correlation: 'Correlation matrix',
  heatmap: 'Heatmap',
  table: 'Table'
}

function lines(text: string): string[] {
  const parts = text.split('\n')
  return parts.map((l, i) => (i < parts.length - 1 ? `${l}\n` : l)).filter((l, i) => l !== '' || i < parts.length - 1)
}

/** Markdown text from the workbook or a note: escapes characters Markdown or HTML would act on. */
function md(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+!|<>~]/g, (ch) => `\\${ch}`)
}

export function buildBoardPackage(input: BoardPackageInput): BoardPackage {
  const ordered = [...input.cards].sort((a, b) => a.y - b.y || a.x - b.x)
  const charts: BoardChartEntry[] = []
  const skipped: BoardPackage['skipped'] = []
  const files: Record<string, string> = {}
  const cells: unknown[] = []
  const allParticipants = new Set<string>()
  const quasi = new Map<string, string>()
  let rows = 0
  let notes = 0
  let cellId = 0
  const markdownCell = (text: string, attachments?: Record<string, { 'image/png': string }>) => ({
    cell_type: 'markdown', id: `cell-${++cellId}`, metadata: {}, source: lines(text), ...(attachments ? { attachments } : {})
  })
  const codeCell = (text: string) => ({ cell_type: 'code', id: `cell-${++cellId}`, metadata: {}, execution_count: null, outputs: [], source: lines(text) })

  const body: unknown[] = []
  for (const card of ordered) {
    if (card.kind === 'note') {
      if (!card.text.trim()) continue
      notes++
      body.push(markdownCell(`> **Note on the board**\n>\n${card.text.trim().split('\n').map((l) => `> ${md(l)}`).join('\n')}`))
      continue
    }
    if (!card.view) {
      skipped.push({ title: 'Deleted view', reason: 'The saved view on this card was deleted.' })
      continue
    }
    const view = card.view
    if (!card.snapshot) {
      skipped.push({ title: view.name, reason: 'Its dataset version could not be loaded.' })
      continue
    }
    const snapshot = card.snapshot
    const spec = view.spec.selection
    const base = normalizeChart(view.spec.chart)
    const chart = card.style ? { ...base, style: card.style } : base
    const sel = computeSelection(snapshot, spec)
    const byKey = new Map(snapshot.variables.map((v) => [v.key, v]))
    const type = effectiveType(chart, byKey)
    if (type === 'pca') {
      const vars = chart.variableSet.map((k) => byKey.get(k)).filter((v): v is VariableInfo => !!v)
      const plot = pcaPlot(sel, vars, null)
      if (!plot.result) {
        skipped.push({ title: view.name, reason: plot.error ?? 'No PCA result.' })
        continue
      }
    }
    if (sel.rows.length === 0) {
      skipped.push({ title: view.name, reason: 'Its selection contains no rows.' })
      continue
    }
    const number = charts.length + 1
    const slug = `${String(number).padStart(2, '0')}-${slugify(view.name)}`
    const keys = chartVariables(chart, type, byKey)
    const csvPath = `data/${slug}.csv`
    const filter = describeFilter(sel.ctx, spec.filter)
    const ctx: CodeContext = {
      number, name: view.name, boardName: input.boardName, csvPath, sel, spec, chart, type, byKey, view, fingerprint: card.fingerprint,
      subtitle: `n = ${sel.rows.length === sel.participantIds.length ? '' : `${countOf(sel.rows.length, 'row')} · `}${countOf(sel.participantIds.length, 'participant')} · ${filter === 'All rows' ? 'no cohort filter' : filter} · QC: ${qcPolicyText(spec.qc.exclude)}`,
      width: Math.round(Math.max(6, Math.min(14, card.w / 90)) * 10) / 10,
      height: Math.round(Math.max(4.2, Math.min(10, (card.h - 40) / 90)) * 10) / 10
    }
    const code = { distribution: distributionCode, histogram: histogramCode, scatter: scatterCode, pca: pcaCode, correlation: correlationCode, heatmap: heatmapCode, table: tableCode }[type](ctx)
    const data = chartCsv(sel, keys, input.keyFor)
    const image = type !== 'table' && input.images?.[card.id] ? `charts/${slug}.png` : null
    // The cohort filter is written into the notebook and the code, so a possible identifier it tests leaves too.
    const identifying = [...new Set([...keys, ...filterVariables(spec.filter)])].filter((k) => byKey.get(k)?.quasiIdentifier)
    for (const k of identifying) quasi.set(k, label(byKey.get(k)!))
    for (const row of sel.rows) allParticipants.add(`${snapshot.datasetVersionId}\u0000${snapshot.rows[row].participantId}`)
    rows += sel.rows.length
    files[csvPath] = data
    files[`charts/${slug}.py`] = `${code.replace(/\n?plt\.show\(\)\n$/, '\nplt.show()\n')}`
    charts.push({
      cardId: card.id, number, name: view.name, type, slug, data: csvPath, code: `charts/${slug}.py`, image, rows: sel.rows.length,
      participants: sel.participantIds.length, variables: keys, quasiIdentifiers: identifying,
      datasetVersionNumber: view.datasetVersionNumber, metadataVersion: view.metadataVersion, fingerprint: card.fingerprint
    })
    const visits = spec.visitIds === 'all' ? 'all visits' : spec.visitIds.map((id) => visitName(snapshot, id)?.name ?? id).join(', ')
    const pngName = `${slug}.png`
    const intro = [
      `## ${number}. ${md(view.name)}`,
      '',
      `${TYPE_TEXT[type]} · dataset v${view.datasetVersionNumber} · metadata rev. ${view.metadataVersion}${card.fingerprint ? ` · analysis fingerprint \`${shortFingerprint(card.fingerprint)}\`` : ''}`,
      '',
      `- **Rows:** ${sel.rows.length} from ${sel.participantIds.length} participants (${md(visits)})`,
      `- **Cohort filter:** ${md(filter === 'All rows' ? 'none' : filter)}`,
      `- **QC policy:** ${md(qcPolicyText(spec.qc.exclude))}`,
      `- **Data:** \`${csvPath}\` · **Code:** \`charts/${slug}.py\``,
      ...(view.metadataChangedSince > 0 ? [`- Shown as saved: ${view.metadataChangedSince} later curation change(s) are not applied.`] : []),
      ...(image ? ['', 'As drawn in the app:', '', `![${md(view.name)}](attachment:${pngName})`] : [])
    ].join('\n')
    body.push(markdownCell(intro, image ? { [pngName]: { 'image/png': input.images![card.id] } } : undefined))
    body.push(codeCell(code.replace(/\nplt\.show\(\)\n$/, '\nplt.show()')))
  }

  const versions = [...new Set(charts.map((c) => `dataset v${c.datasetVersionNumber} (metadata rev. ${c.metadataVersion})`))]
  const title = [
    `# ${md(input.boardName)}`,
    '',
    `Exported from the BARI-CNS Research Workspace ${input.appVersion} on ${input.createdAt.slice(0, 10)}. ${charts.length} chart(s)${notes ? `, ${notes} note(s)` : ''}; ${versions.join(', ') || 'no charts'}.`,
    '',
    `Each chart has a short description${input.inPaper ? '' : ' with the image the app drew'}, then a code cell that redraws it from \`data/\`. Every code cell stands alone: paste it into any notebook and set \`DATA_DIR\` to this folder.`,
    '',
    '- Needs Python 3 with pandas, numpy and matplotlib (scipy only for fit lines and confidence intervals).',
    '- The CSV for each chart holds exactly the rows its saved selection includes. The cohort filter was applied in the app and is described above each cell; the QC policy is applied in the code (`QC_EXCLUDE`).',
    '- Missing, censored ("<0.5") and text values are kept as they are: never imputed, never replaced by a bound.',
    `- Participants are ${input.keyMode === 'project_pseudonym' ? 'project pseudonyms (stable across exports from this project)' : 'random keys made for this export only'}, not study IDs.`,
    '- Exploratory: the code redraws charts; it runs no statistical tests.'
  ].join('\n')
  cells.push(markdownCell(title), ...body)
  if (skipped.length) cells.push(markdownCell(`### Not exported\n\n${skipped.map((s) => `- ${md(s.title)}: ${md(s.reason)}`).join('\n')}`))

  const folderName = safeFolderName(input.boardName)
  const notebookName = `${slugify(input.boardName)}.ipynb`
  const notebook = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { name: 'python3', display_name: 'Python 3', language: 'python' },
      language_info: { name: 'python' },
      bari: { schema: BOARD_EXPORT_SCHEMA, appVersion: input.appVersion, createdAt: input.createdAt }
    },
    cells
  }
  files[notebookName] = JSON.stringify(notebook, null, 1) + '\n'
  files['README.md'] = readme(input, charts, skipped, notes, notebookName)
  return {
    folderName,
    notebookName,
    files,
    charts,
    notes,
    skipped,
    rows,
    participants: allParticipants.size,
    quasiIdentifiers: [...quasi].map(([key, l]) => ({ key, label: l }))
  }
}

function readme(input: BoardPackageInput, charts: BoardChartEntry[], skipped: BoardPackage['skipped'], notes: number, notebookName: string): string {
  return `# ${input.boardName}

${input.inPaper ? 'Data and code behind the figures of a paper draft' : 'Board export'} from the BARI-CNS Research Workspace ${input.appVersion}, ${input.createdAt.slice(0, 10)}.${input.inPaper ? ' The figures, tables and manifest are in the folder above.' : ''}

## Files

| File | What it is |
|---|---|
| \`${notebookName}\` | Jupyter notebook: for each chart, ${input.inPaper ? 'a description' : 'the image the app drew'} and a code cell that redraws it${notes ? '; board notes as text' : ''} |${input.inPaper ? '' : `
| \`board.png\` | The whole board |
| \`charts/NN-*.png\` | Each chart as drawn in the app |`}
| \`charts/NN-*.py\` | The same code as the notebook cell, to paste or run on its own |
| \`data/NN-*.csv\` | The rows each chart uses, and only the variables it uses |${input.inPaper ? '' : `
| \`manifest.json\` | Dataset and metadata versions, fingerprints and SHA-256 of every file |`}

## Running the code

Open the notebook in Jupyter (or VS Code) from this folder and run all cells. Needs Python 3 with pandas, numpy and
matplotlib; scipy for fit lines and confidence intervals. A pasted cell needs \`DATA_DIR\` set to this folder.

Each cell ends with \`plot_data\`, a dictionary of the numbers it drew.

## How the data files work

One line per selected row: \`participant\` (a pseudonymised key, never the study ID), \`visit\`, \`visit_order\`, then four
columns per variable:

| Column | Meaning |
|---|---|
| \`<key>\` | The number, blank unless the value is a number |
| \`<key>__kind\` | \`number\`, \`censored\` (e.g. "<0.5"), \`text\` (e.g. "QNS") or \`missing\` |
| \`<key>__raw\` | The value as written in the workbook |
| \`<key>__qc\` | QC flag categories on the cell, separated by \`;\` |

Missing is never zero and a censored value is never replaced by its bound. The cohort filter and visit choice were
applied in the app (each cell's header describes them). The QC policy is applied in the code through \`QC_EXCLUDE\`.
Text beginning with = + - or @ is written with a leading apostrophe so spreadsheets do not run it as a formula; the code
removes it again.

## What the code does and does not redo

It recomputes transforms (except the Box-Cox λ, which is the app's maximum-likelihood estimate written in as a
constant), box-plot quartiles (R type 7), histogram bins, least-squares fit lines and bands, PCA, correlations and
z-scores. It runs no statistical tests. The app's statistics panel and analysis register remain the record of tests.
Charts are exploratory: no causal or efficacy claims.

## Charts

${charts.map((c) => `${c.number}. ${c.name} (${TYPE_TEXT[c.type].toLowerCase()}): ${c.rows} rows, ${c.participants} participants, dataset v${c.datasetVersionNumber}, metadata rev. ${c.metadataVersion}`).join('\n') || 'None.'}
${skipped.length ? `\nNot exported:\n\n${skipped.map((s) => `- ${s.title}: ${s.reason}`).join('\n')}\n` : ''}`
}
