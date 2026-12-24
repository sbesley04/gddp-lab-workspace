// Shared ECharts option builders used by Explore and the Compare board, so a chart looks and
// behaves the same everywhere. Styles never change what data is shown, only how it looks.
import type { EChartsCoreOption } from 'echarts/core'
import type { ChartConfig, ChartStyle, VariableInfo } from '@core/types'
import type { DistributionData, ScatterData } from '@core/chartData'
import { histogramBins, isSpecialGroup } from '@core/chartData'
import type { CorrelationMatrix, HeatmapData } from '@core/matrix'
import type { PcaPlot, PcaResult } from '@core/pca'
import { biplotScale, biplotVectors } from '@core/pca'
import { FONT_STACKS } from '@core/chartStyle'
import { linearFit } from '@core/analysis'
import { fitInputs, meanMarker, overlaysAllowed } from '@core/analysisRun'
import { formatNumber } from '@core/values'
import { axisTitle, label } from '../lib/format'
import { cssVar, jitter } from './EChart'

export type FullChart = Required<ChartConfig>

export interface BuildCtx {
  dark: boolean
  /** Selected rows: drawn larger, and every other point is dimmed. */
  highlight: Set<number>
  /** Row under the pointer in a table: drawn larger, nothing dimmed. */
  hover?: number | null
  subtitle: string
  /** Label of the colour-by covariate, shown at the start of the legend. */
  colorTitle?: string | null
  /** Draw without participant identifiers (heatmap row labels), for images that leave the app. */
  hideParticipantIds?: boolean
}

export interface Built {
  option: EChartsCoreOption
  notices: string[]
  /** Pixel height that keeps boxes well proportioned; width grows (and scrolls) with many groups. */
  minWidth: number
  /** Height the chart needs (matrix views grow with the number of rows); undefined = the standard chart height. */
  height?: number
}

const fmt = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? '—' : formatNumber(n))

function palette(style: ChartStyle, dark: boolean) {
  const themed = style.preset === 'glass'
  const autoText = style.background === 'white' ? '#111827' : style.background === 'black' ? '#f3f4f6' : cssVar('--text', dark ? '#eef2fa' : '#0b1220')
  const text = style.textColor ?? autoText
  const onDarkBg = style.background === 'black' || (style.background === 'transparent' && dark)
  return {
    text,
    text2: style.textColor ?? (style.background === 'transparent' ? cssVar('--text-3', '#5d6880') : onDarkBg ? '#cbd5e1' : '#4b5563'),
    grid: onDarkBg ? 'rgba(255,255,255,0.10)' : 'rgba(15,23,42,0.09)',
    point: themed ? cssVar('--pt', style.pointColor) : style.pointColor,
    flag: themed ? cssVar('--pt-qc', style.flagColor) : style.flagColor,
    unresolved: themed ? cssVar('--pt-unresolved', style.unresolvedColor) : style.unresolvedColor,
    box: themed ? (dark ? 'rgba(148,163,184,0.75)' : 'rgba(71,85,105,0.6)') : style.boxColor,
    fit: style.fitColor,
    bg: style.background === 'white' ? '#ffffff' : style.background === 'black' ? '#0b0f17' : 'transparent',
    // Double quotes would end the SVG style attribute ECharts writes the font into, making exports malformed XML.
    font: (FONT_STACKS[style.font] ?? getComputedStyle(document.body).fontFamily).replace(/"/g, "'")
  }
}

function axis(p: ReturnType<typeof palette>, style: ChartStyle) {
  return {
    axisLine: { lineStyle: { color: p.grid } },
    axisTick: { lineStyle: { color: p.grid } },
    axisLabel: { color: p.text2, fontSize: style.fontSize - 0.5 },
    splitLine: { show: style.showGrid, lineStyle: { color: p.grid } },
    nameTextStyle: { color: p.text, fontSize: style.fontSize + 0.5, fontWeight: 600 }
  }
}

function header(title: string, subtitle: string, style: ChartStyle, p: ReturnType<typeof palette>) {
  return {
    show: style.showTitle || style.showSubtitle,
    text: style.showTitle ? title : '',
    subtext: style.showSubtitle ? subtitle : '',
    left: 8,
    top: 0,
    textStyle: { color: p.text, fontSize: style.fontSize + 3, fontWeight: 700 },
    subtextStyle: { color: p.text2, fontSize: style.fontSize - 0.5 }
  }
}

const inBounds = (v: number, min: number | null, max: number | null) => (min === null || v >= min) && (max === null || v <= max)
const clamp = (v: number | null, min: number | null, max: number | null) => (v === null ? null : Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v)))

/** Okabe–Ito palette: distinguishable under the common forms of colour-vision deficiency. */
const CATEGORY_COLORS = ['#0072B2', '#E69F00', '#009E73', '#D55E00', '#CC79A7', '#56B4E9', '#F0E442', '#7f7f7f']
const MISSING_COLOR = '#b0b7c3'

function categoryColors(categories: string[], notices: string[]): Map<string, string> {
  const named = categories.filter((c) => !isSpecialGroup(c))
  if (named.length > CATEGORY_COLORS.length) notices.push(`${named.length} categories: colours repeat after ${CATEGORY_COLORS.length}. Pick a covariate with fewer categories for an unambiguous legend.`)
  return new Map(categories.map((c) => [c, isSpecialGroup(c) ? MISSING_COLOR : CATEGORY_COLORS[named.indexOf(c) % CATEGORY_COLORS.length]]))
}

// The legend names the covariate first ("Sex:"), so an exported chart says what its colours mean.
const legendTitle = (title: string | null | undefined) => (title ? `${title}:` : null)

/** Empty series that only exist to give the legend its entries (the covariate name, then one per category). */
function legendSeries(colors: Map<string, string>, title: string | null | undefined) {
  if (!colors.size) return []
  const head = legendTitle(title)
  return [
    ...(head ? [{ type: 'scatter', name: head, data: [], silent: true, tooltip: { show: false } }] : []),
    ...[...colors].map(([name, color]) => ({ type: 'scatter', name, data: [], itemStyle: { color }, symbolSize: 10, silent: true, tooltip: { show: false } }))
  ]
}

function legendOption(colors: Map<string, string>, title: string | null | undefined, p: ReturnType<typeof palette>, style: ChartStyle) {
  const head = legendTitle(title)
  return {
    show: colors.size > 0,
    data: [...(head ? [{ name: head, icon: 'none', textStyle: { color: p.text, fontWeight: 600 } }] : []), ...colors.keys()],
    selectedMode: false,
    right: 8,
    top: 2,
    width: '55%',
    itemWidth: 10,
    itemHeight: 10,
    type: 'scroll',
    textStyle: { color: p.text2, fontSize: style.fontSize - 0.5 }
  }
}

function symbolFor(pt: { flagged: boolean; unresolved: boolean }) {
  return pt.flagged ? 'triangle' : pt.unresolved ? 'diamond' : 'circle'
}

export function distributionOption(data: DistributionData, measure: VariableInfo, group: VariableInfo | null, chart: FullChart, ctx: BuildCtx): Built {
  const style = chart.style
  const p = palette(style, ctx.dark)
  const { yMin, yMax } = chart
  const notices: string[] = []
  const scale = chart.yScale
  let outside = 0
  let truncated = false
  const hlActive = ctx.highlight.size > 0
  const catColors = categoryColors(data.categories, notices)
  const boxHidden = (g: (typeof data.groups)[number]) => scale === 'log' && g.nonPositiveHidden.length > 0
  const boxes = data.groups.map((g) => {
    if (!g.summary.n || boxHidden(g)) return []
    const raw = [g.summary.min, g.summary.q1, g.summary.median, g.summary.q3, g.summary.max]
    const vals = raw.map((v) => clamp(v, yMin, yMax))
    if (vals.some((v, i) => v !== raw[i])) truncated = true
    return vals
  })
  const points = data.groups.flatMap((g, gi) =>
    g.points.flatMap((pt) => {
      if (!inBounds(pt.value, yMin, yMax)) {
        outside++
        return []
      }
      const hl = ctx.highlight.has(pt.row) || ctx.hover === pt.row
      return [{
        value: [gi, pt.value],
        row: pt.row,
        pid: pt.participantId,
        symbol: symbolFor(pt),
        symbolSize: hl ? style.pointSize + 6 : pt.flagged ? style.pointSize + 2 : style.pointSize,
        symbolOffset: [jitter(pt.row + 1) * 14, 0],
        cat: pt.cat,
        itemStyle: pt.unresolved && !pt.flagged
          ? { color: 'transparent', borderColor: pt.cat !== undefined ? catColors.get(pt.cat) : p.unresolved, borderWidth: 1.8 }
          : { color: pt.cat !== undefined ? catColors.get(pt.cat) : pt.flagged ? p.flag : p.point, opacity: hlActive && !hl ? 0.3 : style.pointOpacity, borderColor: hl ? p.text : 'rgba(255,255,255,0.85)', borderWidth: hl ? 2 : 0.7 }
      }]
    })
  )
  notices.push(...data.transformNotes)
  if (data.transformDropped) notices.push(`${data.transformDropped} value(s) cannot be transformed (e.g. log of a non-positive value) and are left out of this chart.`)
  if (outside) notices.push(`${outside} point(s) lie outside the forced Y bounds and are not drawn (they still count in all statistics).`)
  if (truncated) notices.push('Boxes or whiskers are cut at the forced Y bounds.')
  const series: any[] = [
    {
      type: 'boxplot',
      data: boxes,
      itemStyle: { color: style.boxFill ? hexAlpha(style.preset === 'glass' ? '#94a3b8' : style.boxColor, 0.18) : 'transparent', borderColor: p.box, borderWidth: 1.4 },
      boxWidth: [18, 56],
      z: 1,
      tooltip: {
        formatter: (prm: any) => {
          const g = data.groups[prm.dataIndex]
          const s = g.summary
          return `<b>${g.label}</b><br/>n ${s.n} · mean ${fmt(s.mean)} · SD ${s.sd === null ? 'n/a' : fmt(s.sd)}<br/>median ${fmt(s.median)} · Q1–Q3 ${fmt(s.q1)}–${fmt(s.q3)}<br/>min–max ${fmt(s.min)}–${fmt(s.max)}<br/><span style="opacity:.7">Box: Q1–Q3 (type 7) · whiskers: min–max</span>`
        }
      }
    },
    {
      type: 'scatter',
      z: 3,
      data: points,
      tooltip: { formatter: (prm: any) => `<b>${prm.data.pid}</b>${prm.data.cat !== undefined ? `<br/>${prm.data.cat}` : ''}<br/>${label(measure)}: ${fmt(prm.data.value[1])}${prm.data.symbol === 'triangle' ? '<br/>▲ QC flag (included)' : prm.data.symbol === 'diamond' ? '<br/>◇ Unresolved formatting' : ''}` }
    }
  ]
  // A confidence interval assumes independent observations: not drawn when a participant contributes several rows.
  const independent = overlaysAllowed(data.groups.flatMap((g) => g.points))
  if (chart.analysis.requested && chart.analysis.meanCi && !independent) notices.push('Mean ± 95% CI is not drawn: some participants contribute more than one visit. Restrict the selection to one visit.')
  if (chart.analysis.requested && chart.analysis.meanCi && independent) {
    const markers = data.groups.map((g) => meanMarker(g, scale))
    const bars = markers.map((m, gi) => (m ? [gi, m.mean, m.lower, m.upper] : null))
    if (data.groups.some((g, gi) => !markers[gi] && meanMarker(g, 'linear'))) notices.push('Mean ± 95% CI is not drawn for a group with a value, or an interval, at zero or below: the log axis cannot show it.')
    series.push({
      type: 'custom',
      z: 4,
      clip: true,
      data: bars.filter(Boolean),
      renderItem: (_params: any, api: any) => {
        const x = api.value(0)
        const [cx, cm] = api.coord([x, api.value(1)])
        const [, lo] = api.coord([x, api.value(2)])
        const [, hi] = api.coord([x, api.value(3)])
        // Beside the box, but inside the group's own band when a figure is narrow.
        const off = Math.min(34, api.size([1, 0])[0] / 2 - 8)
        const st = { stroke: p.fit, lineWidth: 2 }
        return {
          type: 'group',
          children: [
            { type: 'line', shape: { x1: cx + off, y1: lo, x2: cx + off, y2: hi }, style: st },
            { type: 'line', shape: { x1: cx + off - 6, y1: lo, x2: cx + off + 6, y2: lo }, style: st },
            { type: 'line', shape: { x1: cx + off - 6, y1: hi, x2: cx + off + 6, y2: hi }, style: st },
            { type: 'circle', shape: { cx: cx + off, cy: cm, r: 4.5 }, style: { fill: p.fit } }
          ]
        }
      },
      tooltip: { formatter: (prm: any) => `Mean ${fmt(prm.data[1])}<br/>95% CI ${fmt(prm.data[2])} – ${fmt(prm.data[3])}` }
    })
  }
  series.push(...legendSeries(catColors, ctx.colorTitle))
  const option: EChartsCoreOption = {
    animation: false,
    backgroundColor: p.bg,
    textStyle: { fontFamily: p.font, fontSize: style.fontSize },
    title: header(axisTitle(measure), ctx.subtitle, style, p),
    legend: legendOption(catColors, ctx.colorTitle, p, style),
    grid: { left: 76, right: 28, top: style.showTitle || style.showSubtitle ? 72 : 24, bottom: group ? 64 : 48 },
    tooltip: { trigger: 'item', confine: true, backgroundColor: cssVar('--paper-solid', '#fff'), borderColor: p.grid, textStyle: { color: cssVar('--text', '#111') } },
    xAxis: { type: 'category', data: data.groups.map((g) => `${g.label}\nn = ${g.summary.n}`), ...axis(p, style), splitLine: { show: false }, name: group ? label(group) : '', nameLocation: 'middle', nameGap: 42 },
    yAxis: { type: scale === 'log' ? 'log' : 'value', name: axisTitle(measure), nameLocation: 'middle', nameGap: 54, scale: yMin === null && yMax === null, min: yMin ?? undefined, max: yMax ?? undefined, ...axis(p, style) },
    series
  }
  return { option, notices, minWidth: Math.max(0, data.groups.length * 120 + 110) }
}

export { fitInputs, type FitInfo } from '@core/analysisRun'

export function scatterOption(data: ScatterData, x: VariableInfo, y: VariableInfo, chart: FullChart, ctx: BuildCtx): Built {
  const style = chart.style
  const p = palette(style, ctx.dark)
  const notices: string[] = []
  let outside = 0
  const hlActive = ctx.highlight.size > 0
  const catColors = categoryColors(data.categories, notices)
  const pts = data.points.flatMap((pt) => {
    if (!inBounds(pt.x, chart.xMin, chart.xMax) || !inBounds(pt.y, chart.yMin, chart.yMax)) {
      outside++
      return []
    }
    const hl = ctx.highlight.has(pt.row) || ctx.hover === pt.row
    return [{
      value: [pt.x, pt.y],
      row: pt.row,
      pid: pt.participantId,
      symbol: symbolFor(pt),
      symbolSize: hl ? style.pointSize + 6 : pt.flagged ? style.pointSize + 3 : style.pointSize + 1,
      cat: pt.cat,
      itemStyle: pt.unresolved && !pt.flagged
        ? { color: 'transparent', borderColor: pt.cat !== undefined ? catColors.get(pt.cat) : p.unresolved, borderWidth: 1.8 }
        : { color: pt.cat !== undefined ? catColors.get(pt.cat) : pt.flagged ? p.flag : p.point, opacity: hlActive && !hl ? 0.3 : style.pointOpacity, borderColor: hl ? p.text : 'rgba(255,255,255,0.85)', borderWidth: hl ? 2 : 0.7 }
    }]
  })
  notices.push(...data.transformNotes)
  if (data.transformDropped) notices.push(`${data.transformDropped} pair(s) include a value that cannot be transformed (e.g. log of a non-positive value) and are left out of this chart.`)
  if (outside) notices.push(`${outside} pair(s) lie outside the forced axis bounds and are not drawn (they still count in all statistics).`)
  const series: any[] = [
    {
      type: 'scatter',
      z: 3,
      data: pts,
      tooltip: { formatter: (prm: any) => `<b>${prm.data.pid}</b>${prm.data.cat !== undefined ? `<br/>${prm.data.cat}` : ''}<br/>${label(x)}: ${fmt(prm.data.value[0])}<br/>${label(y)}: ${fmt(prm.data.value[1])}${prm.data.symbol === 'triangle' ? '<br/>▲ QC flag (included)' : prm.data.symbol === 'diamond' ? '<br/>◇ Unresolved formatting' : ''}` }
    }
  ]
  const a = chart.analysis
  // The fit and its bands assume independent observations: not drawn when a participant contributes several rows.
  const independent = overlaysAllowed(data.points)
  if (a.requested && (a.fitLine || a.confidenceBand || a.predictionBand) && !independent) notices.push('Fit line and bands are not drawn: some participants contribute more than one visit. Restrict the selection to one visit.')
  if (a.requested && (a.fitLine || a.confidenceBand || a.predictionBand) && independent) {
    const fi = fitInputs(data, chart)
    const fit = linearFit(fi.xs, fi.ys)
    if (fit) {
      const lo = Math.min(...fi.xs)
      const hi = Math.max(...fi.xs)
      const steps = 60
      const grid = Array.from({ length: steps + 1 }, (_, i) => lo + ((hi - lo) * i) / steps)
      const bx = (v: number) => (fi.info.transformX ? 10 ** v : v)
      const by = (v: number) => (fi.info.transformY ? 10 ** v : v)
      const pts2 = grid.map((g) => ({ x: bx(g), ...fit.band(g) }))
      const line = (key: 'fit' | 'lower' | 'upper' | 'predLower' | 'predUpper', dashed: boolean, width = 1.4, name = '') => ({
        type: 'line',
        name,
        z: 2,
        silent: true,
        showSymbol: false,
        smooth: false,
        data: pts2.map((q) => [q.x, by(q[key])]),
        lineStyle: { color: p.fit, width, type: dashed ? 'dashed' : 'solid', opacity: dashed ? 0.8 : 1 },
        tooltip: { show: false }
      })
      if (a.confidenceBand) {
        if (!fi.info.transformY) {
          // 'all': by default ECharts stacks only values of the same sign, which moves the band when its lower bound is negative.
          series.push({ type: 'line', z: 1, silent: true, showSymbol: false, stack: 'ci', stackStrategy: 'all', data: pts2.map((q) => [q.x, q.lower]), lineStyle: { opacity: 0 }, tooltip: { show: false } })
          series.push({ type: 'line', z: 1, silent: true, showSymbol: false, stack: 'ci', stackStrategy: 'all', data: pts2.map((q) => [q.x, q.upper - q.lower]), lineStyle: { opacity: 0 }, areaStyle: { color: hexAlpha(style.fitColor, 0.14) }, tooltip: { show: false } })
        } else {
          series.push(line('lower', true, 1))
          series.push(line('upper', true, 1))
        }
      }
      if (a.predictionBand) {
        series.push(line('predLower', true, 1))
        series.push(line('predUpper', true, 1))
      }
      if (a.fitLine) series.push(line('fit', false, 2.2))
      if (fi.info.transformX || fi.info.transformY) notices.push('Fit is computed on the log10 scale shown on the axes.')
    }
  }
  series.push(...legendSeries(catColors, ctx.colorTitle))
  const option: EChartsCoreOption = {
    animation: false,
    backgroundColor: p.bg,
    textStyle: { fontFamily: p.font, fontSize: style.fontSize },
    legend: legendOption(catColors, ctx.colorTitle, p, style),
    title: header(`${label(y)} and ${label(x)}`, `${ctx.subtitle} · ${data.points.length} complete pairs`, style, p),
    grid: { left: 76, right: 30, top: style.showTitle || style.showSubtitle ? 72 : 24, bottom: 58 },
    brush: { xAxisIndex: 0, yAxisIndex: 0, throttleType: 'debounce', throttleDelay: 150, brushStyle: { color: 'rgba(37,99,235,0.08)', borderColor: p.point, borderWidth: 1 }, outOfBrush: { opacity: 0.35 }, seriesIndex: [0] },
    toolbox: { show: false },
    tooltip: { trigger: 'item', confine: true, backgroundColor: cssVar('--paper-solid', '#fff'), borderColor: p.grid, textStyle: { color: cssVar('--text', '#111') } },
    xAxis: { type: chart.xScale === 'log' ? 'log' : 'value', name: axisTitle(x), nameLocation: 'middle', nameGap: 34, scale: chart.xMin === null && chart.xMax === null, min: chart.xMin ?? undefined, max: chart.xMax ?? undefined, ...axis(p, style) },
    yAxis: { type: chart.yScale === 'log' ? 'log' : 'value', name: axisTitle(y), nameLocation: 'middle', nameGap: 54, scale: chart.yMin === null && chart.yMax === null, min: chart.yMin ?? undefined, max: chart.yMax ?? undefined, ...axis(p, style) },
    series
  }
  return { option, notices, minWidth: 0 }
}

export function hexAlpha(hex: string, a: number): string {
  const h = hex.replace('#', '')
  if (h.length !== 6) return hex
  const n = parseInt(h, 16)
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`
}

const pct = (v: number) => `${(v * 100).toFixed(1)}%`

/** Scores plot for two chosen components (0-based indexes). Flags keep their shapes; the covariate sets the colour. */
export function pcaOption(plot: PcaPlot, xi: number, yi: number, chart: FullChart, ctx: BuildCtx): Built {
  const style = chart.style
  const p = palette(style, ctx.dark)
  const notices: string[] = []
  const r = plot.result!
  const catColors = categoryColors(plot.categories, notices)
  const hlActive = ctx.highlight.size > 0
  const data = plot.points.map((pt) => {
    const hl = ctx.highlight.has(pt.row) || ctx.hover === pt.row
    return {
      value: [pt.scores[xi], pt.scores[yi]],
      row: pt.row,
      pid: pt.participantId,
      cat: pt.cat,
      symbol: symbolFor(pt),
      symbolSize: hl ? style.pointSize + 6 : pt.flagged ? style.pointSize + 3 : style.pointSize + 1,
      itemStyle: pt.unresolved && !pt.flagged
        ? { color: 'transparent', borderColor: pt.cat !== undefined ? catColors.get(pt.cat) : p.unresolved, borderWidth: 1.8 }
        : { color: pt.cat !== undefined ? catColors.get(pt.cat) : pt.flagged ? p.flag : p.point, opacity: hlActive && !hl ? 0.3 : style.pointOpacity, borderColor: hl ? p.text : 'rgba(255,255,255,0.85)', borderWidth: hl ? 2 : 0.7 }
    }
  })
  const xName = `PC${xi + 1} (${pct(r.varianceExplained[xi])})`
  const yName = `PC${yi + 1} (${pct(r.varianceExplained[yi])})`
  const series: any[] = [
    {
      type: 'scatter',
      z: 3,
      data,
      tooltip: { formatter: (prm: any) => `<b>${prm.data.pid}</b>${prm.data.cat !== undefined ? `<br/>${prm.data.cat}` : ''}<br/>${xName}: ${fmt(prm.data.value[0])}<br/>${yName}: ${fmt(prm.data.value[1])}${prm.data.symbol === 'triangle' ? '<br/>▲ QC flag (included)' : prm.data.symbol === 'diamond' ? '<br/>◇ Unresolved formatting' : ''}` }
    },
    ...legendSeries(catColors, ctx.colorTitle)
  ]
  if (chart.pcaVectors && xi !== yi) {
    // Correlation biplot: each arrow is a variable's correlation with the two components, all stretched by one factor.
    const { vectors, hidden } = biplotVectors(r, xi, yi)
    const f = biplotScale(r.scores, xi, yi, vectors)
    const ink = p.fit
    series.push({
      type: 'custom',
      name: 'Loading vectors',
      z: 4,
      silent: false,
      data: vectors.map((v) => ({ value: [v.x * f, v.y * f], name: plot.variables[v.index]?.label ?? `Variable ${v.index + 1}`, rx: v.x, ry: v.y })),
      encode: { x: 0, y: 1 },
      tooltip: { formatter: (prm: any) => `<b>${prm.data.name}</b><br/>r with PC${xi + 1}: ${prm.data.rx.toFixed(3)}<br/>r with PC${yi + 1}: ${prm.data.ry.toFixed(3)}` },
      renderItem: (params: any, api: any) => {
        const [x0, y0] = api.coord([0, 0])
        const [x1, y1] = api.coord([api.value(0), api.value(1)])
        const ang = Math.atan2(y1 - y0, x1 - x0)
        const head = 8
        const left = [x1 - head * Math.cos(ang - 0.4), y1 - head * Math.sin(ang - 0.4)]
        const right = [x1 - head * Math.cos(ang + 0.4), y1 - head * Math.sin(ang + 0.4)]
        const name = vectors[params.dataIndex] ? plot.variables[vectors[params.dataIndex].index]?.label ?? '' : ''
        const size = style.fontSize - 1
        // A name that would run past the edge of the plot is moved inwards, so it is never cut off.
        const toRight = Math.cos(ang) >= 0
        const room = name.length * size * 0.58
        const { x: plotX, width: plotW } = params.coordSys
        const at = x1 + 6 * Math.cos(ang)
        const nameX = toRight ? Math.max(plotX, Math.min(at, plotX + plotW - room)) : Math.min(plotX + plotW, Math.max(at, plotX + room))
        return {
          type: 'group',
          children: [
            { type: 'line', shape: { x1: x0, y1: y0, x2: x1, y2: y1 }, style: { stroke: ink, lineWidth: 1.6 } },
            { type: 'polygon', shape: { points: [[x1, y1], left, right] }, style: { fill: ink } },
            {
              type: 'text',
              x: nameX,
              y: y1 + 6 * Math.sin(ang),
              style: { text: name, fill: p.text, fontSize: size, fontFamily: p.font, align: toRight ? 'left' : 'right', verticalAlign: Math.sin(ang) >= 0 ? 'top' : 'bottom' }
            }
          ]
        }
      }
    })
    notices.push(
      `Arrows: each variable's correlation with PC${xi + 1} and PC${yi + 1} (loading × component SD), drawn ×${+f.toPrecision(3)} to fit the scores. ${hidden ? `The ${vectors.length} longest of ${vectors.length + hidden} are shown; the loadings table lists all.` : 'All variables are shown.'}`
    )
  }
  const option: EChartsCoreOption = {
    animation: false,
    backgroundColor: p.bg,
    textStyle: { fontFamily: p.font, fontSize: style.fontSize },
    legend: legendOption(catColors, ctx.colorTitle, p, style),
    title: header(`${chart.pcaVectors && xi !== yi ? 'PCA biplot' : 'PCA'}: PC${xi + 1} vs PC${yi + 1}`, `${ctx.subtitle} · ${r.n} complete observations, ${r.p} variables (standardised)`, style, p),
    grid: { left: 76, right: 30, top: style.showTitle || style.showSubtitle ? 72 : 24, bottom: 58 },
    tooltip: { trigger: 'item', confine: true, backgroundColor: cssVar('--paper-solid', '#fff'), borderColor: p.grid, textStyle: { color: cssVar('--text', '#111') } },
    xAxis: { type: 'value', name: xName, nameLocation: 'middle', nameGap: 34, scale: true, ...axis(p, style) },
    yAxis: { type: 'value', name: yName, nameLocation: 'middle', nameGap: 54, scale: true, ...axis(p, style) },
    series
  }
  return { option, notices, minWidth: 0 }
}

/** Variance explained per component (bars) with the cumulative total (line). */
export function screeOption(r: PcaResult, chart: FullChart, ctx: Pick<BuildCtx, 'dark'>): EChartsCoreOption {
  const style = chart.style
  const p = palette(style, ctx.dark)
  const names = Array.from({ length: r.k }, (_, i) => `PC${i + 1}`)
  return {
    animation: false,
    backgroundColor: p.bg,
    textStyle: { fontFamily: p.font, fontSize: style.fontSize },
    grid: { left: 56, right: 20, top: 16, bottom: 36 },
    tooltip: { trigger: 'axis', confine: true, valueFormatter: (v: number) => `${v.toFixed(1)}%` },
    xAxis: { type: 'category', data: names, ...axis(p, style), axisLabel: { ...axis(p, style).axisLabel, interval: 0, fontSize: style.fontSize - 2 }, splitLine: { show: false } },
    yAxis: { type: 'value', name: 'Variance explained (%)', nameLocation: 'middle', nameGap: 40, min: 0, max: 100, ...axis(p, style) },
    series: [
      { type: 'bar', name: 'Per component', data: r.varianceExplained.map((v) => +(v * 100).toFixed(4)), itemStyle: { color: p.point } },
      { type: 'line', name: 'Cumulative', data: r.cumulative.map((v) => +(v * 100).toFixed(4)), lineStyle: { color: p.fit, width: 2 }, itemStyle: { color: p.fit }, symbolSize: 6 }
    ]
  }
}

/** Histogram with bins shared across groups; groups are stacked in category colours. */
export function histogramOption(data: DistributionData, measure: VariableInfo, group: VariableInfo | null, chart: FullChart, ctx: BuildCtx): Built {
  const style = chart.style
  const p = palette(style, ctx.dark)
  const notices: string[] = []
  const all = data.groups.flatMap((g) => g.points.map((pt) => pt.value))
  const bins = histogramBins(all)
  notices.push(...data.transformNotes)
  if (data.transformDropped) notices.push(`${data.transformDropped} value(s) cannot be transformed (e.g. log of a non-positive value) and are left out of this chart.`)
  if (!bins) return { option: {}, notices, minWidth: 0 }
  const edges = bins.counts.map((_, i) => bins.start + i * bins.width)
  // Each bar is labelled with its range, so a label can't be read as the bar's centre.
  const labels = edges.map((e) => `${fmt(+e.toPrecision(10))}–${fmt(+(e + bins.width).toPrecision(10))}`)
  const grouped = !!group && data.groups.length > 1
  const colors = categoryColors(grouped ? data.groups.map((g) => g.label) : [], notices)
  const series = (grouped ? data.groups : [{ label: 'All selected', points: data.groups.flatMap((g) => g.points) }]).map((g) => {
    const counts = new Array<number>(bins.counts.length).fill(0)
    for (const pt of g.points) counts[Math.min(counts.length - 1, Math.floor((pt.value - bins.start) / bins.width + 1e-9))]++
    return { type: 'bar', name: g.label, stack: 'h', data: counts, barCategoryGap: '4%', itemStyle: { color: grouped ? colors.get(g.label) : p.point, opacity: style.pointOpacity } }
  })
  const option: EChartsCoreOption = {
    animation: false,
    backgroundColor: p.bg,
    textStyle: { fontFamily: p.font, fontSize: style.fontSize },
    title: header(axisTitle(measure), `${ctx.subtitle} · bin width ${fmt(+bins.width.toPrecision(10))} (Freedman–Diaconis, rounded)`, style, p),
    legend: { show: grouped, data: [...(group ? [{ name: `${label(group)}:`, icon: 'none', textStyle: { color: p.text, fontWeight: 600 } }] : []), ...data.groups.map((g) => g.label)], selectedMode: false, right: 8, top: 2, width: '55%', type: 'scroll', itemWidth: 10, itemHeight: 10, textStyle: { color: p.text2, fontSize: style.fontSize - 0.5 } },
    grid: { left: 64, right: 24, top: style.showTitle || style.showSubtitle ? 72 : 24, bottom: 58 },
    tooltip: {
      trigger: 'axis',
      confine: true,
      axisPointer: { type: 'shadow' },
      formatter: (prm: any[]) => {
        const i = prm[0].dataIndex
        const lo = fmt(+edges[i].toPrecision(10))
        const hi = fmt(+(edges[i] + bins.width).toPrecision(10))
        return `<b>${lo} to ${i === edges.length - 1 ? `${hi} (inclusive)` : `under ${hi}`}</b><br/>${prm.map((s) => `${grouped ? `${s.seriesName}: ` : 'n = '}${s.value}`).join('<br/>')}`
      }
    },
    xAxis: { type: 'category', data: labels, name: axisTitle(measure), nameLocation: 'middle', nameGap: 34, ...axis(p, style), splitLine: { show: false }, axisLabel: { ...axis(p, style).axisLabel, interval: 'auto' } },
    yAxis: { type: 'value', name: overlaysAllowed(data.groups.flatMap((g) => g.points)) ? 'Participants' : 'Observations', nameLocation: 'middle', nameGap: 44, minInterval: 1, ...axis(p, style) },
    series: [...series, ...(group ? [{ type: 'bar', name: `${label(group)}:`, data: [], stack: 'h' }] : [])]
  }
  return { option, notices, minWidth: 0 }
}

// Diverging scale (ColorBrewer RdBu): blue negative, white zero, red positive. Missing is a distinct grey, never zero.
const DIVERGING = ['#2166ac', '#67a9cf', '#d1e5f0', '#f7f7f7', '#fddbc7', '#ef8a62', '#b2182b']
const NO_VALUE = '#c9ced8'

function divergingMap(min: number, max: number, p: ReturnType<typeof palette>, style: ChartStyle, text: [string, string], seriesIndex = 0) {
  return { type: 'continuous', min, max, calculable: false, orient: 'vertical', right: 6, top: 'middle', itemHeight: 160, itemWidth: 12, seriesIndex, text, inRange: { color: DIVERGING }, textStyle: { color: p.text2, fontSize: style.fontSize - 1 } }
}

/** Cells without a value. ECharts leaves out empty heatmap cells, so they are drawn as a series of their own. */
const emptyCells = (cells: any[]) => (cells.length ? [{ type: 'heatmap', data: cells, itemStyle: { borderColor: 'transparent' }, label: { show: false } }] : [])

/** Every heatmap series needs a colour map. This hidden one is flat grey; a colour set on a cell still wins. */
const flatGrey = (seriesIndex: number[]) => (seriesIndex.length ? [{ type: 'continuous', show: false, min: 0, max: 1, seriesIndex, inRange: { color: [NO_VALUE, NO_VALUE] } }] : [])

export function correlationOption(m: CorrelationMatrix, vars: VariableInfo[], chart: FullChart, ctx: BuildCtx): Built {
  const style = chart.style
  const p = palette(style, ctx.dark)
  const notices: string[] = []
  const names = vars.map((v) => label(v))
  const k = vars.length
  const data: any[] = []
  const empty: any[] = []
  let undefinedPairs = 0
  for (let i = 0; i < k; i++)
    for (let j = 0; j < k; j++) {
      const r = m.r[i][j]
      if (r === null && i < j) undefinedPairs++
      // White text on the dark ends of the scale keeps strong coefficients readable.
      if (r === null) empty.push({ value: [j, i, 0], n: m.n[i][j], empty: true })
      else data.push({ value: [j, i, r], n: m.n[i][j], ...(Math.abs(r) >= 0.6 ? { label: { color: '#ffffff' } } : {}) })
    }
  if (undefinedPairs) notices.push(`${undefinedPairs} pair(s) have fewer than 3 complete observations or no spread and are shown grey.`)
  const ns = m.n.flatMap((row, i) => row.filter((_, j) => j > i))
  if (ns.length) notices.push(`Pairwise complete observations: n = ${Math.min(...ns)}–${Math.max(...ns)} per pair. Coefficients only; no p-values are computed for a matrix of comparisons.`)
  const showLabels = k <= 14
  const cell = k <= 14 ? 44 : k <= 40 ? 18 : 9
  const side = Math.max(260, cell * k)
  const corrTop = style.showTitle || style.showSubtitle ? 72 : 24
  const option: EChartsCoreOption = {
    animation: false,
    backgroundColor: p.bg,
    textStyle: { fontFamily: p.font, fontSize: style.fontSize },
    title: header(`${m.method === 'pearson' ? 'Pearson' : 'Spearman'} correlations`, `${ctx.subtitle} · ${k} variables`, style, p),
    grid: { left: 150, right: 70, top: corrTop, height: side, width: side },
    tooltip: { confine: true, formatter: (prm: any) => `<b>${names[prm.value[1]]}</b><br/><b>${names[prm.value[0]]}</b><br/>${m.method === 'pearson' ? 'r' : 'ρ'} = ${prm.data.empty ? 'not defined' : (prm.value[2] as number).toFixed(3)} · n = ${prm.data.n}` },
    xAxis: { type: 'category', data: names, ...axis(p, style), splitLine: { show: false }, axisLabel: { ...axis(p, style).axisLabel, rotate: 45, interval: 0, show: k <= 60, width: 120, overflow: 'truncate' } },
    yAxis: { type: 'category', data: names, inverse: true, ...axis(p, style), splitLine: { show: false }, axisLabel: { ...axis(p, style).axisLabel, interval: 0, show: k <= 60, width: 140, overflow: 'truncate' } },
    visualMap: [divergingMap(-1, 1, p, style, ['+1', '−1']), ...flatGrey(empty.length ? [1] : [])],
    series: [{ type: 'heatmap', data, label: { show: showLabels, formatter: (prm: any) => (prm.value[2] as number).toFixed(2), fontSize: style.fontSize - 2, color: '#111827', rich: {} }, itemStyle: { borderColor: p.bg === 'transparent' ? 'rgba(255,255,255,0.6)' : p.bg, borderWidth: k <= 40 ? 1 : 0 } }, ...emptyCells(empty)]
  }
  return { option, notices, minWidth: side + 240, height: corrTop + side + 130 }
}

const Z_CLIP = 3

export function heatmapOption(h: HeatmapData, vars: VariableInfo[], chart: FullChart, ctx: BuildCtx): Built {
  const style = chart.style
  const p = palette(style, ctx.dark)
  const notices: string[] = []
  const catColors = categoryColors(h.categories, notices)
  const annotate = h.categories.length > 0
  const cols = [...(annotate ? [ctx.colorTitle ?? 'Group'] : []), ...vars.map((v) => label(v))]
  const off = annotate ? 1 : 0
  const cells: any[] = []
  const empty: any[] = []
  let clipped = 0
  h.z.forEach((row, i) =>
    row.forEach((z, j) => {
      if (z === null) {
        empty.push({ value: [j + off, i, 0], empty: true })
        return
      }
      if (Math.abs(z) > Z_CLIP) clipped++
      cells.push({ value: [j + off, i, Math.max(-Z_CLIP, Math.min(Z_CLIP, z))], z, raw: h.raw[i][j], flagged: h.flagged[i][j], ...(h.flagged[i][j] ? { itemStyle: { borderColor: '#111827', borderWidth: 1.5 } } : {}) })
    })
  )
  const ann = annotate ? h.cats.map((c, i) => ({ value: [0, i, 0], cat: c, itemStyle: { color: c ? catColors.get(c) : NO_VALUE } })) : []
  if (h.undefinedKeys.length) notices.push(`${h.undefinedKeys.length} variable(s) have fewer than 2 usable values or no spread and are shown grey.`)
  if (h.missingCells) notices.push(`${h.missingCells} cell(s) have no usable value (missing, censored, text or QC-excluded) and are shown grey.`)
  if (clipped) notices.push(`${clipped} cell(s) lie beyond ±${Z_CLIP} SD; their colour is capped at the end of the scale (the tooltip shows the value).`)
  notices.push('Outlined cells carry a QC flag (included under the current policy).')
  const rowPx = h.rows.length <= 40 ? 16 : h.rows.length <= 120 ? 8 : 4
  const colPx = cols.length <= 20 ? 38 : cols.length <= 60 ? 16 : 7
  const height = Math.max(240, rowPx * h.rows.length)
  const width = Math.max(240, colPx * cols.length)
  const heatTop = (style.showTitle || style.showSubtitle ? 72 : 24) + (cols.length <= 80 ? 96 : 16) // room for rotated column labels
  const option: EChartsCoreOption = {
    animation: false,
    backgroundColor: p.bg,
    textStyle: { fontFamily: p.font, fontSize: style.fontSize },
    title: header('Heatmap (z-scores per variable)', `${ctx.subtitle} · ${h.rows.length} participants × ${vars.length} variables`, style, p),
    legend: legendOption(catColors, ctx.colorTitle, p, style),
    grid: { left: 90, right: 70, top: heatTop, height, width },
    tooltip: {
      confine: true,
      formatter: (prm: any) => {
        const pidText = `<b>${h.participantIds[prm.value[1]]}</b>`
        if (annotate && prm.value[0] === 0) return `${pidText}<br/>${ctx.colorTitle ?? 'Group'}: ${prm.data.cat ?? '—'}`
        return `${pidText}<br/>${cols[prm.value[0]]}<br/>${prm.data.empty ? 'No usable value' : `value ${fmt(prm.data.raw)} · z ${prm.data.z.toFixed(2)}`}${prm.data.flagged ? '<br/>▲ QC flag (included)' : ''}`
      }
    },
    xAxis: { type: 'category', data: cols, position: 'top', ...axis(p, style), splitLine: { show: false }, axisLabel: { ...axis(p, style).axisLabel, rotate: 45, interval: 0, show: cols.length <= 80, width: 120, overflow: 'truncate' } },
    yAxis: { type: 'category', data: h.participantIds, inverse: true, ...axis(p, style), splitLine: { show: false }, axisLabel: { ...axis(p, style).axisLabel, show: !ctx.hideParticipantIds, interval: h.rows.length <= 60 ? 0 : 'auto', fontSize: style.fontSize - 2 } },
    visualMap: [divergingMap(-Z_CLIP, Z_CLIP, p, style, [`+${Z_CLIP} SD`, `−${Z_CLIP} SD`]), ...flatGrey([...(annotate ? [1] : []), ...(empty.length ? [annotate ? 2 : 1] : [])])],
    series: [
      { type: 'heatmap', data: cells, itemStyle: { borderColor: 'transparent' } },
      ...(annotate ? [{ type: 'heatmap', data: ann }] : []),
      ...emptyCells(empty),
      ...legendSeries(catColors, ctx.colorTitle)
    ]
  }
  return { option, notices, minWidth: width + 200, height: heatTop + height + 24 }
}
