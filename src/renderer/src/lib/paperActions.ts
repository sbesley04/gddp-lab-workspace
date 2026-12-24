// Putting the chart on screen into the paper: one click saves the view (pinned, like any saved view) and adds it as a figure.
import type { ChartConfig, SavedViewSpec, SelectionSpec } from '@core/types'
import type { PaperDraft, PaperText } from '@core/paper'
import { normalizeChart } from '@core/chartStyle'
import { suggestViewName } from '@core/naming'
import { call } from '../api'
import { useStore } from '../store'
import type { ViewRecord } from '../components/Board'

export interface PaperState {
  draft: PaperDraft
  text: PaperText
  updatedAt: string | null
}

export const newId = () => Math.random().toString(36).slice(2, 10)
export const MISSING_POLICY = 'Missing values are excluded from summaries and plots and counted separately; never imputed.'
export const viewSpec = (selection: SelectionSpec, chart: ChartConfig): SavedViewSpec => ({ schema: 1, selection, chart, transformations: [], missingDataPolicy: MISSING_POLICY })

/** The same settings give the same text, whatever order their fields are stored in. */
const settingsKey = (s: SavedViewSpec) =>
  JSON.stringify([s.selection, normalizeChart(s.chart)], (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v))

/** Replaces a view everywhere in a draft: in its figures and in the participant table. */
export const swapView = (d: PaperDraft, from: string, to: string): PaperDraft => ({
  ...d,
  figures: d.figures.map((f) => ({ ...f, panels: f.panels.map((p) => (p === from ? to : p)) })),
  table: d.table && d.table.viewId === from ? { ...d.table, viewId: to } : d.table
})

const figureOf = (d: PaperDraft, viewId: string) => d.figures.findIndex((f) => f.panels.includes(viewId)) + 1

/** Adds the chart in Explore to the paper, or puts it in the place of the view being edited. Returns what happened. */
export async function addToPaper(selection: SelectionSpec, replace: string | null): Promise<string> {
  const { chart, snapshot, asOf, filter, qcExclude, visitIds } = useStore.getState()
  if (!snapshot) throw new Error('No dataset is open.')
  const metadataVersion = asOf ?? snapshot.metadataVersion
  const spec = viewSpec(selection, chart)
  const [paper, views] = await Promise.all([call<PaperState>('paper:get'), call<ViewRecord[]>('views:list')])
  const same = views.find((v) => v.metadataVersion === metadataVersion && settingsKey(v.spec) === settingsKey(spec))
  if (same && figureOf(paper.draft, same.id)) return `This chart is already Figure ${figureOf(paper.draft, same.id)} in your paper.`
  const view = same ?? (await call<ViewRecord>('views:save', { name: suggestViewName(snapshot, chart, filter, qcExclude, visitIds), description: null, metadataVersion, spec }))
  if (replace && figureOf(paper.draft, replace)) {
    const n = figureOf(paper.draft, replace)
    await call('paper:save', { draft: swapView(paper.draft, replace, view.id) })
    return `Figure ${n} updated.`
  }
  await call('paper:save', { draft: { ...paper.draft, figures: [...paper.draft.figures, { id: newId(), title: null, width: 'single', panels: [view.id] }] } })
  return `Added to your paper as Figure ${paper.draft.figures.length + 1}.`
}
