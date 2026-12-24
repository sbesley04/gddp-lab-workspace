// Draws a saved view: for a board card, for an exported board, or as a figure panel at print size.
import type { DatasetSnapshot, SavedViewSpec, SelectionSpec, VariableInfo } from '@core/types'
import { normalizeChart } from '@core/chartStyle'
import { computeSelection, describeFilter, type SelectionResult } from '@core/selection'
import { distributionData, scatterData } from '@core/chartData'
import { transformedVariable } from '@core/transforms'
import { correlationFromSelection, heatmapData } from '@core/matrix'
import { pcaPlot } from '@core/pca'
import { composeFigure, layoutFigure, mmToPx, pngScale, PRINT_DPI, PRINT_FONT_PX, type FigureWidth } from '@core/figureSize'
import { printStyle, type PaperLook } from '@core/paper'
import { call } from '../api'
import { label, qcPolicyText, rowsText } from '../lib/format'
import { renderOptionSvg, svgToPng } from './EChart'
import { correlationOption, distributionOption, heatmapOption, histogramOption, pcaOption, scatterOption, type Built, type FullChart } from './chartOptions'

// Snapshots pinned to (dataset version, metadata version) never change, so they can be cached.
const snapshotCache = new Map<string, Promise<DatasetSnapshot>>()
export function loadSnapshot(versionId: string, asOf: number) {
  const k = `${versionId}@${asOf}`
  let p = snapshotCache.get(k)
  if (!p) {
    p = call<DatasetSnapshot>('data:snapshot', { datasetVersionId: versionId, asOf })
    p.catch(() => snapshotCache.delete(k))
    snapshotCache.set(k, p)
  }
  return p
}

export type DrawnView = ({ kind: 'chart' } & Built) | { kind: 'note'; text: string } | { kind: 'table'; sel: SelectionResult; cols: VariableInfo[] }

export function drawView(snap: DatasetSnapshot, selection: SelectionSpec, chart: FullChart, opts: { dark: boolean; hideParticipantIds?: boolean }): DrawnView {
  const sel = computeSelection(snap, selection)
  const byKey = new Map(snap.variables.map((v) => [v.key, v]))
  const get = (k: string | null) => (k ? byKey.get(k) ?? null : null)
  const m = get(chart.measureKey)
  const cv = get(chart.colorKey)
  const f = describeFilter(sel.ctx, selection.filter)
  const ctx = {
    dark: opts.dark, highlight: new Set<number>(), hideParticipantIds: opts.hideParticipantIds, colorTitle: cv ? label(cv) : null,
    subtitle: `n = ${rowsText(sel.rows.length, sel.participantIds.length)} · ${f === 'All rows' ? 'no cohort filter' : f} · QC: ${qcPolicyText(selection.qc.exclude)}`
  }
  if (chart.type === 'distribution' && m) {
    const g = get(chart.groupKey)
    const hist = chart.distStyle === 'histogram'
    const data = distributionData(sel, m.index, g?.index ?? null, hist ? 'linear' : chart.yScale, { transform: chart.transformMeasure, colorVar: hist ? null : cv?.index ?? null })
    return { kind: 'chart', ...(hist ? histogramOption : distributionOption)(data, transformedVariable(m, chart.transformMeasure), g, chart, ctx) }
  }
  const set = chart.variableSet.map((k) => byKey.get(k)).filter((v): v is VariableInfo => !!v)
  if (chart.type === 'correlation') return set.length < 2 ? { kind: 'note', text: 'Not enough variables in this view.' } : { kind: 'chart', ...correlationOption(correlationFromSelection(sel, set, chart.corrMethod), set, chart, ctx) }
  if (chart.type === 'heatmap') return set.length < 1 ? { kind: 'note', text: 'Not enough variables in this view.' } : { kind: 'chart', ...heatmapOption(heatmapData(sel, set, cv?.index ?? null), set, chart, ctx) }
  if (chart.type === 'pca') {
    const plot = pcaPlot(sel, set, cv?.index ?? null)
    return plot.result ? { kind: 'chart', ...pcaOption(plot, 0, 1, chart, ctx) } : { kind: 'note', text: plot.error ?? 'No PCA result.' }
  }
  const x = get(chart.compareKey)
  if (chart.type === 'scatter' && m && x) {
    const data = scatterData(sel, x.index, m.index, chart.xScale, chart.yScale, { transformX: chart.transformCompare, transformY: chart.transformMeasure, colorVar: cv?.index ?? null })
    return { kind: 'chart', ...scatterOption(data, transformedVariable(x, chart.transformCompare), transformedVariable(m, chart.transformMeasure), chart, ctx) }
  }
  const cols = (chart.tableColumns.length ? chart.tableColumns : [chart.measureKey, chart.compareKey, chart.groupKey]).map(get).filter((v): v is VariableInfo => !!v)
  return { kind: 'table', sel, cols }
}

// ---------------------------------------------------------------- print

const INK = '#111111'
const CHAR = 0.56 // average width of a character of the sans font, relative to its size

/** Lines a text needs when it is broken to fit `room` pixels. */
const linesFor = (text: string, room: number, size: number) => Math.max(1, Math.ceil((text.length * size * CHAR) / Math.max(20, room)))

/**
 * Restyles a drawn chart for print: solid axis lines, tight margins, a legend that shows every entry, and labels that
 * wrap instead of being dropped. Data, scales and order are untouched. A matrix keeps the size it asks for.
 */
function forPrint(built: Built, w: number, h: number): Record<string, unknown> {
  const o = built.option as any
  const line = { show: true, onZero: false, lineStyle: { color: INK, width: 1 } }
  const axis = (a: any) => ({ ...a, axisLine: line, axisTick: { show: true, lineStyle: { color: INK } }, axisLabel: { ...a.axisLabel, color: INK }, nameTextStyle: { ...a.nameTextStyle, color: INK, fontWeight: 'normal' } })
  const out: any = { ...o, tooltip: { show: false }, brush: undefined, title: { show: false }, xAxis: axis(o.xAxis), yAxis: axis(o.yAxis) }
  const entries: string[] = o.legend?.show ? o.legend.data.map((d: string | { name: string }) => (typeof d === 'string' ? d : d.name)) : []
  const size = PRINT_FONT_PX
  let legendRows = 0
  if (entries.length) {
    let x = Infinity
    for (const e of entries) {
      const need = e.length * size * CHAR + 28
      if (x + need > w - 20) {
        legendRows++
        x = 0
      }
      x += need
    }
    out.legend = { ...o.legend, type: 'plain', left: 4, right: 4, top: 0, width: undefined, itemGap: 10, textStyle: { color: INK, fontSize: size } }
  }
  if (built.height !== undefined) {
    // A matrix sizes its own grid. The heatmap (columns named on top) may use the full width; the scale bar stays beside the cells.
    const grid = { ...o.grid }
    if (o.xAxis.position === 'top') grid.width = Math.max(grid.width, w - grid.left - grid.right)
    out.grid = grid
    if (o.yAxis.axisLabel?.show === false) out.yAxis.axisTick = { show: false }
    out.visualMap = o.visualMap.map((v: any) => (v.show === false ? v : { ...v, right: undefined, left: grid.left + grid.width + 14, textStyle: { ...v.textStyle, color: INK } }))
    return out
  }
  const top = 10 + legendRows * 18
  const right = 14
  const yLines = linesFor(o.yAxis.name ?? '', h - top - 60, size)
  const left = 58 + yLines * 15
  const plot = w - left - right
  const bands: string[] | null = o.series.some((s: any) => s.type === 'boxplot') ? o.xAxis.data : null
  let labelLines = 1
  if (bands) {
    const band = plot / bands.length
    labelLines = Math.max(...bands.map((b) => b.split('\n').reduce((s, part) => s + linesFor(part, band - 6, size), 0)))
    // Without a grouping there is one box, and its label is app wording: print only its n.
    out.xAxis.data = bands.map((b) => b.replace(/^All selected\n/, ''))
    out.xAxis.axisLabel = { ...out.xAxis.axisLabel, interval: 0, width: Math.max(20, band - 6), overflow: 'break', lineHeight: 14 }
    const narrow = Math.min(1, band / 100)
    out.series = o.series.map((s: any) =>
      s.type === 'boxplot' ? { ...s, boxWidth: [6, Math.min(56, band * 0.45)] }
      : s.type === 'scatter' && s.data.length ? { ...s, data: s.data.map((d: any) => ({ ...d, symbolOffset: [d.symbolOffset[0] * narrow, 0] })) }
      : s)
  }
  const xLines = o.xAxis.name ? linesFor(o.xAxis.name, plot, size) : 0
  out.xAxis.nameGap = 12 + labelLines * 14
  out.xAxis.nameTextStyle = { ...out.xAxis.nameTextStyle, width: plot, overflow: 'break', lineHeight: 15 }
  out.yAxis.nameGap = 48
  out.yAxis.nameTextStyle = { ...out.yAxis.nameTextStyle, width: h - top - 50, overflow: 'break', lineHeight: 15 }
  out.grid = { left, right, top, bottom: 14 + labelLines * 14 + xLines * 16 }
  return out
}

export interface PanelSource {
  spec: SavedViewSpec
  snapshot: DatasetSnapshot
}

export interface PrintedFigure {
  svg: string
  widthMm: number
  heightMm: number
  /** Print size of the smallest text, in points. */
  smallestText: number
  png: () => Promise<string>
}

/** Draws a figure at its printed size, or returns why it cannot be drawn. */
export function drawFigure(panels: PanelSource[], width: FigureWidth, look: PaperLook): PrintedFigure | { problem: string } {
  const drawn = panels.map(({ spec, snapshot }) => drawView(snapshot, spec.selection, { ...normalizeChart(spec.chart), style: printStyle(look) }, { dark: false, hideParticipantIds: true }))
  const charts = drawn.flatMap((d) => (d.kind === 'chart' && Object.keys(d.option).length ? [d] : []))
  if (!charts.length || charts.length !== drawn.length) {
    const note = drawn.find((d) => d.kind === 'note')
    return { problem: note?.kind === 'note' ? note.text : 'A panel has nothing to draw.' }
  }
  const layout = layoutFigure(width, charts.map((c) => (c.height !== undefined ? { w: c.minWidth, h: c.height } : null)))
  let shrink = 1
  const svgs = charts.map((c, i) => {
    const box = layout.panels[i]
    const w = c.height !== undefined ? Math.max(c.minWidth, box.w) : box.w
    const h = c.height ?? box.h
    shrink = Math.min(shrink, box.w / w)
    return renderOptionSvg(forPrint(c, w, h), w, h)
  })
  const svg = composeFigure(layout, svgs)
  return {
    svg, widthMm: layout.widthMm, heightMm: layout.heightMm, smallestText: ((PRINT_FONT_PX - (charts.some((c) => c.height !== undefined) ? 2 : 0.5)) / mmToPx(1)) * (72 / 25.4) * shrink,
    png: () => svgToPng(svg, layout.widthPx, layout.heightPx, pngScale(PRINT_DPI), '#ffffff')
  }
}
