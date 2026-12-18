// A synthetic board for the notebook export tests: one snapshot, views of every chart type, a note and a deleted view.
import { syntheticSnapshot } from './synthetic'
import { emptyFilter, type ChartConfig, type DatasetSnapshot, type SelectionSpec } from '@core/types'
import type { BoardCardInput, BoardPackageInput } from '@core/boardNotebook'
import { createHash } from 'node:crypto'

export function boardSnapshot(): DatasetSnapshot {
  const s = syntheticSnapshot(7, { participants: 60, visits: 3, numeric: 6, categorical: 2, gaps: 0.15, flags: 0.06 })
  // Labels that exercise quoting in Python strings and Markdown.
  s.variables[0].meta.displayLabel = { value: 'IL-6 "plasma" \\ test', status: 'confirmed', provenance: 'curator', revisionId: null }
  s.variables[0].meta.unit = { value: 'pg/mL', status: 'confirmed', provenance: 'curator', revisionId: null }
  s.variables[1].meta.displayLabel = { value: 'NfL\nline two # not code', status: 'tentative', provenance: 'legend', revisionId: null }
  // Strictly positive values for log axes and Box-Cox, with a few censored and missing cells kept.
  s.values[2] = s.values[2].map((v) => (v.k === 'number' ? { ...v, v: Math.abs(v.v) + 0.5, raw: String(Math.abs(v.v) + 0.5) } : v))
  s.values[3] = s.values[3].map((v) => (v.k === 'number' ? { ...v, v: Math.abs(v.v) + 1, raw: String(Math.abs(v.v) + 1) } : v))
  return s
}

export const baseline = (s: DatasetSnapshot, extra: Partial<SelectionSpec> = {}): SelectionSpec => ({
  datasetVersionId: s.datasetVersionId, visitIds: ['v0'], participantIds: null, qc: { exclude: ['curator_exclusion'] }, filter: emptyFilter(), ...extra
})

export const chart = (c: Partial<ChartConfig>): ChartConfig => ({ type: 'scatter', measureKey: null, compareKey: null, groupKey: null, xScale: 'linear', yScale: 'linear', tableColumns: [], ...c })

const analysis = { requested: true, fitLine: true, confidenceBand: true, predictionBand: true, meanCi: true }

/** Every chart type and the options that change what is drawn. */
export function boardViews(s: DatasetSnapshot): { name: string; selection: SelectionSpec; chart: ChartConfig }[] {
  const all = baseline(s, { visitIds: 'all' })
  const strictQc = baseline(s, { qc: { exclude: ['curator_exclusion', 'sample_warning', 'target_warning'] } })
  return [
    { name: 'Box by group, coloured', selection: baseline(s), chart: chart({ type: 'distribution', measureKey: 'n0', groupKey: 'c0', colorKey: 'c1', analysis }) },
    { name: 'Box, log axis + bounds', selection: strictQc, chart: chart({ type: 'distribution', measureKey: 'n1', groupKey: 'c0', yScale: 'log', yMin: 0.5, yMax: 30 }) },
    { name: 'Box, Box-Cox, all visits', selection: all, chart: chart({ type: 'distribution', measureKey: 'n2', transformMeasure: 'boxcox', analysis }) },
    { name: 'Box, z-score', selection: baseline(s), chart: chart({ type: 'distribution', measureKey: 'n4', groupKey: 'c1', transformMeasure: 'zscore' }) },
    { name: 'Histogram by group', selection: baseline(s), chart: chart({ type: 'distribution', distStyle: 'histogram', measureKey: 'n3', groupKey: 'c0', transformMeasure: 'log2' }) },
    { name: 'Histogram', selection: all, chart: chart({ type: 'distribution', distStyle: 'histogram', measureKey: 'n5' }) },
    { name: 'Scatter with fit', selection: baseline(s), chart: chart({ type: 'scatter', measureKey: 'n0', compareKey: 'n4', colorKey: 'c0', analysis }) },
    { name: 'Scatter log-log', selection: baseline(s), chart: chart({ type: 'scatter', measureKey: 'n2', compareKey: 'n3', xScale: 'log', yScale: 'log', analysis: { ...analysis, predictionBand: false } }) },
    { name: 'Scatter transforms, bounds', selection: strictQc, chart: chart({ type: 'scatter', measureKey: 'n1', compareKey: 'n5', transformMeasure: 'rank', transformCompare: 'sqrt', xMin: 0, yMax: 40 }) },
    { name: 'Scatter, all visits (no fit)', selection: all, chart: chart({ type: 'scatter', measureKey: 'n2', compareKey: 'n3', transformMeasure: 'log10', transformCompare: 'center', analysis }) },
    { name: 'PCA biplot', selection: baseline(s), chart: chart({ type: 'pca', variableSet: ['n0', 'n1', 'n2', 'n3', 'n4', 'n5'], colorKey: 'c0', pcaVectors: true }) },
    { name: 'Correlation, Spearman', selection: all, chart: chart({ type: 'correlation', variableSet: ['n0', 'n1', 'n2', 'n3', 'n4'], corrMethod: 'spearman' }) },
    { name: 'Correlation, Pearson', selection: baseline(s), chart: chart({ type: 'correlation', variableSet: ['n0', 'n1', 'n2', 'n3'], corrMethod: 'pearson' }) },
    { name: 'Heatmap by group', selection: baseline(s), chart: chart({ type: 'heatmap', variableSet: ['n0', 'n1', 'n2', 'n5'], colorKey: 'c1' }) },
    { name: 'Table', selection: baseline(s), chart: chart({ type: 'table', tableColumns: ['n0', 'c0', 'n1'] }) }
  ]
}

export const keyFor = (pid: string) => 'P-' + createHash('sha256').update(pid).digest('hex').slice(0, 10).toUpperCase()

export function boardInput(s: DatasetSnapshot, images = true): BoardPackageInput {
  const views = boardViews(s)
  const cards: BoardCardInput[] = views.map((v, i) => ({
    kind: 'view', id: `card${i}`, x: (i % 3) * 700, y: Math.floor(i / 3) * 520, w: 640, h: 480, style: null, snapshot: s,
    fingerprint: 'ab'.repeat(32),
    view: { id: `view${i}`, name: v.name, datasetVersionNumber: 1, metadataVersion: 0, metadataChangedSince: 0, spec: { selection: v.selection, chart: v.chart } }
  }))
  cards.push({ kind: 'note', id: 'note1', x: 0, y: 99999, text: 'Compare *these* <b>two</b>\nsecond line' })
  cards.push({ kind: 'view', id: 'gone', x: 10, y: 99999, w: 640, h: 480, style: null, snapshot: null, fingerprint: null, view: null })
  // A 1×1 transparent PNG stands in for the drawn image.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
  return {
    boardName: 'Cytokines: "baseline" / follow-up', createdAt: '2026-12-18T10:00:00.000Z', appVersion: '0.4.0-test', keyMode: 'project_pseudonym', keyFor, cards,
    images: images ? Object.fromEntries(cards.map((c) => [c.id, png])) : undefined
  }
}
