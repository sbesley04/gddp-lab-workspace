// Runs the Python the board export writes and checks that it draws the same numbers as the app: transforms, box-plot
// quartiles, histogram bins, fit lines, PCA, correlations and z-scores. Skipped (with a note) when python3 with pandas,
// numpy, matplotlib and scipy is not available; CI installs them.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildBoardPackage, type BoardChartEntry } from '@core/boardNotebook'
import { computeSelection } from '@core/selection'
import { distributionData, histogramBins, scatterData } from '@core/chartData'
import { fitInputs, overlaysAllowed } from '@core/analysisRun'
import { linearFit } from '@core/analysis'
import { pcaPlot } from '@core/pca'
import { correlationFromSelection, heatmapData } from '@core/matrix'
import { normalizeChart } from '@core/chartStyle'
import type { VariableInfo } from '@core/types'
import { boardInput, boardSnapshot, boardViews, keyFor } from './boardFixture'

const python = process.env.BARI_PYTHON ?? 'python3'
const hasPython = spawnSync(python, ['-c', 'import pandas, numpy, matplotlib, scipy'], { stdio: 'ignore' }).status === 0
const hasNbclient = hasPython && spawnSync(python, ['-c', 'import nbclient, nbformat, ipykernel'], { stdio: 'ignore' }).status === 0
if (!hasPython) console.warn('Skipping the Python parity tests: python3 with pandas, numpy, matplotlib and scipy was not found.')

const RUNNER = String.raw`
import json, math, os, runpy, sys
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

def clean(o):
    if isinstance(o, dict):
        return {str(k): clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [clean(v) for v in o]
    if isinstance(o, np.ndarray):
        return clean(o.tolist())
    if isinstance(o, (np.floating, float)):
        return None if math.isnan(o) else float(o)
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.bool_,)):
        return bool(o)
    return o

os.chdir(sys.argv[1])
out = {}
for path in sys.argv[2:]:
    g = runpy.run_path(path, run_name="__main__")
    out[path] = clean(g["plot_data"])
    plt.close("all")
print("@@RESULT@@" + json.dumps(out))
`

const snap = boardSnapshot()
const views = boardViews(snap)
const input = boardInput(snap)
const pkg = buildBoardPackage(input)
let dir: string
let results: Record<string, any> = {}

beforeAll(() => {
  if (!hasPython) return
  dir = mkdtempSync(join(tmpdir(), 'bari-board-py-'))
  for (const [name, text] of Object.entries(pkg.files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  writeFileSync(join(dir, 'run_cells.py'), RUNNER)
  const out = execFileSync(python, [join(dir, 'run_cells.py'), dir, ...pkg.charts.map((c) => c.code)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, MPLBACKEND: 'Agg' } })
  results = JSON.parse(out.slice(out.indexOf('@@RESULT@@') + '@@RESULT@@'.length))
}, 120_000)
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

/** Numbers equal to 1e-9 relative (1e-12 absolute near zero); null for null. */
function close(actual: unknown, expected: unknown, path = ''): void {
  if (expected === null || expected === undefined) return void expect(actual ?? null, path).toBeNull()
  if (typeof expected === 'number') {
    expect(typeof actual, path).toBe('number')
    const a = actual as number
    expect(Math.abs(a - expected) <= 1e-9 * Math.max(1, Math.abs(expected)), `${path}: ${a} vs ${expected}`).toBe(true)
    return
  }
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), path).toBe(true)
    expect((actual as unknown[]).length, `${path} length`).toBe(expected.length)
    expected.forEach((e, i) => close((actual as unknown[])[i], e, `${path}[${i}]`))
    return
  }
  expect(actual, path).toEqual(expected)
}

function setup(i: number) {
  const v = views[i]
  const chart = normalizeChart(v.chart)
  const sel = computeSelection(snap, v.selection)
  const byKey = new Map(snap.variables.map((x) => [x.key, x]))
  const entry = pkg.charts.find((c) => c.name === v.name) as BoardChartEntry
  return { chart, sel, byKey, entry, got: results[entry.code] }
}
const vars = (byKey: Map<string, VariableInfo>, keys: string[]) => keys.map((k) => byKey.get(k)!)

describe.skipIf(!hasPython)('generated Python draws what the app draws', () => {
  it('runs every chart cell', () => {
    expect(Object.keys(results).sort()).toEqual(pkg.charts.map((c) => c.code).sort())
  })

  it.each(views.map((v, i) => [v.name, i] as const).filter(([, i]) => views[i].chart.type === 'distribution' && views[i].chart.distStyle !== 'histogram'))('box plot: %s', (_name, i) => {
    const { chart, sel, byKey, got } = setup(i)
    const g = chart.groupKey ? byKey.get(chart.groupKey)!.index : null
    const d = distributionData(sel, byKey.get(chart.measureKey!)!.index, g, chart.yScale, { transform: chart.transformMeasure })
    expect(got.groups.map((x: any) => x.label)).toEqual(d.groups.map((x) => x.label))
    d.groups.forEach((grp, k) => {
      const box = grp.summary.n && !(chart.yScale === 'log' && grp.nonPositiveHidden.length) ? [grp.summary.min, grp.summary.q1, grp.summary.median, grp.summary.q3, grp.summary.max] : null
      expect(got.groups[k].n, grp.label).toBe(grp.summary.n)
      close(got.groups[k].box, box, `${grp.label} box`)
      close(got.groups[k].points, grp.points.map((p) => p.value), `${grp.label} points`)
    })
    expect(got.transform_dropped).toBe(d.transformDropped)
    expect(got.overlays_drawn).toBe(!!(chart.analysis.requested && chart.analysis.meanCi && overlaysAllowed(d.groups.flatMap((x) => x.points))))
    const outside = d.groups.flatMap((x) => x.points).filter((p) => (chart.yMin !== null && p.value < chart.yMin) || (chart.yMax !== null && p.value > chart.yMax)).length
    expect(got.outside_bounds).toBe(outside)
  })

  it('box plots exercise the guards they claim to', () => {
    expect(setup(0).got.overlays_drawn).toBe(true) // one visit: CI drawn
    expect(setup(2).got.overlays_drawn).toBe(false) // all visits: CI withheld
    expect(setup(1).got.outside_bounds).toBeGreaterThan(0)
    expect(setup(1).got.groups.some((g: any) => g.box === null)).toBe(true) // log axis hides a box with values <= 0
  })

  it.each([4, 5])('histogram %#', (i) => {
    const { chart, sel, byKey, got } = setup(i)
    const g = chart.groupKey ? byKey.get(chart.groupKey)!.index : null
    const d = distributionData(sel, byKey.get(chart.measureKey!)!.index, g, 'linear', { transform: chart.transformMeasure })
    const bins = histogramBins(d.groups.flatMap((x) => x.points.map((p) => p.value)))!
    close(got.start, bins.start, 'start')
    close(got.width, bins.width, 'width')
    expect(got.bins).toBe(bins.counts.length)
    const total = got.series.reduce((acc: number[], s: any) => acc.map((v, k) => v + s.counts[k]), new Array(bins.counts.length).fill(0))
    expect(total).toEqual(bins.counts)
    if (g !== null && d.groups.length > 1) expect(got.series.map((s: any) => s.label)).toEqual(d.groups.map((x) => x.label))
  })

  it.each([6, 7, 8, 9])('scatter %#', (i) => {
    const { chart, sel, byKey, got } = setup(i)
    const d = scatterData(sel, byKey.get(chart.compareKey!)!.index, byKey.get(chart.measureKey!)!.index, chart.xScale, chart.yScale, { transformX: chart.transformCompare, transformY: chart.transformMeasure })
    close(got.x, d.points.map((p) => p.x), 'x')
    close(got.y, d.points.map((p) => p.y), 'y')
    expect(got.transform_dropped).toBe(d.transformDropped)
    expect(got.hidden_on_log_axis).toBe(d.hidden.length)
    const a = chart.analysis
    const wanted = a.requested && (a.fitLine || a.confidenceBand || a.predictionBand)
    expect(got.overlays_drawn).toBe(!!(wanted && overlaysAllowed(d.points)))
    if (got.overlays_drawn) {
      const fi = fitInputs(d, chart)
      const fit = linearFit(fi.xs, fi.ys)!
      close(got.fit.intercept, fit.intercept.estimate, 'intercept')
      close(got.fit.slope, fit.slope.estimate, 'slope')
    }
  })

  it('scatter plots exercise the guards they claim to', () => {
    expect(setup(6).got.fit).not.toBeNull()
    expect(setup(7).got.fit).not.toBeNull() // fitted on log10 values
    expect(setup(9).got.overlays_drawn).toBe(false) // all visits: no fit
    expect(setup(9).got.transform_dropped).toBeGreaterThanOrEqual(0)
    expect(setup(8).got.outside_bounds).toBeGreaterThan(0)
  })

  it('PCA', () => {
    const { chart, sel, byKey, got } = setup(10)
    const plot = pcaPlot(sel, vars(byKey, chart.variableSet), byKey.get(chart.colorKey!)!.index)
    const r = plot.result!
    expect(got.n).toBe(r.n)
    close(got.explained, r.varianceExplained, 'explained')
    close(got.loadings, r.loadings, 'loadings')
    close(got.scores, r.scores.map((s) => s.slice(0, 2)), 'scores')
    expect(got.vectors.length).toBe(Math.min(10, chart.variableSet.length))
  })

  it.each([11, 12])('correlation matrix %#', (i) => {
    const { chart, sel, byKey, got } = setup(i)
    const m = correlationFromSelection(sel, vars(byKey, chart.variableSet), chart.corrMethod)
    close(got.r, m.r, 'r')
    expect(got.n).toEqual(m.n)
  })

  it('heatmap', () => {
    const { chart, sel, byKey, got } = setup(13)
    const h = heatmapData(sel, vars(byKey, chart.variableSet), byKey.get(chart.colorKey!)!.index)
    const rowKey = (pid: string, row: number) => `${keyFor(pid)}|${snap.visits.find((v) => v.id === snap.rows[row].visitId)!.name}`
    const expected = new Map(h.rows.map((row, i) => [rowKey(h.participantIds[i], row), h.z[i]]))
    expect(got.rows.length).toBe(h.rows.length)
    got.rows.forEach(([p, visit]: [string, string], i: number) => close(got.z[i], expected.get(`${p}|${visit}`), `${p}`))
    // Rows are grouped by the colour-by category in the app's order.
    const catOf = new Map(h.rows.map((row, i) => [rowKey(h.participantIds[i], row), h.cats[i]]))
    const order = got.rows.map(([p, visit]: [string, string]) => h.categories.indexOf(catOf.get(`${p}|${visit}`)!))
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it('table', () => {
    const { sel, got } = setup(14)
    expect(got.rows).toBe(sel.rows.length)
  })

  it.skipIf(!hasNbclient)('the whole notebook runs top to bottom', () => {
    const script = String.raw`
import sys, nbformat
from nbclient import NotebookClient
nb = nbformat.read(sys.argv[2], as_version=4)
nbformat.validate(nb)
NotebookClient(nb, timeout=120, kernel_name="python3", resources={"metadata": {"path": sys.argv[1]}}).execute()
errors = [o for c in nb.cells if c.cell_type == "code" for o in c.outputs if o.output_type == "error"]
images = sum(1 for c in nb.cells if c.cell_type == "code" for o in c.outputs if "image/png" in o.get("data", {}))
print("@@RESULT@@", len(errors), images)
`
    writeFileSync(join(dir, 'run_nb.py'), script)
    const out = execFileSync(python, [join(dir, 'run_nb.py'), dir, join(dir, pkg.notebookName)], { encoding: 'utf8', env: { ...process.env, MPLBACKEND: 'module://matplotlib_inline.backend_inline' }, maxBuffer: 64 * 1024 * 1024 })
    const [errors, images] = out.slice(out.indexOf('@@RESULT@@') + 10).trim().split(/\s+/).map(Number)
    expect(errors).toBe(0)
    expect(images).toBe(14)
  }, 240_000)
})
