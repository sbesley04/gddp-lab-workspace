// A paper draft: ordered figures made of saved views, one participant table, and the text and checks built from them.
// The draft stores choices only (which views, in what order, how wide); every number, legend and check is recomputed
// from the pinned views each time, so the page, the Word file and the figures cannot disagree.

import type { ChartStyle, DatasetSnapshot, QcCategory, SavedViewSpec, SelectionSpec, VariableInfo } from './types'
import { QC_CATEGORY_LABELS } from './types'
import { STYLE_PRESETS } from './chartStyle'
import { oneLine, panelContent, shownState, variableState, type PanelContent } from './figureText'
import { analysisFingerprint, type TestEntry } from './analysisRun'
import { filterVariables } from './selection'
import { FIGURE_WIDTHS, panelLetter, PRINT_FONT_PX, type FigureWidth } from './figureSize'
import { summaryTable, type SummaryStyle, type SummaryTable } from './summaryTable'
import { label } from './labels'
import { METHOD_TEXT, type MethodKey } from './reportText'
import { countOf, listText } from './reportFormat'
import { CENSORING_BIAS_THRESHOLD } from './censoring'

export const PAPER_SCHEMA = 'bari-paper/1'
export const SMALL_GROUP = 5
export const MAX_PANELS = 8

export interface PaperFigure {
  id: string
  /** The researcher's own title; null uses the one built from the panels. */
  title: string | null
  width: FigureWidth
  /** Saved view ids, in panel order. */
  panels: string[]
}

export interface PaperTable {
  /** The saved view whose selection the table describes. */
  viewId: string
  /** One visit, or null to use the visits of the view. */
  visitId: string | null
  groupKey: string | null
  variableKeys: string[]
  style: SummaryStyle
}

export type PaperLook = 'publication' | 'colorblind'

export interface PaperDraft {
  schema: 1
  title: string
  /** One look for every figure, so the paper is consistent. */
  look: PaperLook
  figures: PaperFigure[]
  table: PaperTable | null
}

export const emptyPaper = (): PaperDraft => ({ schema: 1, title: '', look: 'publication', figures: [], table: null })

/** Chart types that can be a figure. A participant-level table cannot. */
export const canBeFigure = (spec: SavedViewSpec) => spec.chart.type !== 'table'

/** The print style: the chosen colours on white, one font and size, no title inside the image (the legend has it). */
export function printStyle(look: PaperLook): ChartStyle {
  const s = STYLE_PRESETS[look].style
  return { ...s, background: 'white', textColor: '#111111', font: 'sans', fontSize: PRINT_FONT_PX, pointSize: 7, showGrid: false, showTitle: false, showSubtitle: false }
}

export interface PaperView {
  id: string
  name: string
  datasetVersionNumber: number
  metadataVersion: number
  spec: SavedViewSpec
}

export interface PaperPanel {
  letter: string | null
  viewId: string
  viewName: string | null
  content: PanelContent | null
  /** True when labels, units, definitions or exclusions edited since the view was saved would change this panel. */
  stale: boolean
  /** Fingerprint of the analysis whose tests it reports, or null. Two charts of one analysis share it. */
  analysis: string | null
}

export interface PaperFigureText {
  id: string
  number: number
  title: string
  width: FigureWidth
  panels: PaperPanel[]
  /** The legend after the title, with panel letters. */
  legend: string
}

export interface PaperCheck {
  id: string
  /** fix: the paper would be wrong or incomplete. review: a decision only the researcher can make. */
  level: 'fix' | 'review'
  title: string
  detail: string
  /** What the page offers as a button. */
  action: { kind: 'measurements' | 'quality' } | { kind: 'refresh' | 'open'; viewId: string; figureId: string } | null
}

export interface PaperText {
  figures: PaperFigureText[]
  table: { summary: SummaryTable; number: number } | null
  measures: string[]
  methods: string[]
  results: string[]
  availability: string
  checks: PaperCheck[]
  /** Tests reported in this paper, out of every test recorded in the project. */
  tests: { reported: number; project: number; analyses: number }
  /** Quasi-identifiers shown in a figure or the table. */
  quasiIdentifiers: { key: string; label: string }[]
}

export interface PaperInput {
  draft: PaperDraft
  viewOf: (id: string) => PaperView | null
  snapshotOf: (datasetVersionId: string, asOf: number) => DatasetSnapshot
  currentMetadataVersion: number
  register: { analyses: number; tests: number }
  /** Name and version of the app, for the methods. */
  app: string
}

const names = (vars: VariableInfo[]) => listText(vars.map((v) => oneLine(label(v))))
const figureRef = (f: PaperFigureText, p: PaperPanel) => `Figure ${f.number}${p.letter ?? ''}`
const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`)

/** The selection the participant table describes: the view's own, limited to one visit when the draft says so. */
export function tableSelection(t: PaperTable, view: PaperView): SelectionSpec {
  const s = view.spec.selection
  // A figure can be changed to other visits after the table was made: a visit it no longer has does not apply.
  return t.visitId && (s.visitIds === 'all' || s.visitIds.includes(t.visitId)) ? { ...s, visitIds: [t.visitId] } : s
}

/** Every analysis in the paper once, with the figures that show it. Two charts of the same analysis share its tests. */
export function paperTests(figures: PaperFigureText[]): { refs: string[]; tests: TestEntry[] }[] {
  const out = new Map<string, { refs: string[]; tests: TestEntry[] }>()
  for (const f of figures)
    for (const p of f.panels) {
      if (!p.analysis || !p.content) continue
      const seen = out.get(p.analysis)
      if (seen) seen.refs.push(figureRef(f, p))
      else out.set(p.analysis, { refs: [figureRef(f, p)], tests: p.content.tests })
    }
  return [...out.values()]
}

/** The supplementary table of tests: every p-value the methods count, with full precision. */
export function testRows(figures: PaperFigureText[]): (string | number | null)[][] {
  return [
    ['Shown in', 'Test', 'Compared', 'Purpose', 'n', 'Statistic', 'Value', 'df', 'p', 'Holm-adjusted p'],
    ...paperTests(figures).flatMap((a) => a.tests.map((t) => [listText([...new Set(a.refs)]), t.test, oneLine(t.on), t.role, t.n, t.statistic, t.value, t.df, t.p, t.pHolm ?? null]))
  ]
}

function autoTitle(panels: PaperPanel[]): string {
  const titles = [...new Set(panels.map((p) => p.content?.title).filter((t): t is string => !!t))]
  return titles.length ? listText(titles) : 'Untitled figure'
}

/** How flagged values were handled, as a sentence for the methods. */
function qcSentence(exclude: QcCategory[]): string {
  const flags = exclude.filter((c) => c !== 'curator_exclusion').map((c) => QC_CATEGORY_LABELS[c])
  const curated = exclude.includes('curator_exclusion') ? ' Values excluded during curation were left out.' : ' Exclusions made during curation were not applied.'
  return (flags.length ? `Values with these quality-control flags were left out: ${listText(flags)}.` : 'Values with a quality-control flag were included.') + curated
}

function measureText(v: VariableInfo, quantity: boolean): string {
  const m = v.meta
  // A gap is written in brackets so it stands out in the draft instead of being left unsaid.
  const unit = m.unit.value ?? (quantity ? '[unit]' : null)
  const parts = [unit, m.specimen.value, m.assay.value ? `measured with ${m.assay.value}` : null].filter((p): p is string => !!p)
  return `${oneLine(label(v))}${parts.length ? ` (${parts.join('; ')})` : ''}${m.definition.value ? `: ${sentence(oneLine(m.definition.value).slice(0, 400))}` : '.'}`
}

export function buildPaper(input: PaperInput): PaperText {
  const { draft } = input
  const checks: PaperCheck[] = []
  const contentOf = (view: PaperView, asOf: number) => panelContent(input.snapshotOf(view.spec.selection.datasetVersionId, asOf), view.spec.selection, view.spec.chart)
  const stateOf = (view: PaperView, asOf: number, c: PanelContent) => shownState(input.snapshotOf(view.spec.selection.datasetVersionId, asOf), view.spec.selection, c)

  const figures: PaperFigureText[] = draft.figures.map((f, i) => {
    const panels: PaperPanel[] = f.panels.map((viewId, j) => {
      const view = input.viewOf(viewId)
      const letter = f.panels.length > 1 ? panelLetter(j) : null
      if (!view) return { letter, viewId, viewName: null, content: null, stale: false, analysis: null }
      const content = contentOf(view, view.metadataVersion)
      const now = input.currentMetadataVersion
      const stale = view.metadataVersion < now && stateOf(view, view.metadataVersion, content) !== stateOf(view, now, contentOf(view, now))
      const analysis = content.tests.length ? analysisFingerprint(input.snapshotOf(view.spec.selection.datasetVersionId, view.metadataVersion), view.spec.selection, view.spec.chart) : null
      return { letter, viewId, viewName: view.name, content, stale, analysis }
    })
    const drawn = panels.filter((p) => p.content && !p.content.problem)
    const legend = drawn.map((p) => (p.letter ? `(${p.letter}) ${p.content!.title}. ${p.content!.legend.join(' ')}` : p.content!.legend.join(' '))).join(' ')
    return { id: f.id, number: i + 1, title: f.title?.trim() || autoTitle(panels), width: f.width, panels, legend }
  })
  const shown = figures.flatMap((f) => f.panels.map((p) => ({ f, p, ref: figureRef(f, p), view: input.viewOf(p.viewId) })))
  const ok = shown.filter((s): s is typeof s & { view: PaperView; p: PaperPanel & { content: PanelContent } } => !!s.view && !!s.p.content)

  let table: PaperText['table'] = null
  let tableStale = false
  if (draft.table) {
    const t = draft.table
    const view = input.viewOf(t.viewId)
    if (view) {
      const at = (asOf: number) => summaryTable(input.snapshotOf(view.spec.selection.datasetVersionId, asOf), { selection: tableSelection(t, view), groupKey: t.groupKey, variableKeys: t.variableKeys, style: t.style })
      const summary = at(view.metadataVersion)
      const text = (x: SummaryTable) => JSON.stringify([x.title, x.columns, x.rows, x.notes, x.problem, x.variables.map(variableState)])
      tableStale = view.metadataVersion < input.currentMetadataVersion && text(summary) !== text(at(input.currentMetadataVersion))
      table = { number: 1, summary }
      if (!draft.figures.some((f) => f.panels.includes(t.viewId))) checks.push({ id: 'table-source', level: 'fix', title: 'Table 1 describes a chart that is not in the paper', detail: `Its participants come from “${view.name}”. Choose a figure for them to come from, or remove the table.`, action: null })
    } else checks.push({ id: 'table-view', level: 'fix', title: 'Table 1 has lost its participants', detail: 'The saved view they came from was deleted. Choose a figure for them to come from, or remove the table.', action: null })
  }

  // ---- what every panel uses
  const vars = new Map<string, VariableInfo>()
  for (const s of ok) for (const v of s.p.content.variables) if (!vars.has(v.key)) vars.set(v.key, v)
  for (const v of table?.summary.variables ?? []) if (!vars.has(v.key)) vars.set(v.key, v)
  const all = [...vars.values()]
  const quantities = new Set([...ok.flatMap((s) => s.p.content.quantities), ...(table?.summary.quantities ?? [])])
  // A filter is written out in the legend, so a possible identifier it tests is shown too.
  const tableView = draft.table && table ? input.viewOf(draft.table.viewId) : null
  const identifying = new Map(all.filter((v) => v.quasiIdentifier).map((v) => [v.key, label(v)]))
  for (const view of [...ok.map((s) => s.view), ...(tableView ? [tableView] : [])]) {
    const tested = new Set(filterVariables(view.spec.selection.filter))
    if (tested.size) for (const v of input.snapshotOf(view.spec.selection.datasetVersionId, view.metadataVersion).variables) if (v.quasiIdentifier && tested.has(v.key)) identifying.set(v.key, label(v))
  }
  const quasi = [...identifying].map(([key, l]) => ({ key, label: l }))
  const refsWhere = (test: (s: (typeof ok)[number]) => boolean) => ok.filter(test).map((s) => s.ref)

  // ---- checks, most serious first
  const fix = (id: string, title: string, detail: string, action: PaperCheck['action'] = null) => checks.push({ id, level: 'fix', title, detail, action })
  const review = (id: string, title: string, detail: string, action: PaperCheck['action'] = null) => checks.push({ id, level: 'review', title, detail, action })
  for (const s of shown) {
    if (!s.view) fix(`gone-${s.f.id}-${s.p.viewId}`, `${s.ref} is missing`, 'Its saved view was deleted. Remove it from the figure or add another view.')
    else if (s.p.content?.problem) fix(`problem-${s.f.id}-${s.p.viewId}`, `${s.ref} cannot be drawn`, s.p.content.problem, { kind: 'open', viewId: s.p.viewId, figureId: s.f.id })
  }
  for (const s of ok) if (s.p.stale) fix(`stale-${s.f.id}-${s.p.viewId}`, `${s.ref} uses older labels, units, definitions or exclusions`, 'Something it shows was edited after it was added. Update it to use the current information; the earlier view is kept.', { kind: 'refresh', viewId: s.p.viewId, figureId: s.f.id })
  if (tableStale) fix('stale-table', 'Table 1 uses older labels, units, definitions or exclusions', 'Something it shows was edited after its figure was added. Update it to use the current information; the earlier view is kept.', { kind: 'refresh', viewId: draft.table!.viewId, figureId: '' })
  if (table?.summary.problem) fix('table-problem', 'Table 1 cannot be made', table.summary.problem)
  for (const s of ok) if (s.p.content.blocked) fix(`blocked-${s.f.id}-${s.p.viewId}`, `${s.ref} pools repeated visits`, `${s.p.content.repeats.rows} observations come from ${s.p.content.repeats.participants} participants, so no test is reported. Limit the chart to one visit and add it again.`, { kind: 'open', viewId: s.p.viewId, figureId: s.f.id })
  const sources = [...ok.map((s) => ({ ref: s.ref, view: s.view })), ...(tableView ? [{ ref: 'Table 1', view: tableView }] : [])]
  const versions = new Map<string, { number: number; refs: string[] }>()
  for (const s of sources) {
    const id = s.view.spec.selection.datasetVersionId
    versions.set(id, { number: s.view.datasetVersionNumber, refs: [...(versions.get(id)?.refs ?? []), s.ref] })
  }
  if (versions.size > 1) fix('versions', 'More than one dataset version is used', `${[...versions.values()].map((v) => `Version ${v.number}: ${listText(v.refs)}`).join('. ')}. Remake them from one version.`)
  const needsUnit = all.filter((v) => quantities.has(v.key))
  const noUnit = needsUnit.filter((v) => !v.meta.unit.value)
  if (noUnit.length) fix('units', `${countOf(noUnit.length, 'measure has', 'measures have')} no unit`, `${names(noUnit)}. Axis titles read “unit unknown” until it is entered.`, { kind: 'measurements' })
  const rawNames = all.filter((v) => /_|\.\w/.test(label(v)))
  if (rawNames.length) fix('labels', `${countOf(rawNames.length, 'label reads', 'labels read')} like a column name`, `${names(rawNames)}. Enter a display label, such as “Sex”, and it is used in every figure, legend and table.`, { kind: 'measurements' })
  const tentative = needsUnit.filter((v) => v.meta.unit.value && v.meta.unit.status !== 'confirmed')
  if (tentative.length) review('tentative', `${countOf(tentative.length, 'unit is', 'units are')} not confirmed`, `${names(tentative)}. Confirm each against the assay or questionnaire.`, { kind: 'measurements' })
  const noDefinition = all.filter((v) => !v.meta.definition.value)
  if (noDefinition.length) review('definitions', `${countOf(noDefinition.length, 'measure has', 'measures have')} no definition`, `${names(noDefinition)}. The methods need to say what was measured and how.`, { kind: 'measurements' })
  const rowsOf = [...new Set(ok.map((s) => JSON.stringify([s.view.spec.selection.visitIds, s.view.spec.selection.filter.children.length ? s.view.spec.selection.filter : null, [...s.view.spec.selection.qc.exclude].sort()])))]
  if (rowsOf.length > 1) review('selections', 'Figures use different selections', `Participants per figure: ${ok.map((s) => `${s.ref} ${s.p.content.participants}`).join(', ')}. Check that every difference is intended; each legend states its own.`)
  const pooled = refsWhere((s) => s.p.content.repeats.repeated && !s.p.content.blocked)
  if (pooled.length) review('pooled', `${listText(pooled)} ${pooled.length === 1 ? 'pools' : 'pool'} repeated visits`, 'Some participants appear more than once. Differences between people and change within them are mixed.')
  const censored = [...new Set(ok.flatMap((s) => s.p.content.censored))]
  if (censored.length) review('censored', 'Many values are below or above a limit', `${listText(censored)}: more than ${Math.round(CENSORING_BIAS_THRESHOLD * 100)}% of values are censored and left out, so means and medians of the rest are biased. Ask a statistician which method to use.`)
  const flagged = ok.reduce((n, s) => n + s.p.content.flagged + s.p.content.unresolved, 0)
  if (flagged) review('flags', `${countOf(flagged, 'flagged or unresolved value is', 'flagged or unresolved values are')} included`, `In ${listText(refsWhere((s) => s.p.content.flagged + s.p.content.unresolved > 0))}. They are marked and stated in the legend. Decide whether they belong in the analysis.`, { kind: 'quality' })
  const hidden = refsWhere((s) => s.p.content.hiddenByAxes > 0)
  if (hidden.length) review('hidden', `${listText(hidden)} ${hidden.length === 1 ? 'leaves' : 'leave'} values outside the axes`, 'The legend gives the number. Widen the axis limits if readers should see them.')
  const small = ok.flatMap((s) => s.p.content.groupSizes.filter((g) => g.n < SMALL_GROUP).map((g) => `${g.label} in ${s.ref} (n = ${g.n})`))
  if (table?.summary.smallestCount && table.summary.smallestCount < SMALL_GROUP) small.push(`a cell in Table 1 (n = ${table.summary.smallestCount})`)
  if (small.length) review('small', 'Small groups could identify someone', `${listText(small)}. Merge or suppress groups under ${SMALL_GROUP} if your data agreement asks for it.`)
  if (quasi.length) review('quasi', `${countOf(quasi.length, 'possible identifier is', 'possible identifiers are')} shown`, `${listText(quasi.map((q) => q.label))}. Check that your ethics approval allows them in print.`)
  const reported = paperTests(figures).reduce((n, a) => n + a.tests.length, 0)
  const project = Math.max(input.register.tests, reported)
  if (project) review('tests', `${reported} of ${project} recorded p-values are in this paper`, `This project has ${countOf(input.register.analyses, 'recorded analysis', 'recorded analyses')}. Say which were planned in advance, and do not choose what to report by its p-value. Every test behind this paper is listed in “All tests.csv” in the exported folder.`)
  if (ok.length) review('statistician', 'Ask a statistician to review the analysis', 'This app explores data. It has no covariate adjustment, repeated-measures models or correction across analyses.')

  // ---- text
  const methods = new Set<MethodKey>(ok.flatMap((s) => s.p.content.methods))
  if (table && !table.summary.problem) methods.add('table').add('describe')
  const order: MethodKey[] = ['describe', 'table', 'normality', 'two', 'many', 'correlation', 'regression', 'logAxis', 'correlationMatrix', 'heatmap', 'pca']
  const used = ok[0] ?? null
  const methodsText: string[] = []
  if (used) {
    const snap = input.snapshotOf(used.view.spec.selection.datasetVersionId, used.view.metadataVersion)
    const policies = new Map<string, string[]>()
    for (const s of ok) {
      const q = qcSentence(s.view.spec.selection.qc.exclude)
      policies.set(q, [...(policies.get(q) ?? []), s.ref])
    }
    methodsText.push(
      order.filter((m) => methods.has(m)).map((m) => METHOD_TEXT[m]).join(' '),
      [
        reported ? 'All tests were two-sided, with 95% confidence intervals, and each participant contributed one observation to every test.' : null,
        'Missing values were not imputed. Values reported only as below or above a limit were left out, not replaced by the limit.',
        [...policies].map(([q, refs]) => (policies.size > 1 ? `${listText(refs)}: ${q}` : q)).join(' '),
        reported ? `Analyses were exploratory, and p-values were not adjusted for their number. ${countOf(project, 'p-value was', 'p-values were')} computed in the project; the ${reported} from the analyses reported here, including checks of assumptions, are listed in the supplementary table of tests.` : 'Analyses were exploratory and descriptive.'
      ].filter(Boolean).join(' '),
      `Figures and summaries were made with ${input.app} from dataset version ${snap.versionNumber} (source file SHA-256 ${snap.sourceSha256.slice(0, 16)}…).`
    )
  }
  return {
    figures, table, measures: all.map((v) => measureText(v, quantities.has(v.key))), methods: methodsText,
    results: ok.flatMap((s) => s.p.content.results.map((r) => `${r} (${s.ref}).`.replace(/\.? \((Figure [^)]+)\)\.$/, ' ($1).'))),
    availability: 'The participant-level data contain personal information. [State where de-identified data and code are available, or how to request them.]',
    checks: [...checks.filter((c) => c.level === 'fix'), ...checks.filter((c) => c.level === 'review')],
    tests: { reported, project, analyses: input.register.analyses },
    quasiIdentifiers: quasi
  }
}

/** Fills fields added later and drops anything unusable, so an old draft always opens. */
export function normalizePaper(raw: unknown): PaperDraft {
  const d = (raw ?? {}) as Partial<PaperDraft>
  return {
    schema: 1,
    title: typeof d.title === 'string' ? d.title : '',
    look: d.look === 'colorblind' ? 'colorblind' : 'publication',
    figures: (Array.isArray(d.figures) ? d.figures : []).filter((f) => f && Array.isArray(f.panels) && f.panels.length).map((f) => ({ id: f.id, title: f.title ?? null, width: f.width in FIGURE_WIDTHS ? f.width : 'single', panels: f.panels.slice(0, MAX_PANELS) })),
    table: d.table ?? null
  }
}

/** Variables a new participant table starts with: the ones marked as covariates, or none. */
export function suggestedTableVariables(snapshot: DatasetSnapshot): string[] {
  return snapshot.variables.filter((v) => v.role === 'measure' && v.covariate && v.kind !== 'empty').map((v) => v.key)
}
