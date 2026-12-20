import { create } from 'zustand'
import type { ChartConfig, DatasetSnapshot, FilterGroup, QcCategory, SavedViewSpec } from '@core/types'
import { DEFAULT_QC_POLICY, emptyFilter } from '@core/types'
import { normalizeChart } from '@core/chartStyle'
import { call } from './api'

export interface VersionSummary {
  id: string
  versionNumber: number
  sourceFileName: string
  sha256: string
  sheetName: string
  createdAt: string
  rows: number
  columns: number
  participants: number
  events: string[]
  sourceKind: 'xlsx' | 'csv'
}

export interface ProjectState {
  id: string
  name: string
  folderName: string
  createdAt: string
  syncWarning: string | null
  metadataVersion: number
  versions: VersionSummary[]
  isDemo: boolean
}

export type Page = 'overview' | 'explore' | 'measurements' | 'quality' | 'views' | 'export'

export interface Toast {
  id: number
  kind: 'info' | 'success' | 'error'
  text: string
}

export interface ViewContext {
  id: string
  name: string
  metadataVersion: number
  changedSince: number
}

interface State {
  project: ProjectState | null
  page: Page
  versionId: string | null
  snapshot: DatasetSnapshot | null
  loading: boolean
  /** null = current metadata; a number pins the snapshot to that metadata version (saved views). */
  asOf: number | null
  viewContext: ViewContext | null
  visitIds: string[] | 'all'
  filter: FilterGroup
  qcExclude: QcCategory[]
  chart: ChartConfig
  highlight: number[] // row indexes (linked brushing)
  /** Row under the pointer in an observation table: enlarged on the chart, never treated as a selection. */
  hover: number | null
  inspected: { row: number; variable: number | null } | null
  participantDrawer: string | null
  importOpen: boolean
  paletteOpen: boolean
  /** Statistics panel visibility (UI only); results are computed only once chart.analysis.requested is set. */
  statsOpen: boolean
  /** Index of the current first-run tour step, or null when the tour is not showing. */
  tourStep: number | null
  toasts: Toast[]
  authorLabel: string

  setPage: (p: Page) => void
  setProject: (p: ProjectState | null) => Promise<void>
  refreshProject: () => Promise<void>
  loadVersion: (id: string, asOf?: number | null) => Promise<void>
  reloadSnapshot: () => Promise<void>
  setFilter: (f: FilterGroup) => void
  setQcExclude: (q: QcCategory[]) => void
  setVisits: (v: string[] | 'all') => void
  setChart: (c: Partial<ChartConfig>) => void
  setHighlight: (rows: number[]) => void
  setHover: (row: number | null) => void
  inspect: (i: { row: number; variable: number | null } | null) => void
  openParticipant: (pid: string | null) => void
  setImportOpen: (b: boolean) => void
  setPaletteOpen: (b: boolean) => void
  setStatsOpen: (b: boolean) => void
  startTour: () => void
  setTourStep: (n: number | null) => void
  toast: (kind: Toast['kind'], text: string) => void
  dismissToast: (id: number) => void
  applyView: (view: { id: string; name: string; metadataVersion: number; metadataChangedSince: number; spec: SavedViewSpec }, useCurrentMetadata?: boolean) => Promise<void>
  useCurrentMetadata: () => Promise<void>
  setAuthorLabel: (s: string) => void
}

export const defaultChart = (): ChartConfig => normalizeChart({ type: 'distribution', measureKey: null, compareKey: null, groupKey: null, xScale: 'linear', yScale: 'linear', tableColumns: [] })

function pickDefaults(s: DatasetSnapshot): Partial<ChartConfig> {
  const numeric = s.variables.filter((v) => v.role === 'measure' && (v.kind === 'numeric' || v.kind === 'mixed'))
  const by = (re: RegExp) => numeric.find((v) => re.test(v.header))
  const measure = by(/^IL6$/i) ?? numeric[0]
  const compare = by(/PHQ/i) ?? numeric.find((v) => v !== measure)
  return { measureKey: measure?.key ?? null, compareKey: compare?.key ?? null }
}

let toastSeq = 0

/**
 * "Can leave?" checks. A page with work that would be lost (e.g. unsaved metadata edits) registers one; navigation
 * that would unmount or reload that work (another page, another dataset version, closing the project, the import
 * wizard's commit) awaits canLeave() first. A guard returns false to stay. Saving and reloading after a curation edit
 * is not navigation and is not guarded.
 */
type LeaveGuard = () => boolean | Promise<boolean>
const leaveGuards = new Set<LeaveGuard>()
let pendingLeave: Promise<boolean> | null = null

export function registerLeaveGuard(fn: LeaveGuard): () => void {
  leaveGuards.add(fn)
  return () => void leaveGuards.delete(fn)
}

/** Resolves false if any registered guard declines. Concurrent requests share one answer (one dialog). */
export function canLeave(): Promise<boolean> {
  if (leaveGuards.size === 0) return Promise.resolve(true)
  if (pendingLeave) return pendingLeave
  pendingLeave = (async () => {
    try {
      for (const g of [...leaveGuards]) if (!(await g())) return false
      return true
    } finally {
      pendingLeave = null
    }
  })()
  return pendingLeave
}

/**
 * The one way to navigate: page, dataset version, saved view, or a chart change that comes with a page switch. The
 * change runs only after every leave guard agrees, so a declined switch leaves everything as it was. Without guards
 * it runs at once (synchronously). Resolves whether the change was made.
 */
export function navigate(change: () => void | Promise<void>): Promise<boolean> {
  if (leaveGuards.size === 0) {
    const r = change()
    return r ? r.then(() => true) : Promise.resolve(true)
  }
  return canLeave().then(async (ok) => {
    if (!ok) return false
    await change()
    return true
  })
}

/** Counts snapshot requests; see loadVersion. */
let loadSeq = 0

export const useStore = create<State>((set, get) => ({
  project: null,
  page: 'overview',
  versionId: null,
  snapshot: null,
  loading: false,
  asOf: null,
  viewContext: null,
  visitIds: 'all',
  filter: emptyFilter(),
  qcExclude: [...DEFAULT_QC_POLICY.exclude],
  chart: defaultChart(),
  highlight: [],
  hover: null,
  inspected: null,
  participantDrawer: null,
  importOpen: false,
  paletteOpen: false,
  statsOpen: false,
  tourStep: null,
  toasts: [],
  authorLabel: '',

  setPage: (page) => {
    if (page === get().page) return
    void navigate(() => set({ page }))
  },
  setProject: async (project) => {
    loadSeq++ // a snapshot still loading for the previous project must not land in this one
    set({ project, loading: false, snapshot: null, versionId: null, asOf: null, viewContext: null, filter: emptyFilter(), qcExclude: [...DEFAULT_QC_POLICY.exclude], visitIds: 'all', chart: defaultChart(), highlight: [], hover: null, inspected: null })
    if (project?.versions[0]) await get().loadVersion(project.versions[0].id)
  },
  refreshProject: async () => {
    const p = await call<ProjectState | null>('project:current')
    set({ project: p })
  },
  loadVersion: async (id, asOf = null) => {
    // Only the latest request may set the snapshot: switching versions quickly must not end on an older answer.
    const seq = ++loadSeq
    set({ loading: true })
    try {
      const prev = get().snapshot
      const sameVersion = prev?.datasetVersionId === id
      // A dataset version's rows and values never change, so when this version is already loaded only the parts
      // curation can change are fetched (after an edit, or when a saved view pins an earlier metadata version).
      let snapshot: DatasetSnapshot
      if (sameVersion && prev) {
        const c = await call<Pick<DatasetSnapshot, 'datasetVersionId' | 'metadataVersion' | 'variables' | 'flags'>>('data:curation', { datasetVersionId: id, asOf })
        snapshot = { ...prev, metadataVersion: c.metadataVersion, variables: c.variables, flags: c.flags }
      } else snapshot = await call<DatasetSnapshot>('data:snapshot', { datasetVersionId: id, asOf })
      if (seq !== loadSeq) return
      const chart = sameVersion ? get().chart : { ...defaultChart(), ...pickDefaults(snapshot) }
      set({ snapshot, versionId: id, asOf, chart, ...(sameVersion ? {} : { filter: emptyFilter(), visitIds: 'all' as const, highlight: [], hover: null, inspected: null }) })
    } finally {
      if (seq === loadSeq) set({ loading: false })
    }
  },
  reloadSnapshot: async () => {
    const { versionId, asOf } = get()
    if (versionId) await get().loadVersion(versionId, asOf)
    await get().refreshProject()
  },
  setFilter: (filter) => set({ filter, highlight: [], hover: null }),
  setQcExclude: (qcExclude) => set({ qcExclude }),
  setVisits: (visitIds) => set({ visitIds }),
  setChart: (c) => set({ chart: { ...get().chart, ...c } }),
  setHighlight: (highlight) => set({ highlight }),
  setHover: (hover) => set({ hover }),
  inspect: (inspected) => set({ inspected }),
  openParticipant: (participantDrawer) => set({ participantDrawer }),
  setImportOpen: (importOpen) => set({ importOpen }),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  setStatsOpen: (statsOpen) => set({ statsOpen }),
  startTour: () => set({ tourStep: 0, inspected: null, paletteOpen: false }),
  setTourStep: (tourStep) => set({ tourStep }),
  toast: (kind, text) => {
    const id = ++toastSeq
    // Keep at most three on screen; successes fade quickly, errors stay longer.
    set({ toasts: [...get().toasts.filter((t) => t.text !== text), { id, kind, text }].slice(-3) })
    setTimeout(() => get().dismissToast(id), kind === 'error' ? 9000 : kind === 'success' ? 3200 : 4500)
  },
  dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),
  applyView: async (view, useCurrent = false) => {
    if (!(await canLeave())) return
    const sel = view.spec.selection
    await get().loadVersion(sel.datasetVersionId, useCurrent ? null : view.metadataVersion)
    set({
      filter: sel.filter,
      qcExclude: sel.qc.exclude,
      visitIds: sel.visitIds,
      chart: normalizeChart(view.spec.chart),
      statsOpen: !!view.spec.chart.analysis?.requested,
      viewContext: { id: view.id, name: view.name, metadataVersion: view.metadataVersion, changedSince: useCurrent ? 0 : view.metadataChangedSince },
      page: view.spec.chart.type === 'table' ? 'explore' : 'explore'
    })
  },
  useCurrentMetadata: async () => {
    const { versionId } = get()
    if (!versionId) return
    await get().loadVersion(versionId, null)
    set({ viewContext: null })
  },
  setAuthorLabel: (authorLabel) => set({ authorLabel })
}))

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
