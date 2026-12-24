// What a figure panel shows, in words: title, legend, results sentences, statistics table and the facts the paper
// checks need. Built from the pinned view and the selection engine, never from what is drawn on screen.
// Text never contains a participant identifier or the source file name.

import type { ChartConfig, DatasetSnapshot, SelectionSpec, VariableInfo } from './types'
import { normalizeChart } from './chartStyle'
import { computeSelection, describeFilter, getObservation, isUsable, type SelectionResult } from './selection'
import { distributionData, histogramBins, isSpecialGroup, scatterData, type PlotPoint } from './chartData'
import { transformedVariable } from './transforms'
import { analyseDistribution, analyseScatter, distributionTests, meanMarker, overlaysAllowed, scatterTests, type TestEntry } from './analysisRun'
import { repeatInfo, visitsOfRows, type RepeatInfo } from './independence'
import { biplotVectors, pcaPlot } from './pca'
import { correlationFromSelection, heatmapData } from './matrix'
import { label, unitText } from './labels'
import { effectiveType, type EffectiveType } from './boardNotebook'
import { countOf, listText, num } from './reportFormat'
import { logOf, distributionResultText, distributionTable, distributionTestText, scatterResultText, scatterTable, scatterTestText, type MethodKey } from './reportText'

export interface PanelContent {
  type: EffectiveType
  title: string
  /** Sentences for the figure legend. */
  legend: string[]
  /** Results sentences; tests appear only when the view was saved with computed statistics. */
  results: string[]
  /** Group summaries and tests with full precision, for a CSV file; null when no statistics were computed. */
  table: string[][] | null
  tests: TestEntry[]
  methods: MethodKey[]
  variables: VariableInfo[]
  /** Keys of the variables shown as quantities, which need a unit. Groups and colours do not. */
  quantities: string[]
  rows: number
  participants: number
  repeats: RepeatInfo
  /** Statistics were asked for but not run, because participants contribute more than one visit. */
  blocked: boolean
  /** Measures (or groups) with enough censored values to bias a mean. */
  censored: string[]
  flagged: number
  unresolved: number
  /** Size of every comparison group, for the small-group check. */
  groupSizes: { label: string; n: number }[]
  /** Values left out by forced axis bounds or a log axis. */
  hiddenByAxes: number
  /** Why the panel cannot be drawn, or null. */
  problem: string | null
}

const flagCounts = (pts: Pick<PlotPoint, 'flagged' | 'unresolved'>[]) => ({ flagged: pts.filter((p) => p.flagged).length, unresolved: pts.filter((p) => p.unresolved && !p.flagged).length })
const outside = (v: number, min: number | null, max: number | null) => (min !== null && v < min) || (max !== null && v > max)

function flagSentence(flagged: number, unresolved: number): string[] {
  const out: string[] = []
  if (flagged) out.push(`${flagged === 1 ? 'The triangle marks 1 value' : `Triangles mark ${flagged} values`} with a quality-control flag, included in the analysis.`)
  if (unresolved) out.push(`${unresolved === 1 ? 'The open diamond marks 1 value' : `Open diamonds mark ${unresolved} values`} whose source formatting has not been resolved, included in the analysis.`)
  return out
}

function leftOut(parts: { n: number; what: string }[]): string[] {
  const shown = parts.filter((p) => p.n > 0)
  return shown.length ? [`Not shown: ${listText(shown.map((p) => `${p.n} ${p.what}`))}.`] : []
}

/** Visits and filter, from the rows the panel uses: a measure taken at one visit is not pooled across the others. */
function scopeSentences(sel: SelectionResult, spec: SelectionSpec, rows: number[]): string[] {
  const visits = visitsOfRows(sel.ctx.snapshot, rows)
  const out: string[] = []
  if (visits.length === 1) out.push(`Data are from ${visits[0].name}.`)
  else if (visits.length > 1) out.push(`Data are pooled across ${visits.length} visits (${listText(visits.map((v) => v.name))}).`)
  if (spec.filter.children.length) out.push(`Included: ${describeFilter(sel.ctx, spec.filter)}.`)
  return out
}

const pointSentence = (rep: RepeatInfo) => (rep.repeated ? `Each point is one observation (${rep.rows} observations from ${rep.participants} participants).` : 'Each point is one participant.')
const namesText = (vars: VariableInfo[]) => (vars.length <= 12 ? listText(vars.map(label)) : `${vars.length} measures`)

/** Labels from a workbook can hold line breaks, which have no place in a sentence. */
export const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

/** Everything a legend, a results section and the checks need for one saved view. */
export function panelContent(snapshot: DatasetSnapshot, spec: SelectionSpec, chart: ChartConfig): PanelContent {
  const c = describePanel(snapshot, spec, chart)
  return { ...c, title: oneLine(c.title), legend: c.legend.map(oneLine), results: c.results.map(oneLine), censored: c.censored.map(oneLine), table: c.table?.map((r) => r.map(oneLine)) ?? null }
}

/** A variable's curated description: a later change to any of it changes an axis title, a legend or the methods. */
export const variableState = (v: VariableInfo) => [v.key, label(v), v.meta.unit.value, v.meta.unit.status, v.meta.specimen.value, v.meta.assay.value, v.meta.definition.value, v.quasiIdentifier]

/** Everything a panel shows or its text draws on, as one string. Two versions differ when curation changed any of it. */
export function shownState(snapshot: DatasetSnapshot, spec: SelectionSpec, content: PanelContent): string {
  const sel = computeSelection(snapshot, spec)
  const mark = (row: number, v: VariableInfo) => {
    const o = getObservation(sel.ctx, row, v.index)
    if (!isUsable(o)) return 0
    return o.flags.some((f) => f.category === 'unresolved_highlight') ? 2 : o.flags.some((f) => f.category) ? 3 : 1
  }
  return JSON.stringify([content.title, content.legend, content.results, content.variables.map(variableState), sel.rows.map((r) => [r, ...content.variables.map((v) => mark(r, v))])])
}

function describePanel(snapshot: DatasetSnapshot, spec: SelectionSpec, chartIn: ChartConfig): PanelContent {
  const chart = normalizeChart(chartIn)
  const byKey = new Map(snapshot.variables.map((v) => [v.key, v]))
  const type = effectiveType(chart, byKey)
  const sel = computeSelection(snapshot, spec)
  const measure = chart.measureKey ? byKey.get(chart.measureKey) : undefined
  const compare = chart.compareKey ? byKey.get(chart.compareKey) : undefined
  const group = chart.groupKey ? byKey.get(chart.groupKey) ?? null : null
  const color = chart.colorKey ? byKey.get(chart.colorKey) ?? null : null
  const base: PanelContent = {
    type, title: '', legend: [], results: [], table: null, tests: [], methods: [], variables: [], quantities: [], rows: sel.rows.length, participants: sel.participantIds.length,
    repeats: repeatInfo(snapshot, sel.rows), blocked: false, censored: [], flagged: 0, unresolved: 0, groupSizes: [], hiddenByAxes: 0, problem: null
  }
  if (!sel.rows.length) return { ...base, title: measure ? label(measure) : 'Empty selection', problem: 'No row matches this selection.' }

  if (type === 'distribution' || type === 'histogram') {
    if (!measure) return { ...base, title: 'Distribution', problem: 'The measure is not in this dataset version.' }
    const hist = type === 'histogram'
    const tf = chart.transformMeasure
    const shown = transformedVariable(measure, tf)
    const scale = hist ? 'linear' : chart.yScale
    const colorBy = hist ? null : color
    const data = distributionData(sel, measure.index, group?.index ?? null, scale, { transform: tf, colorVar: colorBy?.index ?? null })
    const res = analyseDistribution(data)
    const drawn = data.groups.flatMap((g) => g.points)
    const rep = repeatInfo(snapshot, drawn.map((p) => p.row))
    const scope = scopeSentences(sel, spec, data.groups.flatMap((g) => [...g.points, ...g.nonPositiveHidden]).map((p) => p.row))
    const asked = chart.analysis.requested
    const beyond = hist ? 0 : drawn.filter((p) => outside(p.value, chart.yMin, chart.yMax)).length
    const nonPositive = data.groups.reduce((s, g) => s + g.nonPositiveHidden.length, 0)
    const flags = hist ? { flagged: 0, unresolved: 0 } : flagCounts(drawn)
    const legend: string[] = []
    if (hist) {
      const bins = histogramBins(drawn.map((p) => p.value))
      legend.push(`Histogram of ${label(shown)} (${unitText(shown)})${bins ? `, bin width ${+bins.width.toPrecision(6)}` : ''}${group ? `; bars are stacked by ${label(group)}` : ''}.`)
    } else {
      legend.push(`${pointSentence(rep)} Boxes show the median and quartiles; whiskers show the minimum and maximum.`)
      const boxes = data.groups.filter((g) => g.summary.n && !(scale === 'log' && g.nonPositiveHidden.length))
      const markers = asked && chart.analysis.meanCi && overlaysAllowed(drawn) ? boxes.map((g) => ({ g, m: meanMarker(g, scale) })) : []
      if (markers.some((x) => x.m)) legend.push('The filled circle and bar beside each box show the mean and its 95% confidence interval.')
      const belowZero = scale === 'log' ? markers.filter((x) => !x.m && meanMarker(x.g, 'linear')).map((x) => x.g.label) : []
      if (belowZero.length) legend.push(`No mean is drawn ${group ? `for ${listText(belowZero)} ` : ''}because its 95% confidence interval reaches zero or below.`)
      const cut = boxes.some((g) => [g.summary.min, g.summary.max].some((v) => v !== null && outside(v, chart.yMin, chart.yMax))) || markers.some(({ m }) => m && (outside(m.lower, chart.yMin, chart.yMax) || outside(m.upper, chart.yMin, chart.yMax)))
      if (cut) legend.push(`Boxes${markers.some((x) => x.m) ? ', whiskers and means' : ' and whiskers'} are cut at the axis limits.`)
      if (colorBy) legend.push(`Colours show ${label(colorBy)}.`)
      if (scale === 'log') legend.push('The y axis is logarithmic.')
    }
    if (scale === 'log' && data.groups.some((g) => g.nonPositiveHidden.length)) legend.push('No box is drawn for a group with a zero or negative value.')
    if (group) {
      const named = data.groups.filter((g) => !isSpecialGroup(g.label))
      const without = data.groups.filter((g) => isSpecialGroup(g.label)).reduce((s, g) => s + g.summary.n, 0)
      legend.push(`${named.length ? `n = ${named.map((g) => `${g.summary.n} (${g.label})`).join(', ')}` : 'No group has a value'}${without ? `; ${without} without a usable value for ${label(group)} ${without === 1 ? 'is' : 'are'} shown separately${asked && !res.blocked ? ' and not tested' : ''}` : ''}.`)
    } else legend.push(`n = ${data.groups.reduce((s, g) => s + g.summary.n, 0)}.`)
    legend.push(...scope, ...data.transformNotes)
    legend.push(...leftOut([
      { n: data.totals.missing, what: 'missing' },
      { n: data.totals.censored, what: 'censored (reported only as below or above a limit)' },
      { n: data.totals.nonNumeric, what: 'non-numeric' },
      { n: data.totals.qcExcluded, what: 'excluded for quality control' },
      { n: data.transformDropped, what: 'not defined for the transform' },
      { n: nonPositive, what: 'zero or negative on the logarithmic axis' },
      { n: beyond, what: 'beyond the axis limits' }
    ]))
    legend.push(...flagSentence(flags.flagged, flags.unresolved))
    const blocked = asked && res.blocked
    if (asked && !res.blocked) legend.push(...distributionTestText(res))
    if (blocked) legend.push('No test is reported, because participants contribute more than one visit.')
    return {
      ...base, legend, blocked, ...flags,
      title: `${label(shown)}${group ? ` by ${label(group)}` : ''}`,
      results: [`${label(shown)} (${unitText(shown)}): ${distributionResultText(asked ? res : { ...res, two: null, many: null })}`],
      table: distributionTable(asked ? res : { ...res, two: null, many: null }),
      tests: asked ? distributionTests(res) : [],
      methods: ['describe', ...(asked && !res.blocked ? (['normality', ...(res.two ? ['two'] : []), ...(res.many ? ['many'] : [])] as MethodKey[]) : [])],
      variables: [measure, ...(group ? [group] : []), ...(colorBy ? [colorBy] : [])],
      quantities: [measure.key],
      repeats: rep,
      censored: data.groups.filter((g) => g.censoring.biased).map((g) => (group ? `${label(measure)}, ${g.label}` : label(measure))),
      groupSizes: group ? data.groups.filter((g) => g.summary.n > 0 && !isSpecialGroup(g.label)).map((g) => ({ label: g.label, n: g.summary.n })) : [],
      hiddenByAxes: beyond + nonPositive,
      problem: drawn.length ? null : 'No usable value to draw.'
    }
  }

  if (type === 'scatter') {
    if (!measure || !compare) return { ...base, title: 'Two measures', problem: 'A measure is not in this dataset version.' }
    const x = transformedVariable(compare, chart.transformCompare)
    const y = transformedVariable(measure, chart.transformMeasure)
    const data = scatterData(sel, compare.index, measure.index, chart.xScale, chart.yScale, { transformX: chart.transformCompare, transformY: chart.transformMeasure, colorVar: color?.index ?? null })
    const res = analyseScatter(data, chart)
    const asked = chart.analysis.requested
    const rep = repeatInfo(snapshot, data.points.map((p) => p.row))
    const scope = scopeSentences(sel, spec, [...data.points, ...data.hidden].map((p) => p.row))
    const beyond = data.points.filter((p) => outside(p.x, chart.xMin, chart.xMax) || outside(p.y, chart.yMin, chart.yMax)).length
    const flags = flagCounts(data.points)
    const legend = [`${pointSentence(rep)} n = ${countOf(data.points.length, 'complete pair')}.`]
    if (color) legend.push(`Colours show ${label(color)}.`)
    if (chart.xScale === 'log' || chart.yScale === 'log') legend.push(chart.xScale === chart.yScale ? 'Both axes are logarithmic.' : `The ${chart.xScale === 'log' ? 'x' : 'y'} axis is logarithmic.`)
    if (asked && res.fit) {
      const a = chart.analysis
      const parts = [
        a.fitLine ? 'the solid line is the least-squares fit' : null,
        a.confidenceBand ? `the ${chart.yScale === 'log' ? 'inner dashed lines show' : 'shaded band shows'} its 95% confidence interval` : null,
        a.predictionBand ? `the ${chart.yScale === 'log' ? 'outer ' : ''}dashed lines show the 95% prediction interval` : null
      ].filter((p): p is string => !!p)
      if (parts.length) legend.push(`${parts.join('; ').replace(/^./, (c) => c.toUpperCase())}.`)
    }
    legend.push(...scope, ...data.transformNotes)
    legend.push(...leftOut([
      { n: data.missingX + data.missingY + data.missingBoth, what: 'with a missing value' },
      { n: data.unevaluable, what: 'with a censored or non-numeric value' },
      { n: data.qcExcluded, what: 'excluded for quality control' },
      { n: data.transformDropped, what: 'not defined for the transform' },
      { n: data.hidden.length, what: 'zero or negative on a logarithmic axis' },
      { n: beyond, what: 'beyond the axis limits' }
    ]))
    legend.push(...flagSentence(flags.flagged, flags.unresolved))
    if (asked && !res.blocked) legend.push(...scatterTestText(res))
    if (asked && res.blocked) legend.push('No test is reported, because participants contribute more than one visit.')
    return {
      ...base, legend, blocked: asked && res.blocked, ...flags,
      title: `${label(y)} against ${label(x)}`,
      results: [asked && !res.blocked ? `${label(y)} and ${label(x)}: ${scatterResultText(res)}` : `${label(y)} and ${label(x)}: ${countOf(data.points.length, 'complete pair')}; no association test was run.`],
      table: asked && !res.blocked ? scatterTable(res) : null,
      tests: asked ? scatterTests(res, { x: label(x), y: label(y) }) : [],
      methods: asked && !res.blocked ? ['correlation', ...(res.fit ? (['regression'] as MethodKey[]) : []), ...(logOf(res) ? (['logAxis'] as MethodKey[]) : [])] : [],
      variables: [measure, compare, ...(color ? [color] : [])],
      quantities: [measure.key, compare.key],
      repeats: rep,
      censored: [data.censoring.y.biased ? label(measure) : null, data.censoring.x.biased ? label(compare) : null].filter((s): s is string => !!s),
      hiddenByAxes: beyond + data.hidden.length,
      problem: data.points.length ? null : 'No complete pair to draw.'
    }
  }

  const vars = chart.variableSet.map((k) => byKey.get(k)).filter((v): v is VariableInfo => !!v)
  /** Selected rows with at least this many usable numbers among the chosen measures. */
  const rowsWith = (least: number) =>
    sel.rows.filter((r) => vars.filter((v) => { const o = getObservation(sel.ctx, r, v.index); return isUsable(o) && o.value.k === 'number' }).length >= least)
  if (type === 'pca') {
    const plot = pcaPlot(sel, vars, color?.index ?? null)
    const r = plot.result
    const rep = repeatInfo(snapshot, plot.input.rows)
    const flags = flagCounts(plot.points)
    const pct = (i: number) => `${num((r?.varianceExplained[i] ?? 0) * 100, 1)}%`
    const vectors = r && chart.pcaVectors && r.k > 1 ? biplotVectors(r, 0, 1) : null
    const arrows = vectors ? `Arrows show the correlation of ${vectors.hidden ? `the ${vectors.vectors.length} best-represented measures` : 'each measure'} with the two components.` : null
    return {
      ...base, ...flags,
      title: `Principal component analysis of ${countOf(vars.length, 'measure')}`,
      legend: r ? [
        `Scores on the first two components (${pct(0)} and ${pct(1)} of the variance). ${pointSentence(rep)} n = ${plot.points.length}.`,
        `Measures, standardised: ${namesText(vars)}.`,
        ...(color ? [`Colours show ${label(color)}.`] : []), ...(arrows ? [arrows] : []), ...scopeSentences(sel, spec, plot.input.rows),
        ...leftOut([{ n: plot.input.dropped, what: 'without a usable value for every measure' }]), ...flagSentence(flags.flagged, flags.unresolved)
      ] : [],
      results: r ? [`The first two components of ${countOf(vars.length, 'measure')} explained ${pct(0)} and ${pct(1)} of the variance (n = ${plot.points.length} complete observations).`] : [],
      methods: r ? ['pca'] : [],
      variables: [...vars, ...(color ? [color] : [])], quantities: vars.map((v) => v.key), repeats: rep, problem: plot.error
    }
  }
  if (type === 'correlation') {
    const m = correlationFromSelection(sel, vars, chart.corrMethod)
    const ns = m.n.flatMap((row, i) => row.filter((_, j) => j > i))
    const undefinedPairs = m.r.reduce((s, row, i) => s + row.filter((v, j) => j > i && v === null).length, 0)
    const lo = Math.min(...ns)
    const hi = Math.max(...ns)
    const name = chart.corrMethod === 'pearson' ? 'Pearson' : 'Spearman'
    return {
      ...base,
      title: `${name} correlations among ${countOf(vars.length, 'measure')}`,
      legend: [
        `${name} correlation coefficients for each pair of measures, using pairwise complete observations (n = ${lo === hi ? lo : `${lo} to ${hi}`} per pair). No p-values were computed.`,
        ...(undefinedPairs ? [`Grey: ${countOf(undefinedPairs, 'pair')} with fewer than 3 complete observations or no spread.`] : []), ...scopeSentences(sel, spec, rowsWith(2))
      ],
      results: [], methods: ['correlationMatrix'], variables: vars, quantities: vars.map((v) => v.key), problem: vars.length < 2 ? 'Fewer than two measures.' : null
    }
  }
  if (type === 'heatmap') {
    const h = heatmapData(sel, vars, color?.index ?? null)
    const flagged = h.flagged.reduce((s, row) => s + row.filter(Boolean).length, 0)
    return {
      ...base, flagged,
      title: `Heatmap of ${countOf(vars.length, 'measure')}`,
      legend: [
        `Rows are ${base.repeats.repeated ? `observations (${base.repeats.rows} from ${base.repeats.participants} participants)` : `participants (n = ${h.rows.length})`}; columns are measures. Colour is the z-score of each measure, capped at ±3 SD.`,
        ...(color ? [`The first column shows ${label(color)}.`] : []), ...scopeSentences(sel, spec, rowsWith(1)),
        ...(h.missingCells ? [`Grey: ${countOf(h.missingCells, 'cell')} without a usable value.`] : []),
        ...(flagged ? [`Outlined cells (${flagged}) carry a quality-control flag and are included.`] : [])
      ],
      results: [], methods: ['heatmap'], variables: [...vars, ...(color ? [color] : [])], quantities: vars.map((v) => v.key), problem: vars.length ? null : 'No measure chosen.'
    }
  }
  return { ...base, title: 'Table', problem: 'A participant-level table cannot be a figure. Use a chart, or the participant table.' }
}
