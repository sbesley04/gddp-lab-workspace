// Tool implementations for the MCP server. Every tool goes through the app's single selection engine
// (computeSelection) and its R-validated statistics, so results match what the app shows for the same selection.
// Results are aggregate only: no participant identifiers, row numbers or individual values ever leave this module.

import type { CellValue, DatasetSnapshot, FilterCondition, QcCategory, SelectionSpec, VariableInfo } from '@core/types'
import { DEFAULT_QC_POLICY, META_FIELDS, QC_CATEGORIES, QC_CATEGORY_LABELS } from '@core/types'
import { computeSelection, countsFor, describeFilter, getObservation, isUsable, pairedObservations, qcImpact, type SelectionResult } from '@core/selection'
import { categoryLabel, isSpecialGroup, MISSING_GROUP, numericColumn, orderedCategories } from '@core/chartData'
import {
  describe,
  hedgesG,
  holm,
  kendall,
  kruskalWallis,
  linearFit,
  mannWhitney,
  oneWayAnova,
  pearson,
  spearman,
  welchAnova,
  welchT,
  type Correlation,
  type Descriptive,
  type Interval
} from '@core/analysis'
import { correlationFromSelection, numericGrid } from '@core/matrix'
import { repeatInfo } from '@core/independence'
import { gapSuggestion, pcaPlot } from '@core/pca'
import { buildTransform, TRANSFORM_FN, transformParams, type TransformId } from '@core/transforms'
import { getStudyContext } from '../main/curation'
import { segmentsOf } from '../main/snapshot'
import { getView, listViews } from '../main/views'
import { ToolError, type Workspace } from './workspace'
import { isExact, primary, protectList, protectNested, protectPartition, protectRecord, show, SUPPRESSED, type Cell } from './disclosure'

// ------------------------------------------------------------------ inputs

export interface ConditionInput {
  variable: string
  min?: number
  max?: number
  oneOf?: string[]
  is?: 'missing' | 'present'
  keepMissing?: boolean
}

export interface SelectionInput {
  datasetVersion?: number
  savedView?: string
  visits?: string[]
  where?: ConditionInput[]
  match?: 'all' | 'any'
  qcExclude?: QcCategory[]
}

export type GroupFrom = 'same_row' | 'participant'

// ------------------------------------------------------------------ formatting

/** Rounds to 4 significant figures (p-values to 3) to keep results compact without losing meaning. */
export function sig(x: number | null | undefined, digits = 4): number | null {
  if (x === null || x === undefined || !Number.isFinite(x)) return null
  if (x === 0) return 0
  return Number(x.toPrecision(digits))
}
const pval = (p: number | null | undefined) => (p === null || p === undefined ? null : p < 1e-4 ? '<0.0001' : sig(p, 3))
const ci = (c: Interval | null | undefined) => (c ? [sig(c.lower), sig(c.upper)] : null)

const label = (v: VariableInfo) => v.meta.displayLabel.value ?? v.header

// ------------------------------------------------------------------ resolution

function norm(s: string) {
  return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim()
}

function namesOf(v: VariableInfo): string[] {
  return [v.key, v.header, v.meta.displayLabel.value ?? '', ...v.aliases.map((a) => a.text)].filter(Boolean)
}

function scoreVariable(v: VariableInfo, q: string, tokens: string[]): number {
  const nq = norm(q)
  const names = namesOf(v).map(norm)
  if (names.includes(nq)) return 100
  let s = 0
  if (names.some((n) => n.startsWith(nq))) s += 40
  else if (names.some((n) => n.includes(nq))) s += 30
  const hay = norm([...namesOf(v), v.meta.area.value, v.meta.definition.value, v.meta.unit.value, v.meta.specimen.value, v.meta.assay.value, v.meta.scoreType.value].filter(Boolean).join(' '))
  for (const t of tokens) if (hay.includes(t)) s += 10
  return s
}

/** Finds a variable by key, header, display label or alias (case-insensitive); otherwise suggests close matches. */
export function resolveVariable(snap: DatasetSnapshot, ref: string): VariableInfo {
  const exact = snap.variables.find((v) => v.key === ref)
  if (exact) return exact
  const nq = norm(ref)
  const matches = snap.variables.filter((v) => v.role !== 'blank' && namesOf(v).some((n) => norm(n) === nq))
  if (matches.length === 1) return matches[0]
  if (matches.length > 1)
    throw new ToolError(`"${ref}" matches several variables: ${matches.map((v) => `${v.key} (${v.header}, column ${v.letter})`).join('; ')}. Use the key.`)
  const tokens = nq.split(' ').filter(Boolean)
  const close = snap.variables
    .filter((v) => v.role !== 'blank')
    .map((v) => ({ v, s: scoreVariable(v, ref, tokens) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 5)
  throw new ToolError(
    `No variable named "${ref}".${close.length ? ` Closest: ${close.map((x) => `${x.v.key} (${x.v.header})`).join('; ')}.` : ''} Use search_variables to find the key.`
  )
}

function requireRole(v: VariableInfo, what: string) {
  if (v.role === 'participant_id' || v.role === 'event')
    throw new ToolError(`${v.header} is the ${v.role === 'event' ? 'visit' : 'participant identifier'} column and cannot be used as ${what}. Use the "visits" field to restrict visits.`)
  if (v.role === 'blank') throw new ToolError(`${v.header} is an empty column.`)
}

function resolveVisits(snap: DatasetSnapshot, names: string[] | undefined): string[] | 'all' {
  if (!names || names.length === 0) return 'all'
  return names.map((n) => {
    const v = snap.visits.find((x) => x.name === n) ?? snap.visits.find((x) => norm(x.name) === norm(n))
    if (!v) throw new ToolError(`No visit named "${n}". Visits in this dataset, in order: ${snap.visits.map((x) => x.name).join(', ')}.`)
    return v.id
  })
}

function toCondition(snap: DatasetSnapshot, c: ConditionInput, i: number): FilterCondition {
  const v = resolveVariable(snap, c.variable)
  requireRole(v, 'a filter')
  const onMissing = c.keepMissing ? 'include' : 'exclude'
  const id = `c${i}`
  const kinds = [c.is !== undefined, c.oneOf !== undefined, c.min !== undefined || c.max !== undefined].filter(Boolean).length
  if (kinds !== 1) throw new ToolError(`Filter on ${v.header}: give exactly one of "min"/"max", "oneOf" or "is".`)
  if (c.is) return { type: 'cond', id, variableKey: v.key, test: { kind: c.is }, onMissing }
  if (c.oneOf) return { type: 'cond', id, variableKey: v.key, test: { kind: 'in', values: c.oneOf.map((s) => s.trim()) }, onMissing }
  return { type: 'cond', id, variableKey: v.key, test: { kind: 'range', min: c.min ?? null, max: c.max ?? null }, onMissing }
}

export interface Resolved {
  ws: Workspace
  snap: DatasetSnapshot
  spec: SelectionSpec
  sel: SelectionResult
  versionNumber: number
  warnings: string[]
}

export function resolveSelection(ws: Workspace, input: SelectionInput, forceVisits?: string[]): Resolved {
  const warnings: string[] = []
  if (input.savedView) {
    if (input.visits?.length || input.where?.length || input.qcExclude || input.datasetVersion !== undefined)
      throw new ToolError('Use either "savedView" or the selection fields (datasetVersion, visits, where, qcExclude), not both.')
    const views = listViews(ws.project)
    const view = getView(ws.project, input.savedView) ?? views.find((v) => norm(v.name) === norm(input.savedView!))
    if (!view) throw new ToolError(`No saved view "${input.savedView}". Use list_saved_views to see them.`)
    if (view.metadataChangedSince > 0)
      warnings.push(`The saved view "${view.name}" is pinned to metadata version ${view.metadataVersion}; ${view.metadataChangedSince} curation change(s) have been made since. Results use the pinned version, as the app does.`)
    const snap = ws.snapshot(view.datasetVersionId, view.metadataVersion)
    let spec = view.spec.selection
    if (forceVisits) spec = { ...spec, visitIds: resolveVisits(snap, forceVisits) }
    return { ws, snap, spec, sel: computeSelection(snap, spec), versionNumber: view.datasetVersionNumber, warnings }
  }
  const ver = ws.version(input.datasetVersion)
  const snap = ws.snapshot(ver.id)
  const spec: SelectionSpec = {
    datasetVersionId: ver.id,
    visitIds: resolveVisits(snap, forceVisits ?? input.visits),
    participantIds: null,
    qc: { exclude: input.qcExclude ?? DEFAULT_QC_POLICY.exclude },
    filter: { type: 'group', id: 'root', op: input.match === 'any' ? 'or' : 'and', children: (input.where ?? []).map((c, i) => toCondition(snap, c, i)) }
  }
  return { ws, snap, spec, sel: computeSelection(snap, spec), versionNumber: ver.versionNumber, warnings }
}

// ------------------------------------------------------------------ privacy helpers
//
// Disclosure rules (see src/mcp/disclosure.ts and docs/MCP.md):
// - Every count from 0 to k − 1 is "<k", zero included, and nothing about a result's shape (which groups, visits,
//   categories or warnings appear, or the wording of an error) depends on whether a count is 0 or 1..k−1.
// - Wherever a result reports parts that add up to a total, protectPartition hides more parts if needed so that no
//   hidden part can be worked out by subtraction from the numbers in the same result.

const K = (ws: Workspace) => ws.policy.minCellSize

/**
 * Any count of participants, rows, observations or pairs that is not part of a reported total: "<k" below the
 * minimum cell size, zero included. Every count that leaves this module goes through here or through partition().
 */
function count(ws: Workspace, n: number): Cell {
  return primary(n, K(ws))
}
/** Counts that add up to a total: primary and complementary suppression. */
function partition<Key extends string>(ws: Workspace, c: Record<Key, number>, opts: { totalHidden?: boolean; fixed?: NoInfer<Key>[] } = {}): Record<Key, Cell> {
  return protectRecord(c, K(ws), opts)
}
const FREE_TEXT_WITHHELD = 'withheld (the server was started with --withhold-free-text)'
/** Text a person typed, or the withheld marker when the server was started with --withhold-free-text. */
const freeText = (ws: Workspace, text: string | null): string | null => (text === null || text === '' ? text : ws.policy.withholdFreeText ? FREE_TEXT_WITHHELD : text)
const EXTREMES_WITHHELD = 'withheld (minimum and maximum are individual values; the server must be started with --show-extremes to return them)'
/** Sort key for counts: counts below k sort as 0, so the order of a list says nothing about them. */
const sortKey = (ws: Workspace, n: number) => (n < K(ws) ? 0 : n)

function participantsOfRows(snap: DatasetSnapshot, rows: Iterable<number>): number {
  const s = new Set<string>()
  for (const r of rows) s.add(snap.rows[r].participantId)
  return s.size
}

function assertSelectionSize(ws: Workspace, r: Resolved) {
  // One message for empty and small selections: an empty selection must not be told apart from one of 1..k−1 people.
  if (r.sel.participantIds.length < K(ws))
    throw new ToolError(`The selection has fewer than ${K(ws)} participants (possibly none), so results are suppressed to protect privacy. Broaden the filters or visits, or use cohort_counts.`)
}

function selectedVisits(r: Resolved) {
  return r.spec.visitIds === 'all' ? r.snap.visits : r.snap.visits.filter((v) => (r.spec.visitIds as string[]).includes(v.id))
}

/**
 * Participants and rows of a set of rows, as shown. A participant has at most one row per visit (the importer refuses
 * duplicates), so with one visit rows equal participants. With several visits, participants and rows together say
 * how many participants were seen at how many visits (with two visits: rows − participants attended both). Rows are
 * therefore shown only when every "seen at j visits" count, j = 1..V, is at least k; otherwise "suppressed".
 */
function rowsCell(ws: Workspace, snap: DatasetSnapshot, rows: number[], visitCount: number): Cell {
  if (visitCount <= 1 || K(ws) <= 1) return count(ws, rows.length)
  const per = new Map<string, number>()
  for (const r of rows) per.set(snap.rows[r].participantId, (per.get(snap.rows[r].participantId) ?? 0) + 1)
  const dist = new Array<number>(visitCount + 1).fill(0)
  for (const n of per.values()) dist[Math.min(n, visitCount)]++
  if (rows.length < K(ws)) return count(ws, rows.length)
  return dist.slice(1).every((n) => n >= K(ws)) ? rows.length : SUPPRESSED
}

interface SelectionCounts {
  participants: Cell
  rows: Cell
  visits: number
}

function selectionCounts(ws: Workspace, r: Resolved): SelectionCounts {
  const visits = selectedVisits(r).length
  return { participants: count(ws, r.sel.participantIds.length), rows: rowsCell(ws, r.snap, r.sel.rows, visits), visits }
}

// ------------------------------------------------------------------ shared result parts

/** The selection block. `hideRows` hides the row count when a result's own partitions need it hidden. */
function selectionInfo(ws: Workspace, r: Resolved, hideRows = false) {
  const { snap, spec, sel } = r
  const visitNames = spec.visitIds === 'all' ? 'all' : spec.visitIds.map((id) => snap.visits.find((v) => v.id === id)?.name ?? id)
  const sc = selectionCounts(ws, r)
  return {
    datasetVersion: r.versionNumber,
    metadataVersion: snap.metadataVersion,
    visits: visitNames,
    filter: describeFilter(sel.ctx, spec.filter),
    qcExcluded: spec.qc.exclude.map((c) => QC_CATEGORY_LABELS[c]),
    participants: sc.participants,
    rows: hideRows && isExact(sc.rows) ? SUPPRESSED : sc.rows
  }
}

/**
 * The app's independence guard (src/core/independence.ts): warns when a participant can contribute several rows.
 * With one visit that cannot happen. With several, the warning is always given, and the number of participants with
 * repeated rows is quoted only when it is at least k, so the warning says nothing about 0 versus 1..k−1.
 */
function repeatedWarning(ws: Workspace, r: Resolved, rows: number[], warnings: string[]) {
  if (selectedVisits(r).length <= 1) return
  const info = repeatInfo(r.snap, rows)
  const advice = 'Restrict "visits" to one visit, or use change_between_visits for within-participant change. The app refuses to run these tests on such a selection.'
  if (info.repeatedParticipants >= K(ws))
    warnings.push(`${info.repeatedParticipants} participants contribute more than one visit. Tests and confidence intervals assume independent observations. ${advice}`)
  else
    warnings.push(
      `This selection pools several visits. Fewer than ${K(ws)} participants (possibly none) contribute more than one visit; if any do, tests and confidence intervals that assume independent observations are not valid. ${advice}`
    )
}

/** States a parameter the transform estimated from the selection (Box-Cox λ), so the analysis can be reproduced. */
function noteTransform(id: TransformId | undefined, basis: number[], warnings: string[], what: string) {
  const prm = id ? transformParams(id, basis) : null
  if (!prm) return
  // The number of positive values is not quoted: it is the sum of the per-group analysed counts.
  warnings.push(
    prm.lambda === null
      ? `Box-Cox λ cannot be estimated for ${what} (fewer than 3 positive values, or no spread), so it has no transformed values.`
      : `Box-Cox λ = ${sig(prm.lambda)} for ${what}, estimated by maximum likelihood (y ~ 1) from the positive values in this selection.${prm.atLimit ? ' λ reached the search limit (±10), so Box-Cox fits these values poorly.' : ''}`
  )
}

function transformValues(id: TransformId | undefined, basis: number[], values: number[]): { values: number[]; dropped: number } {
  if (!id || id === 'none') return { values, dropped: 0 }
  const f = buildTransform(id, basis)
  const out: number[] = []
  let dropped = 0
  for (const x of values) {
    const t = f(x)
    if (t === null) dropped++
    else out.push(t)
  }
  return { values: out, dropped }
}

const transformName = (id: TransformId | undefined) => (id && id !== 'none' ? TRANSFORM_FN[id as Exclude<TransformId, 'none'>] : '')

function descriptive(ws: Workspace, d: Descriptive, quasiIdentifier: boolean) {
  const extreme = (x: number | null) => (quasiIdentifier ? 'withheld (quasi-identifier)' : ws.policy.showExtremes ? sig(x) : EXTREMES_WITHHELD)
  return {
    n: d.n,
    mean: sig(d.mean),
    sd: sig(d.sd),
    meanCi95: ci(d.meanCi),
    median: sig(d.median),
    medianCi95: ci(d.medianCi),
    q1: sig(d.q1),
    q3: sig(d.q3),
    // Extremes are individual values: withheld unless the server was started with --show-extremes, and always
    // withheld for quasi-identifiers (age, BMI...). The median and quartiles can also coincide with one person's value.
    min: extreme(d.min),
    max: extreme(d.max),
    geometricMean: sig(d.geoMean),
    skewness: sig(d.skewness, 3),
    shapiroWilkP: pval(d.shapiro?.p)
  }
}

interface GroupData {
  label: string
  rows: number[]
}

const INCONSISTENT_GROUP = '(inconsistent across visits)'
/** The group that holds every label with fewer than k participants in the dataset version. */
const OTHER_GROUPS = '(other groups, counted only)'

/**
 * How each row is labelled for grouping, and every label the grouping variable has anywhere in the dataset version.
 * Groups are listed from that whole-dataset list, not from the selection, so a group with no rows in the selection is
 * listed (as "<k") exactly like a group with a few: the list of groups says nothing about the selection.
 */
function groupLabeller(r: Resolved, groupVar: VariableInfo, groupFrom: GroupFrom): { labelOf: (row: number) => string; universe: string[]; otherParticipants: number } {
  const { sel, snap } = r
  let base: (row: number) => string
  if (groupFrom === 'participant') {
    const byPid = new Map<string, Set<string>>()
    for (const row of snap.rows) {
      const o = getObservation(sel.ctx, row.index, groupVar.index)
      if (!isUsable(o)) continue
      const l = o.value.k === 'missing' ? '' : o.value.raw.trim()
      const set = byPid.get(row.participantId) ?? new Set<string>()
      set.add(l)
      byPid.set(row.participantId, set)
    }
    base = (row: number) => {
      const s = byPid.get(snap.rows[row].participantId)
      if (!s || s.size === 0) return MISSING_GROUP
      if (s.size > 1) return INCONSISTENT_GROUP
      return [...s][0]
    }
  } else base = (row: number) => categoryLabel(sel, row, groupVar.index)
  // A label held by fewer than k distinct participants in the whole dataset version is not named: its text alone
  // says something about those few people. Such labels are merged into one counted group.
  const people = new Map<string, Set<string>>()
  for (const row of snap.rows) {
    const l = base(row.index)
    const set = people.get(l) ?? new Set<string>()
    set.add(row.participantId)
    people.set(l, set)
  }
  const rare = new Set([...people.entries()].filter(([l, s]) => !isSpecialGroup(l) && l !== INCONSISTENT_GROUP && s.size < K(r.ws)).map(([l]) => l))
  const otherPeople = new Set<string>()
  for (const l of rare) for (const pid of people.get(l)!) otherPeople.add(pid)
  const labelOf = (row: number) => {
    const l = base(row)
    return rare.has(l) ? OTHER_GROUPS : l
  }
  // Named labels first, then the merged group, then the missing and QC-excluded groups.
  const ordered = orderedCategories(snap.rows.map((row) => labelOf(row.index)))
  const named = ordered.filter((l) => l !== OTHER_GROUPS && !isSpecialGroup(l))
  const universe = [...named, ...(ordered.includes(OTHER_GROUPS) ? [OTHER_GROUPS] : []), ...ordered.filter((l) => isSpecialGroup(l))]
  return { labelOf, universe, otherParticipants: otherPeople.size }
}

/** Splits rows into groups by a categorical variable. "participant" uses a participant's value at any visit. */
function groupRows(r: Resolved, groupVar: VariableInfo | null, groupFrom: GroupFrom, rows: number[], warnings: string[]): GroupData[] {
  if (!groupVar) return [{ label: 'All selected', rows }]
  const { sel, snap } = r
  const { labelOf, universe } = groupLabeller(r, groupVar, groupFrom)
  const m = new Map<string, number[]>(universe.map((l) => [l, []]))
  for (const row of rows) m.get(labelOf(row))!.push(row)
  if (groupFrom === 'participant') {
    // Shown whenever the dataset has such participants, whatever the selection holds.
    if (universe.includes(INCONSISTENT_GROUP)) warnings.push(`Some participants have a ${groupVar.header} that differs between visits; they are grouped as "${INCONSISTENT_GROUP}".`)
  } else {
    // Rows with no group value whose participant has one at another visit: typically a covariate recorded at baseline
    // only. Mentioned only when there are at least k such rows, so the warning says nothing about 0 versus a few.
    const known = new Set<string>()
    for (const row of snap.rows) if (isUsable(getObservation(sel.ctx, row.index, groupVar.index))) known.add(row.participantId)
    const recoverable = (m.get(MISSING_GROUP) ?? []).filter((row) => known.has(snap.rows[row].participantId)).length
    if (recoverable >= K(r.ws))
      warnings.push(`${recoverable} selected rows have no ${groupVar.header}, but their participants have it at another visit. Set groupFrom to "participant" to use each participant's value from any visit.`)
  }
  return universe.map((label) => ({ label, rows: m.get(label)! }))
}

function checkGroupVar(r: Resolved, ref: string | undefined): VariableInfo | null {
  if (!ref) return null
  const g = resolveVariable(r.snap, ref)
  requireRole(g, 'a grouping variable')
  // Counted over the whole dataset version, not the selection, so the answer does not depend on the filters.
  const distinct = new Set<string>()
  for (const row of r.snap.rows) distinct.add(categoryLabel(r.sel, row.index, g.index))
  if (g.kind === 'numeric' && distinct.size > 12)
    throw new ToolError(`${g.header} is numeric with ${distinct.size} distinct values, so it cannot be a grouping variable. Use correlate, or split it with a "where" range filter.`)
  if (distinct.size > 20) throw new ToolError(`${g.header} has ${distinct.size} distinct values; group by a variable with at most 20 categories.`)
  return g
}

function usableNumbers(sel: SelectionResult, variable: number, rows: number[]) {
  const values: number[] = []
  const c = { missing: 0, censored: 0, text: 0, qcExcluded: 0 }
  for (const row of rows) {
    const o = getObservation(sel.ctx, row, variable)
    if (o.value.k === 'missing') c.missing++
    else if (o.qcExcludedBy.length) c.qcExcluded++
    else if (o.value.k === 'censored') c.censored++
    else if (o.value.k === 'text') c.text++
    else values.push(o.value.v)
  }
  return { values, notAnalysed: c }
}

function measure(r: Resolved, ref: string): VariableInfo {
  const v = resolveVariable(r.snap, ref)
  requireRole(v, 'a measure')
  if (v.kind === 'categorical' || v.kind === 'empty') throw new ToolError(`${v.header} is ${v.kind}, not numeric. Use it as groupBy or in a "oneOf" filter.`)
  return v
}

/** Given only when at least k values are censored; the counts themselves are in the result. */
function censoredNote(ws: Workspace, n: number, warnings: string[], what: string, where: string) {
  if (n >= K(ws))
    warnings.push(`Censored values of ${what} (e.g. "<0.5", below a detection limit; counted in ${where}) are not numbers and were left out, never replaced by their bound. Results may be biased upward when many values are censored.`)
}

// ------------------------------------------------------------------ tools

/** Participants at each visit, as shown: they add up to the rows, so they are protected as a partition. */
function visitParticipants(ws: Workspace, snap: DatasetSnapshot, visits: { id: string }[], rows: number[], rowsShown: Cell): Cell[] {
  const people = visits.map((vis) => participantsOfRows(snap, rows.filter((row) => snap.rows[row].visitId === vis.id)))
  return protectList(people, K(ws), { totalHidden: visits.length > 1 && !isExact(rowsShown) })
}

export function studyOverview(ws: Workspace) {
  const versions = ws.versions()
  if (versions.length === 0) return { project: freeText(ws, ws.project.info.name), datasetVersions: [], note: 'No dataset has been imported yet.' }
  const latest = ws.version()
  const snap = ws.snapshot(latest.id)
  const sel = computeSelection(snap, { datasetVersionId: latest.id, visitIds: 'all', participantIds: null, qc: { exclude: [] }, filter: { type: 'group', id: 'root', op: 'and', children: [] } })
  const measures = snap.variables.filter((v) => v.role === 'measure')
  const areas = new Map<string, { count: number; status: string }>()
  for (const v of measures) {
    const a = v.meta.area.value ?? '(no group)'
    const e = areas.get(a) ?? { count: 0, status: v.meta.area.status }
    e.count++
    areas.set(a, e)
  }
  // Every category is listed, so a category with no flags looks like one with a few.
  const flagCounts = Object.fromEntries(QC_CATEGORIES.map((c) => [QC_CATEGORY_LABELS[c], 0])) as Record<string, number>
  for (const f of snap.flags) if (f.category) flagCounts[QC_CATEGORY_LABELS[f.category]]++
  const unresolvedMeta = measures.filter((v) => v.meta.unit.status === 'unknown' || v.meta.definition.status === 'unknown').length
  const needsReview = snap.flags.filter((f) => f.status === 'needs_review').length
  const study = getStudyContext(ws.project, latest.id, snap.metadataVersion)
  const versionRows = (id: string) => {
    const s = ws.snapshot(id)
    return rowsCell(ws, s, s.rows.map((r) => r.index), s.visits.length)
  }
  const latestRows = versionRows(latest.id)
  const visitPeople = visitParticipants(ws, snap, snap.visits, sel.rows, latestRows)
  return {
    project: freeText(ws, ws.project.info.name),
    // The source file is identified by SHA-256 only, as in the analysis log: file names often carry dates or study details.
    datasetVersions: versions.map((v) => ({ version: v.versionNumber, sourceSha256: v.sha256, sheet: v.sheetName, importedAt: v.createdAt.slice(0, 10), rows: versionRows(v.id), participants: count(ws, v.participants), columns: v.columns })),
    latest: {
      version: latest.versionNumber,
      metadataVersion: snap.metadataVersion,
      participants: count(ws, sel.participantIds.length),
      visits: snap.visits.map((vis, i) => ({ name: vis.name, order: vis.order, participants: visitPeople[i] })),
      measures: measures.length,
      measuresByKind: Object.fromEntries(['numeric', 'categorical', 'mixed', 'empty'].map((k) => [k, measures.filter((v) => v.kind === k).length])),
      variableGroups: [...areas.entries()].map(([name, e]) => ({ name, variables: e.count, nameStatus: e.status })),
      covariates: measures.filter((v) => v.covariate).map((v) => v.key),
      quasiIdentifiers: measures.filter((v) => v.quasiIdentifier).map((v) => v.key),
      qcFlaggedObservations: partition(ws, flagCounts),
      measuresWithUnknownUnitOrDefinition: unresolvedMeta,
      formattingNeedingCuratorReview: count(ws, needsReview),
      comments: snap.annotations.length,
      savedViews: listViews(ws.project).length
    },
    studyContext: freeText(ws, study.text || null),
    privacy: { mode: ws.policy.mode, minCellSize: ws.policy.minCellSize }
  }
}

export function searchVariables(ws: Workspace, input: { query?: string; group?: string; kind?: string; datasetVersion?: number; limit?: number; offset?: number }) {
  const ver = ws.version(input.datasetVersion)
  const snap = ws.snapshot(ver.id)
  let vars = snap.variables.filter((v) => v.role !== 'blank')
  if (input.group) vars = vars.filter((v) => norm(v.meta.area.value ?? '').includes(norm(input.group!)))
  if (input.kind) vars = vars.filter((v) => v.kind === input.kind)
  const q = (input.query ?? '').trim()
  let ranked = vars.map((v) => ({ v, s: q ? scoreVariable(v, q, norm(q).split(' ').filter(Boolean)) : 1 }))
  if (q) ranked = ranked.filter((x) => x.s > 0).sort((a, b) => b.s - a.s || a.v.columnIndex - b.v.columnIndex)
  const limit = Math.min(input.limit ?? 25, 200)
  const offset = input.offset ?? 0
  const page = ranked.slice(offset, offset + limit)
  return {
    datasetVersion: ver.versionNumber,
    total: ranked.length,
    returned: page.length,
    nextOffset: offset + page.length < ranked.length ? offset + page.length : null,
    variables: page.map(({ v }) => ({
      key: v.key,
      header: v.header,
      label: v.meta.displayLabel.value && v.meta.displayLabel.value !== v.header ? v.meta.displayLabel.value : undefined,
      column: v.letter,
      role: v.role,
      kind: v.kind,
      group: v.meta.area.value,
      unit: v.meta.unit.value,
      aliases: v.aliases.length ? v.aliases.map((a) => a.text) : undefined,
      // number + missing + censored + text = the version's rows, which get_study_overview reports.
      values: partition(ws, { ...v.counts }),
      quasiIdentifier: v.quasiIdentifier || undefined,
      covariate: v.covariate || undefined,
      unknownMetadata: META_FIELDS.filter((f) => v.meta[f].status === 'unknown' && f !== 'displayLabel')
    }))
  }
}

/** Most distinct labels, and the longest label, a text column may have for its values to be reported as categories. */
const MAX_CATEGORIES = 20
const MAX_CATEGORY_LABEL = 40
const OTHER_CATEGORY = '(other values, counted only)'
const OTHER_CENSORED = '(other censored values, counted only)'
const OTHER_TEXT = '(other text, counted only)'
/** Longest text in a numeric column that can be reported as a code (e.g. "QNS"), and how many codes at most. */
const MAX_CODE_LENGTH = 12
const MAX_CODES = 10

/** Labels held by at least k distinct participants in the selection. */
function commonLabels(ws: Workspace, people: Map<string, Set<string>>): Set<string> {
  return new Set([...people.entries()].filter(([, s]) => s.size >= K(ws)).map(([c]) => c))
}

/**
 * Category labels a text column may report over the selection, or null when the column looks like free text.
 * A column is treated as free text when, in the whole dataset version, it has more than MAX_CATEGORIES distinct values
 * or any value longer than MAX_CATEGORY_LABEL characters. In a genuine category column, a label held by fewer than the minimum cell size of
 * participants is merged into OTHER_CATEGORY: its text alone would say something about those few people.
 */
function reportableCategories(ws: Workspace, sel: SelectionResult, snap: DatasetSnapshot, varIndex: number): Set<string> | null {
  // Whether the column is free text is decided on the whole dataset version, so it does not depend on the selection.
  const all = new Set<string>()
  for (const row of snap.rows) {
    const cat = categoryLabel(sel, row.index, varIndex)
    if (!isSpecialGroup(cat)) all.add(cat)
  }
  if (all.size > MAX_CATEGORIES || [...all].some((c) => c.length > MAX_CATEGORY_LABEL)) return null
  const people = new Map<string, Set<string>>()
  for (const row of sel.rows) {
    const cat = categoryLabel(sel, row, varIndex)
    if (isSpecialGroup(cat)) continue
    const s = people.get(cat) ?? new Set<string>()
    s.add(snap.rows[row].participantId)
    people.set(cat, s)
  }
  return commonLabels(ws, people)
}

/**
 * Censored values and short text codes (e.g. "QNS") of a numeric or mixed column that may be named: those held by at
 * least k distinct participants in the selection, classified as the counts are (missing and QC-excluded values are
 * left out). Any other censored value or text is counted in an "other" bucket. Free text is never named.
 */
function nameableValues(ws: Workspace, sel: SelectionResult, snap: DatasetSnapshot, varIndex: number): { censored: string[]; text: string[] } {
  const cens = new Map<string, Set<string>>()
  const text = new Map<string, Set<string>>()
  for (const row of sel.rows) {
    const o = getObservation(sel.ctx, row, varIndex)
    if (o.value.k === 'missing' || o.qcExcludedBy.length) continue
    const target = o.value.k === 'censored' ? cens : o.value.k === 'text' ? text : null
    if (!target) continue
    const l = o.value.raw.trim()
    const s = target.get(l) ?? new Set<string>()
    s.add(snap.rows[row].participantId)
    target.set(l, s)
  }
  const codes = [...commonLabels(ws, text)].filter((t) => t.length <= MAX_CODE_LENGTH)
  return { censored: orderedCategories(commonLabels(ws, cens)), text: codes.length <= MAX_CODES ? orderedCategories(codes) : [] }
}

/** Counts rows by label: named labels, everything else in `other`. The result adds up to rows.length. */
function labelCounts(labels: string[], named: string[], other: string): Record<string, number> {
  const out: Record<string, number> = Object.fromEntries([...named, other].map((l) => [l, 0]))
  for (const l of labels) out[named.includes(l) ? l : other]++
  return out
}

export function describeVariable(ws: Workspace, input: SelectionInput & { variable: string }) {
  const r = resolveSelection(ws, input)
  const v = resolveVariable(r.snap, input.variable)
  // The identifier column's values are participant IDs and the visit column's are visit names (already listed by
  // get_study_overview); neither is described.
  requireRole(v, 'a variable to describe')
  const { snap, sel } = r
  const k = K(ws)
  const warnings = [...r.warnings]
  const isCategorical = v.kind === 'categorical'
  const reportable = isCategorical ? reportableCategories(ws, sel, snap, v.index) : null
  if (isCategorical && reportable === null)
    warnings.push(`${v.header} looks like free text (more than ${MAX_CATEGORIES} distinct values, or values longer than ${MAX_CATEGORY_LABEL} characters), so its values are counted, not shown.`)
  const named = isCategorical ? null : nameableValues(ws, sel, snap, v.index)
  const meta = Object.fromEntries(META_FIELDS.map((f) => [f, { value: v.meta[f].value, status: v.meta[f].status, source: v.meta[f].provenance }]))
  const segments = segmentsOf(ws.project, snap.datasetVersionId, snap.metadataVersion)
  const seg = segments.find((s) => s.index === v.groupSegment)
  const sc = selectionCounts(ws, r)
  // Every selected visit is listed, even with no rows, so an empty visit looks like one with a few participants.
  const visits = selectedVisits(r)
  const rowsOf = visits.map((vis) => sel.rows.filter((row) => snap.rows[row].visitId === vis.id))
  // One flat partition of the selection's rows: for each visit, missing + QC-excluded + the included values split by
  // kind and label. Each visit's participants (one row per participant per visit), and the included, censored and
  // text counts, are subtotals of it. Protecting the cells together stops a subtotal being played against its parts.
  const layouts = rowsOf.map((rows) => {
    const sub = { ...sel, rows }
    const c = countsFor(sub, v.index)
    const nums = numericColumn(sub, v.index)
    const withSummary = v.role === 'measure' && !isCategorical && nums.length >= Math.max(3, k)
    const valueLabels = (kind: 'censored' | 'text') =>
      rows.flatMap((row) => {
        const o = getObservation(sel.ctx, row, v.index)
        return o.value.k === kind && !o.qcExcludedBy.length ? [o.value.raw.trim()] : []
      })
    const cells: { key: string; part: 'missing' | 'qcExcluded' | 'numeric' | 'censored' | 'text' | 'category'; label?: string; n: number; fixed?: boolean }[] = [
      { key: 'missing', part: 'missing', n: c.missing },
      { key: 'qcExcluded', part: 'qcExcluded', n: c.qcExcluded }
    ]
    if (reportable) {
      const cats = labelCounts(rows.map((row) => categoryLabel(sub, row, v.index)).filter((l) => !isSpecialGroup(l)), orderedCategories(reportable), OTHER_CATEGORY)
      for (const [label, n] of Object.entries(cats)) cells.push({ key: `category:${label}`, part: 'category', label, n })
    } else {
      // The summary's n reveals the numeric count, so that cell is never the one hidden.
      cells.push({ key: 'numeric', part: 'numeric', n: c.numeric, fixed: withSummary })
      const cens = named && named.censored.length ? labelCounts(valueLabels('censored'), named.censored, OTHER_CENSORED) : { '': c.censored }
      for (const [label, n] of Object.entries(cens)) cells.push({ key: `censored:${label}`, part: 'censored', label: label || undefined, n })
      const text = named && named.text.length ? labelCounts(valueLabels('text'), named.text, OTHER_TEXT) : { '': c.text }
      for (const [label, n] of Object.entries(text)) cells.push({ key: `text:${label}`, part: 'text', label: label || undefined, n })
    }
    return { c, nums, withSummary, cells }
  })
  const prot = protectNested(
    layouts.map((l) => l.cells.map((x) => x.n)),
    k,
    { totalHidden: !isExact(sc.rows), fixed: layouts.map((l) => l.cells.map((x) => !!x.fixed)) }
  )
  const byVisit = visits.map((vis, i) => {
    const { c, nums, withSummary, cells } = layouts[i]
    const shown = prot.cells[i]
    const visitShown = prot.subtotals[i]
    // A subtotal of some of the visit's cells: exact when its cells are, or when it is all that is left of a visit
    // total that is shown; "<k" when the whole visit is below k; otherwise suppressed.
    const subtotal = (pick: (x: (typeof cells)[number]) => boolean): Cell => {
      const ix = cells.flatMap((x, j) => (pick(x) ? [j] : []))
      const sum = ix.reduce((a, j) => a + cells[j].n, 0)
      if (ix.length === 1) return shown[ix[0]]
      if (ix.every((j) => isExact(shown[j]))) return sum
      if (isExact(visitShown) && cells.every((_, j) => ix.includes(j) || isExact(shown[j]))) return sum
      if (visitShown === `<${k}`) return visitShown
      return SUPPRESSED
    }
    const cellOf = (part: string) => shown[cells.findIndex((x) => x.part === part)]
    const labelled = (part: 'censored' | 'text' | 'category') => {
      const xs = cells.flatMap((x, j) => (x.part === part && x.label !== undefined ? [[x.label, shown[j]] as const] : []))
      return xs.length ? Object.fromEntries(xs) : undefined
    }
    const included = subtotal((x) => x.part !== 'missing' && x.part !== 'qcExcluded')
    return {
      visit: vis.name,
      participants: visitShown,
      counts: reportable
        ? { included, missing: cellOf('missing'), qcExcluded: cellOf('qcExcluded') }
        : {
            included,
            numeric: cellOf('numeric'),
            missing: cellOf('missing'),
            censored: subtotal((x) => x.part === 'censored'),
            text: subtotal((x) => x.part === 'text'),
            qcExcluded: cellOf('qcExcluded')
          },
      // A count within the included values: shown only when the included count is, so it cannot bound a hidden one.
      flaggedIncluded: { n: c.flaggedIncluded, show: isExact(included) },
      censoredValues: labelled('censored'),
      textCodes: labelled('text'),
      summary: withSummary ? descriptive(ws, describe(nums), v.quasiIdentifier) : undefined,
      categories: labelled('category')
    }
  })
  // Flagged included observations add up over visits to a selection-wide count: protected across visits.
  const flaggedShown = protectList(byVisit.map((b) => b.flaggedIncluded.n), k)
  for (const [i, b] of byVisit.entries()) (b.counts as Record<string, Cell>).flaggedIncluded = b.flaggedIncluded.show ? flaggedShown[i] : SUPPRESSED
  const byVisitOut = byVisit.map(({ flaggedIncluded: _f, ...b }) => b)
  const flags = qcImpact(snap, sel.rows, [v.index], [...QC_CATEGORIES], sel.ctx.flagIndex)
  // Categories the QC policy excludes are counted per visit in counts.qcExcluded; their totals would add up those
  // counts, so they are not repeated here. Every other category is listed, with or without flags.
  const shownCats = QC_CATEGORIES.filter((c) => !r.spec.qc.exclude.includes(c))
  const flagCells = partition(ws, Object.fromEntries(shownCats.map((c) => [flags[c].label, flags[c].observations])) as Record<string, number>)
  const reviewFlags = snap.flags.filter((f) => f.variable === v.index && f.status === 'needs_review').length
  const headerNotes = snap.annotations.filter((a) => a.variable === v.index && a.row === null).map((a) => a.text)
  const cellComments = snap.annotations.filter((a) => a.variable === v.index && a.row !== null).length
  if (v.attribution?.status === 'legend_tentative') warnings.push('Source attribution is tentative: default text colour cannot be told apart from the legend colour it may mean.')
  if (v.meta.unit.status === 'unknown') warnings.push('The unit is unknown; do not assume one.')
  return {
    key: v.key,
    header: v.header,
    column: v.letter,
    role: v.role,
    kind: v.kind,
    metadata: meta,
    variableGroup: seg ? { name: seg.name, status: seg.status, note: seg.note || undefined } : null,
    aliases: v.aliases.map((a) => ({ text: a.text, source: a.source, status: a.status })),
    sourceAttribution: v.attribution,
    quasiIdentifier: v.quasiIdentifier,
    covariate: v.covariate,
    // Header comments usually explain a column; they are still text a person typed, so they can be withheld and counted.
    headerComments: ws.policy.withholdFreeText ? { withheld: count(ws, headerNotes.length) } : headerNotes,
    cellComments: count(ws, cellComments),
    selection: selectionInfo(ws, r),
    byVisit: byVisitOut,
    qcFlagsInSelection: {
      ...flagCells,
      ...Object.fromEntries(r.spec.qc.exclude.map((c) => [QC_CATEGORY_LABELS[c], 'excluded by the QC policy: counted per visit in counts.qcExcluded']))
    },
    flagsNeedingCuratorReview: count(ws, reviewFlags),
    warnings
  }
}

export function cohortCounts(ws: Workspace, input: SelectionInput) {
  const r = resolveSelection(ws, input)
  const { snap, sel } = r
  const sc = selectionCounts(ws, r)
  const visits = selectedVisits(r)
  const people = visitParticipants(ws, snap, visits, sel.rows, sc.rows)
  const perParticipant = new Map<string, number>()
  for (const row of sel.rows) perParticipant.set(snap.rows[row].participantId, (perParticipant.get(snap.rows[row].participantId) ?? 0) + 1)
  // Every possible number of visits is listed, so an absent one looks like a small one.
  const dist: Record<string, number> = {}
  for (let j = 1; j <= Math.max(1, visits.length); j++) dist[`${j} visit${j === 1 ? '' : 's'}`] = 0
  for (const n of perParticipant.values()) dist[`${n} visit${n === 1 ? '' : 's'}`] = (dist[`${n} visit${n === 1 ? '' : 's'}`] ?? 0) + 1
  // The reasons are two fixed buckets: listing each combination of failing conditions would show which combinations
  // occur at all, which says something about the few people behind a rare one.
  const notVisit = sel.excludedRows.filter((e) => e.reason === 'Visit not selected').length
  const noMatch = sel.excludedRows.length - notVisit
  return {
    selection: selectionInfo(ws, r),
    byVisit: visits.map((vis, i) => ({ visit: vis.name, participants: people[i] })),
    visitsPerParticipant: partition(ws, dist, { totalHidden: !isExact(sc.participants) }),
    excludedRowsByReason: {
      // Rows at visits that were not selected: fixed by the visits alone.
      'Visit not selected': count(ws, notVisit),
      // Rows at the selected visits that the filters left out. With the rows at the selected visits known from
      // get_study_overview, this count gives the selection's rows, so it is shown only when those are shown.
      'Did not match the filters': isExact(sc.rows) ? count(ws, noMatch) : noMatch < K(ws) ? count(ws, noMatch) : SUPPRESSED
    },
    warnings: r.warnings
  }
}

export function summarize(ws: Workspace, input: SelectionInput & { variable: string; groupBy?: string; groupFrom?: GroupFrom; transform?: TransformId }) {
  const r = resolveSelection(ws, input)
  assertSelectionSize(ws, r)
  const v = measure(r, input.variable)
  const g = checkGroupVar(r, input.groupBy)
  const k = K(ws)
  const warnings = [...r.warnings]
  const basis = numericColumn(r.sel, v.index)
  noteTransform(input.transform, basis, warnings, v.header)
  const sc = selectionCounts(ws, r)
  const groups = groupRows(r, g, input.groupFrom ?? 'same_row', r.sel.rows, warnings)
  const withTransform = !!input.transform && input.transform !== 'none'
  let censored = 0
  let dropped = 0
  const raw = groups.map((grp) => {
    const { values, notAnalysed } = usableNumbers(r.sel, v.index, grp.rows)
    censored += notAnalysed.censored
    const t = transformValues(input.transform, basis, values)
    dropped += t.dropped
    const people = participantsOfRows(r.snap, grp.rows)
    return { grp, xs: t.values, dropped: t.dropped, notAnalysed, people, withSummary: people >= k && t.values.length >= k }
  })
  // One flat partition of the selection's rows: for each group, analysed + missing + QC-excluded + censored + text
  // (+ no transform). A group's observations are its subtotal. The summary's n reveals the analysed count, so that
  // cell is never the one hidden.
  const partNames = ['analysed', 'missing', 'qcExcluded', 'censored', 'text', ...(withTransform ? ['noTransform'] : [])] as const
  const prot = protectNested(
    raw.map((x) => [x.xs.length, x.notAnalysed.missing, x.notAnalysed.qcExcluded, x.notAnalysed.censored, x.notAnalysed.text, ...(withTransform ? [x.dropped] : [])]),
    k,
    { totalHidden: !isExact(sc.rows), fixed: raw.map((x) => partNames.map((_, j) => j === 0 && x.withSummary)) }
  )
  // With one visit, a group's participants are its observations. With several, participants per group are protected
  // on their own (they add up to the participants with groupFrom "participant") and hidden wherever the group's
  // observations are.
  const ppl = sc.visits <= 1 ? prot.subtotals : protectList(raw.map((x) => x.people), k, { totalHidden: !isExact(sc.participants) }).map((c, i) => (isExact(prot.subtotals[i]) ? c : isExact(c) ? SUPPRESSED : c))
  const out = raw.map((x, i) => {
    const cells = Object.fromEntries(partNames.map((name, j) => [name, prot.cells[i][j]])) as Record<string, Cell>
    const { analysed, ...notAnalysed } = cells
    return {
      group: x.grp.label,
      participants: ppl[i],
      observations: prot.subtotals[i],
      analysed,
      notAnalysed,
      summary: x.withSummary ? descriptive(ws, describe(x.xs), v.quasiIdentifier) : `suppressed (fewer than ${k} values or participants, possibly none)`
    }
  })
  censoredNote(ws, censored, warnings, v.header, 'notAnalysed.censored')
  if (dropped >= k) warnings.push(`Some values of ${v.header} have no ${transformName(input.transform)} transform (e.g. zero or negative under a log) and were left out; see notAnalysed.noTransform.`)
  repeatedWarning(ws, r, r.sel.rows, warnings)
  return {
    variable: { key: v.key, header: v.header, unit: v.meta.unit.value, unitStatus: v.meta.unit.status },
    transform: input.transform ?? 'none',
    groupBy: g ? { key: g.key, header: g.header, from: input.groupFrom ?? 'same_row' } : null,
    selection: selectionInfo(ws, r),
    groups: out,
    warnings: [...new Set(warnings)]
  }
}

export function compareGroups(ws: Workspace, input: SelectionInput & { variable: string; groupBy: string; groups?: string[]; groupFrom?: GroupFrom; transform?: TransformId }) {
  const r = resolveSelection(ws, input)
  assertSelectionSize(ws, r)
  const v = measure(r, input.variable)
  const g = checkGroupVar(r, input.groupBy)!
  const k = K(ws)
  const warnings = [...r.warnings]
  // Groups are every label of the grouping variable in the dataset version, not only those in the selection.
  let groups = groupRows(r, g, input.groupFrom ?? 'same_row', r.sel.rows, warnings)
  // The merged group of rare labels is compared only when it holds at least k participants in the dataset version;
  // otherwise it is withheld, and asking for it fails like asking for a label that does not exist. A rare label
  // asked for by name also fails that way, so the error says nothing about which labels exist.
  const otherOk = groupLabeller(r, g, input.groupFrom ?? 'same_row').otherParticipants >= k
  const withheldGroups = groups.some((gr) => gr.label === OTHER_GROUPS) && !otherOk ? [OTHER_GROUPS] : []
  groups = groups.filter((gr) => !withheldGroups.includes(gr.label))
  if (input.groups?.length) {
    const want = input.groups.map((x) => x.trim())
    const unknown = want.filter((w) => !groups.some((gr) => gr.label === w))
    if (unknown.length) throw new ToolError(`No group ${unknown.map((u) => `"${u}"`).join(', ')} in ${g.header}. Groups that can be compared in this dataset version: ${groups.map((gr) => gr.label).join(', ')}.`)
    groups = want.map((w) => groups.find((gr) => gr.label === w)!)
  } else groups = groups.filter((gr) => !isSpecialGroup(gr.label))
  if (groups.length < 2) throw new ToolError(`Need at least two groups to compare; ${g.header} has ${groups.length} in this dataset version.`)
  repeatedWarning(ws, r, groups.flatMap((gr) => gr.rows), warnings)
  const basis = numericColumn(r.sel, v.index)
  noteTransform(input.transform, basis, warnings, v.header)
  let censored = 0
  let dropped = 0
  const data = groups.map((gr) => {
    const u = usableNumbers(r.sel, v.index, gr.rows)
    censored += u.notAnalysed.censored
    const t = transformValues(input.transform, basis, u.values)
    dropped += t.dropped
    return { label: gr.label, xs: t.values, people: participantsOfRows(r.snap, gr.rows) }
  })
  // The same message whether a group is empty or has a few values.
  const tooSmall = data.filter((d) => d.xs.length < Math.max(3, k) || d.people < k)
  if (tooSmall.length)
    throw new ToolError(`Group(s) ${tooSmall.map((d) => `"${d.label}"`).join(', ')} have fewer than ${Math.max(3, k)} usable values or fewer than ${k} participants (possibly none), so the comparison is suppressed. Choose other groups or broaden the selection.`)
  // No per-group counts of censored or untransformable values are shown here, so their totals can be quoted.
  if (censored) warnings.push(`${count(ws, censored)} censored value(s) of ${v.header} (e.g. "<0.5", below a detection limit) are not numbers and were left out, never replaced by their bound. Results may be biased upward when many values are censored.`)
  if (dropped) warnings.push(`${count(ws, dropped)} value(s) of ${v.header} have no ${transformName(input.transform)} transform (e.g. zero or negative under a log) and were left out.`)
  const groupSummaries = data.map((d) => {
    const s = describe(d.xs)
    return { group: d.label, n: d.xs.length, mean: sig(s.mean), sd: sig(s.sd), median: sig(s.median), iqr: [sig(s.q1), sig(s.q3)], shapiroWilkP: pval(s.shapiro?.p) }
  })
  let tests: Record<string, unknown>
  if (data.length === 2) {
    const [a, b] = data
    const t = welchT(a.xs, b.xs)
    const hg = hedgesG(a.xs, b.xs)
    const mw = mannWhitney(a.xs, b.xs)
    tests = {
      direction: `differences are "${a.label}" minus "${b.label}"`,
      welchT: t && { meanDifference: sig(t.diff), ci95: ci(t.ci), t: sig(t.t), df: sig(t.df), p: pval(t.p) },
      hedgesG: hg && { g: sig(hg.g, 3), ci95: ci(hg.ci) },
      mannWhitney: mw && { W: sig(mw.w), p: pval(mw.p), method: mw.method, rankBiserial: sig(mw.rankBiserial, 3), hodgesLehmannShift: sig(mw.hodgesLehmann) }
    }
  } else {
    const xs = data.map((d) => d.xs)
    const an = oneWayAnova(xs)
    const wa = welchAnova(xs)
    const kw = kruskalWallis(xs)
    const pairs: { a: string; b: string; welchP: number; mwP: number; diff: number | null }[] = []
    for (let i = 0; i < data.length; i++)
      for (let j = i + 1; j < data.length; j++) {
        const t = welchT(data[i].xs, data[j].xs)
        const mw = mannWhitney(data[i].xs, data[j].xs)
        pairs.push({ a: data[i].label, b: data[j].label, welchP: t?.p ?? NaN, mwP: mw?.p ?? NaN, diff: t?.diff ?? null })
      }
    const hw = holm(pairs.map((p) => p.welchP))
    const hm = holm(pairs.map((p) => p.mwP))
    tests = {
      welchAnova: wa && { F: sig(wa.f), df1: sig(wa.df1), df2: sig(wa.df2), p: pval(wa.p) },
      classicAnova: an && { F: sig(an.f), df1: an.df1, df2: an.df2, p: pval(an.p), etaSquared: sig(an.etaSquared, 3) },
      kruskalWallis: kw && { H: sig(kw.h), df: kw.df, p: pval(kw.p), epsilonSquared: sig(kw.epsilonSquared, 3) },
      pairwise: pairs.map((p, i) => ({ groups: `${p.a} − ${p.b}`, meanDifference: sig(p.diff), welchHolmP: pval(hw[i]), mannWhitneyHolmP: pval(hm[i]) }))
    }
  }
  return {
    exploratory: 'Exploratory, unadjusted for other tests in this conversation. Not evidence of a causal or treatment effect.',
    variable: { key: v.key, header: v.header, unit: v.meta.unit.value },
    transform: input.transform ?? 'none',
    groupBy: { key: g.key, header: g.header, from: input.groupFrom ?? 'same_row' },
    selection: selectionInfo(ws, r),
    groups: groupSummaries,
    ...(withheldGroups.length ? { withheldGroups: withheldGroups.map((l) => `${l}: withheld (labels held by fewer than ${k} participants, together fewer than ${k})`) } : {}),
    tests,
    warnings: [...new Set(warnings)]
  }
}

export function correlate(ws: Workspace, input: SelectionInput & { x: string; y: string; method?: 'pearson' | 'spearman' | 'kendall'; transformX?: TransformId; transformY?: TransformId }) {
  const r = resolveSelection(ws, input)
  assertSelectionSize(ws, r)
  const xv = measure(r, input.x)
  const yv = measure(r, input.y)
  const k = K(ws)
  const warnings = [...r.warnings]
  const pr = pairedObservations(r.sel, xv.index, yv.index)
  const fx = buildTransform(input.transformX ?? 'none', numericColumn(r.sel, xv.index))
  const fy = buildTransform(input.transformY ?? 'none', numericColumn(r.sel, yv.index))
  noteTransform(input.transformX, numericColumn(r.sel, xv.index), warnings, `x (${input.x})`)
  noteTransform(input.transformY, numericColumn(r.sel, yv.index), warnings, `y (${input.y})`)
  const x: number[] = []
  const y: number[] = []
  const rows: number[] = []
  let untransformable = 0
  for (const p of pr.pairs) {
    const a = fx(p.x)
    const b = fy(p.y)
    if (a === null || b === null) untransformable++
    else {
      x.push(a)
      y.push(b)
      rows.push(p.row)
    }
  }
  repeatedWarning(ws, r, rows, warnings)
  const people = participantsOfRows(r.snap, rows)
  if (x.length < Math.max(3, k) || people < k)
    throw new ToolError(`Fewer than ${Math.max(3, k)} complete pairs or fewer than ${k} participants with both values (possibly none), so the correlation is suppressed. Broaden the selection.`)
  const withTransform = (input.transformX && input.transformX !== 'none') || (input.transformY && input.transformY !== 'none')
  // The pair counts add up to the selection's rows. The complete count is the n behind the test (its df shows it),
  // so it is never the part hidden.
  const pairs = partition(
    ws,
    { complete: x.length, missingX: pr.missingX, missingY: pr.missingY, missingBoth: pr.missingBoth, censoredOrText: pr.unevaluable, qcExcluded: pr.qcExcluded, ...(withTransform ? { noTransform: untransformable } : {}) } as Record<string, number>,
    { totalHidden: !isExact(selectionCounts(ws, r).rows), fixed: ['complete'] }
  )
  if (untransformable >= k) warnings.push('Some pairs had a value with no defined transform (e.g. zero under a log) and were left out; see pairs.noTransform.')
  if (pr.unevaluable >= k) warnings.push('Some pairs had a censored or text value in one variable and were left out; see pairs.censoredOrText.')
  const method = input.method ?? 'spearman'
  const c: Correlation | null = method === 'pearson' ? pearson(x, y) : method === 'kendall' ? kendall(x, y) : spearman(x, y)
  const fit = linearFit(x, y)
  const pr2 = pearson(x, y)
  return {
    exploratory: 'Exploratory association only; correlation is not causation.',
    x: { key: xv.key, header: xv.header, unit: xv.meta.unit.value, transform: input.transformX ?? 'none' },
    y: { key: yv.key, header: yv.header, unit: yv.meta.unit.value, transform: input.transformY ?? 'none' },
    selection: selectionInfo(ws, r),
    pairs,
    correlation: c && { method: c.method, estimate: sig(c.estimate, 3), ci95: ci(c.ci), statistic: sig(c.statistic), df: c.df, p: pval(c.p) },
    linearFit: fit && {
      formula: 'y = intercept + slope · x (ordinary least squares)',
      intercept: { estimate: sig(fit.intercept.estimate), ci95: ci(fit.intercept.ci), p: pval(fit.intercept.p) },
      slope: { estimate: sig(fit.slope.estimate), ci95: ci(fit.slope.ci), p: pval(fit.slope.p) },
      residualSE: sig(fit.sigma),
      rSquared: sig(pr2 ? pr2.estimate ** 2 : null, 3),
      residualShapiroWilkP: pval(fit.residualShapiro?.p),
      influentialPoints: count(ws, fit.influential.length)
    },
    warnings: [...new Set(warnings)]
  }
}

function resolveVariableSet(r: Resolved, refs: string[]): VariableInfo[] {
  if (refs.length < 2) throw new ToolError('Give at least two variables.')
  if (refs.length > 80) throw new ToolError('At most 80 variables per call.')
  const vars = refs.map((ref) => measure(r, ref))
  const keys = new Set(vars.map((v) => v.key))
  if (keys.size !== vars.length) throw new ToolError('The variable list contains duplicates.')
  return vars
}

export function correlationMatrix(ws: Workspace, input: SelectionInput & { variables: string[]; method?: 'pearson' | 'spearman' }) {
  const r = resolveSelection(ws, input)
  assertSelectionSize(ws, r)
  const vars = resolveVariableSet(r, input.variables)
  const warnings = [...r.warnings]
  repeatedWarning(ws, r, r.sel.rows, warnings)
  const m = correlationFromSelection(r.sel, vars, input.method ?? 'spearman')
  const min = Math.max(3, ws.policy.minCellSize)
  // With pooled visits, several pairs can come from one person: suppress on distinct participants as well as pairs.
  const grid = numericGrid(r.sel, vars)
  const pid = grid.rows.map((row) => r.snap.rows[row].participantId)
  const people: number[][] = vars.map((_, i) =>
    vars.map((_, j) => {
      const s = new Set<string>()
      grid.values.forEach((vals, k) => {
        if (vals[i] !== null && vals[j] !== null) s.add(pid[k])
      })
      return s.size
    })
  )
  const tooFew = (i: number, j: number) => m.n[i][j] < min || people[i][j] < ws.policy.minCellSize
  const rr = m.r.map((row, i) => row.map((x, j) => (tooFew(i, j) ? null : sig(x, 3))))
  const top: { a: string; b: string; r: number; n: Cell }[] = []
  for (let i = 0; i < vars.length; i++) for (let j = i + 1; j < vars.length; j++) if (rr[i][j] !== null) top.push({ a: vars[i].key, b: vars[j].key, r: rr[i][j]!, n: count(ws, m.n[i][j]) })
  top.sort((a, b) => Math.abs(b.r) - Math.abs(a.r))
  const suppressed = vars.some((_, i) => vars.some((_, j) => tooFew(i, j)))
  if (suppressed) warnings.push(`Coefficients with fewer than ${min} complete pairs or fewer than ${ws.policy.minCellSize} distinct participants are shown as null.`)
  return {
    exploratory: 'Descriptive coefficients without p-values. With many pairs, some strong coefficients are expected by chance.',
    method: m.method,
    pairwise: 'pairwise-complete observations; censored, text and QC-excluded values left out',
    selection: selectionInfo(ws, r),
    variables: vars.map((v) => ({ key: v.key, header: v.header })),
    r: rr,
    // Pair counts overlap (they are not parts of one total), so each is suppressed on its own.
    n: m.n.map((row) => row.map((n) => count(ws, n))),
    strongestPairs: top.slice(0, 15),
    warnings
  }
}

export function principalComponents(ws: Workspace, input: SelectionInput & { variables: string[]; groupBy?: string; groupFrom?: GroupFrom; components?: number }) {
  const r = resolveSelection(ws, input)
  assertSelectionSize(ws, r)
  const vars = resolveVariableSet(r, input.variables)
  const k = K(ws)
  const warnings = [...r.warnings]
  const g = checkGroupVar(r, input.groupBy)
  const plot = pcaPlot(r.sel, vars, null)
  const { input: pin, result } = plot
  const keptPeople = participantsOfRows(r.snap, pin.rows)
  // completeRows + droppedRows = the selection's rows.
  // dropped + the complete rows of each group = the selection's rows, protected as one partition; the complete rows
  // are the groups' subtotal. Group warnings are collected only if the result gets that far.
  const grs = g ? groupRows(r, g, input.groupFrom ?? 'same_row', pin.rows, []) : [{ label: 'All selected', rows: pin.rows }]
  const prot = protectNested([[pin.dropped], grs.map((gr) => gr.rows.length)], k, { totalHidden: !isExact(selectionCounts(ws, r).rows) })
  const kept = { completeRows: prot.subtotals[1], droppedRows: prot.cells[0][0] }
  const ns = prot.cells[1]
  // Every variable is listed in a fixed order (counts below k sort as 0). A count is shown only when the number of
  // dropped rows is itself shown; otherwise one variable's count could equal the hidden total.
  const blockers = pin.blockers
    .map((b, i) => ({ ...b, i }))
    .sort((a, b) => sortKey(ws, b.count) - sortKey(ws, a.count) || a.i - b.i)
    .slice(0, 10)
    .map((b) => (isExact(kept.droppedRows) ? { key: b.key, count: count(ws, b.count) } : { key: b.key, count: SUPPRESSED }))
  const gap = gapSuggestion(r.sel, vars, pin)
  const base = {
    exploratory: 'PCA on standardised variables (correlation matrix, like R prcomp(scale. = TRUE)). Complete cases only; nothing is imputed.',
    selection: selectionInfo(ws, r),
    completeRows: kept.completeRows,
    droppedRows: kept.droppedRows,
    mostMissingVariables: blockers,
    // Offered only when it gains at least k rows, so its presence says nothing about a few dropped rows.
    suggestion:
      gap && gap.rows - pin.rows.length >= k && isExact(kept.completeRows)
        ? `Dropping the ${gap.removed} variable(s) with gaps in more than 10% of rows would keep ${count(ws, gap.rows)} complete rows instead of ${kept.completeRows}: ${gap.keep.map((v) => v.key).join(', ')}`
        : null
  }
  if (isExact(kept.completeRows) && isExact(kept.droppedRows) && pin.dropped > pin.rows.length)
    warnings.push(`Complete-case analysis kept only ${kept.completeRows} of the selection's rows (${kept.droppedRows} dropped); results describe that subset, which may not be representative.`)
  // Checked before anything else can fail, so an empty and a small complete set give the same answer.
  if (keptPeople < k || pin.rows.length < k) return { ...base, error: `Fewer than ${k} complete rows or participants (possibly none); PCA suppressed.`, warnings }
  if (!result || plot.error) return { ...base, error: plot.error ?? 'PCA could not be computed.', warnings }
  repeatedWarning(ws, r, pin.rows, warnings)
  const comps = Math.min(input.components ?? 3, result.k)
  let groupMeans: unknown
  if (g) {
    groupRows(r, g, input.groupFrom ?? 'same_row', pin.rows, warnings)
    const idx = new Map(pin.rows.map((row, i) => [row, i]))
    // Scores are centred, so sum(n × mean) = 0 over groups: a group whose size is hidden must not show its means,
    // or its size could be solved for.
    groupMeans = grs.map((gr, gi) => {
      const n = gr.rows.length
      // Rows from pooled visits can be few people: suppress on distinct participants too.
      if (!isExact(ns[gi]) || n < k || participantsOfRows(r.snap, gr.rows) < k) return { group: gr.label, n: ns[gi], meanScores: 'suppressed' }
      const means = Array.from({ length: comps }, (_, c) => sig(gr.rows.reduce((s, row) => s + result.scores[idx.get(row)!][c], 0) / n, 3))
      return { group: gr.label, n: ns[gi], meanScores: Object.fromEntries(means.map((m, c) => [`PC${c + 1}`, m])) }
    })
  }
  return {
    ...base,
    components: Array.from({ length: comps }, (_, c) => {
      const loads = vars.map((v, j) => ({ key: v.key, loading: sig(result.loadings[j][c], 3)! })).sort((a, b) => Math.abs(b.loading) - Math.abs(a.loading))
      return { component: `PC${c + 1}`, varianceExplained: sig(result.varianceExplained[c], 3), cumulative: sig(result.cumulative[c], 3), topLoadings: loads.slice(0, 12) }
    }),
    groupMeanScores: groupMeans,
    warnings: [...new Set(warnings)]
  }
}

export function changeBetweenVisits(ws: Workspace, input: SelectionInput & { variable: string; from: string; to: string; groupBy?: string; groupFrom?: GroupFrom; transform?: TransformId }) {
  if (input.visits?.length) throw new ToolError('Use "from" and "to" instead of "visits" for change_between_visits.')
  const r = resolveSelection(ws, input, [input.from, input.to])
  if (input.from.trim() === input.to.trim()) throw new ToolError('"from" and "to" must be different visits.')
  assertSelectionSize(ws, r)
  const v = measure(r, input.variable)
  const g = checkGroupVar(r, input.groupBy)
  const k = K(ws)
  const minPairs = Math.max(3, k)
  const warnings = [...r.warnings]
  const [fromId, toId] = r.spec.visitIds as string[]
  const byPid = new Map<string, { from?: number; to?: number }>()
  for (const row of r.sel.rows) {
    const info = r.snap.rows[row]
    const e = byPid.get(info.participantId) ?? {}
    if (info.visitId === fromId) e.from = row
    else if (info.visitId === toId) e.to = row
    byPid.set(info.participantId, e)
  }
  const basis = numericColumn(r.sel, v.index)
  const f = buildTransform(input.transform ?? 'none', basis)
  noteTransform(input.transform, basis, warnings, input.variable)
  const withTransform = !!input.transform && input.transform !== 'none'
  const pairs: { row: number; a: number; b: number }[] = []
  const skipped = { onlyFrom: 0, onlyTo: 0, notUsable: 0, noTransform: 0 }
  for (const e of byPid.values()) {
    if (e.from === undefined) {
      skipped.onlyTo++
      continue
    }
    if (e.to === undefined) {
      skipped.onlyFrom++
      continue
    }
    const oa = getObservation(r.sel.ctx, e.from, v.index)
    const ob = getObservation(r.sel.ctx, e.to, v.index)
    if (!isUsable(oa) || !isUsable(ob) || oa.value.k !== 'number' || ob.value.k !== 'number') {
      skipped.notUsable++
      continue
    }
    const a = f(oa.value.v)
    const b = f(ob.value.v)
    if (a === null || b === null) skipped.noTransform++
    else pairs.push({ row: e.from, a, b })
  }
  const groups = groupRows(r, g, input.groupFrom ?? 'participant', pairs.map((p) => p.row), warnings)
  const pairByRow = new Map(pairs.map((p) => [p.row, p]))
  const sizes = groups.map((gr) => gr.rows.length)
  const withStats = sizes.map((n) => n >= minPairs)
  // The participants P split into: seen only at "from", only at "to", and at both; those seen at both split into not
  // usable, no transform and each group's pairs. A group's pair count is the n behind its statistics, so it is never
  // the part hidden. With the rows R shown, both sub-totals are known (2P − R and R − P), so each sub-partition is
  // protected on its own; if either cannot be, R is hidden and the whole partition of P is protected instead.
  const oneParts = [skipped.onlyFrom, skipped.onlyTo]
  const bothParts = [skipped.notUsable, ...(withTransform ? [skipped.noTransform] : []), ...sizes]
  const bothFixed = [false, ...(withTransform ? [false] : []), ...withStats]
  let hideRows = !isExact(selectionCounts(ws, r).rows)
  let one: Cell[] = []
  let both: Cell[] = []
  if (!hideRows) {
    const a = protectPartition(oneParts, k)
    const b = protectPartition(bothParts, k, { fixed: bothFixed })
    if (a.safe && b.safe) {
      one = oneParts.map((n, i) => show(n, a.status[i], k))
      both = bothParts.map((n, i) => show(n, b.status[i], k))
    } else hideRows = true
  }
  if (hideRows) {
    const all = [...oneParts, ...bothParts]
    const cells = protectList(all, k, { fixed: [false, false, ...bothFixed] })
    one = cells.slice(0, 2)
    both = cells.slice(2)
  }
  const offset = withTransform ? 2 : 1
  const out = groups.map((gr, gi) => {
    const ps = gr.rows.map((row) => pairByRow.get(row)!)
    if (!withStats[gi]) return { group: gr.label, participants: both[offset + gi], change: `suppressed (fewer than ${minPairs} participants with both visits, possibly none)` }
    const d = describe(ps.map((p) => p.b - p.a))
    const a = describe(ps.map((p) => p.a))
    const b = describe(ps.map((p) => p.b))
    // increased + decreased + unchanged = the group's participants, which are shown.
    const dir = partition(ws, { increased: ps.filter((p) => p.b > p.a).length, decreased: ps.filter((p) => p.b < p.a).length, unchanged: ps.filter((p) => p.b === p.a).length })
    return {
      group: gr.label,
      participants: ps.length,
      fromMean: sig(a.mean),
      toMean: sig(b.mean),
      fromMedian: sig(a.median),
      toMedian: sig(b.median),
      change: { meanChange: sig(d.mean), meanChangeCi95: ci(d.meanCi), sdChange: sig(d.sd), medianChange: sig(d.median), medianChangeCi95: ci(d.medianCi) },
      ...dir
    }
  })
  return {
    exploratory:
      'Within-participant change, descriptive. Paired significance tests are not offered yet (not validated against R). Without a control group, change over time is not evidence of a treatment effect.',
    variable: { key: v.key, header: v.header, unit: v.meta.unit.value },
    transform: input.transform ?? 'none',
    change: `"${input.to}" minus "${input.from}"`,
    groupBy: g ? { key: g.key, header: g.header, from: input.groupFrom ?? 'participant' } : null,
    selection: selectionInfo(ws, r, hideRows),
    participantsWithOnlyFrom: one[0],
    participantsWithOnlyTo: one[1],
    // A missing, censored, text or QC-excluded value at either visit.
    participantsNotUsable: both[0],
    ...(withTransform ? { participantsNoTransform: both[1] } : {}),
    groups: out,
    warnings: [...new Set(warnings)]
  }
}

const FLAG_STATUSES = ['legend_exact', 'legend_tentative', 'needs_review', 'unresolved', 'curator_confirmed', 'curator_rejected'] as const

export function qcOverview(ws: Workspace, input: SelectionInput & { variables?: string[] }) {
  const r = resolveSelection(ws, input)
  const { snap, sel } = r
  const k = K(ws)
  const vars = input.variables?.length ? input.variables.map((ref) => resolveVariable(snap, ref)) : snap.variables.filter((v) => v.role === 'measure')
  const impact = qcImpact(snap, sel.rows, vars.map((v) => v.index), [...QC_CATEGORIES], sel.ctx.flagIndex)
  const inSel = new Set(sel.rows)
  // Sorted with counts below k treated as 0, so the order says nothing about them.
  const top = vars
    .map((v, i) => {
      const c = countsFor(sel, v.index)
      const flagged = snap.flags.filter((f) => f.variable === v.index && f.category && inSel.has(f.row)).length
      return { i, key: v.key, header: v.header, flagged, missing: c.missing, censored: c.censored, text: c.text, qcExcluded: c.qcExcluded }
    })
    .sort((a, b) => sortKey(ws, b.flagged) - sortKey(ws, a.flagged) || sortKey(ws, b.missing) - sortKey(ws, a.missing) || a.i - b.i)
    .slice(0, 20)
  // Flagged and QC-excluded counts add up, over the variables, to the category totals below; each column is
  // protected as a partition. Missing, censored and text are not parts of any total shown here.
  const flaggedCol = protectList(top.map((x) => x.flagged), k)
  const excludedCol = protectList(top.map((x) => x.qcExcluded), k)
  const perVar = top.map((x, j) => ({ key: x.key, header: x.header, flagged: flaggedCol[j], missing: count(ws, x.missing), censored: count(ws, x.censored), text: count(ws, x.text), qcExcluded: excludedCol[j] }))
  const statusCounts = Object.fromEntries(FLAG_STATUSES.map((s) => [s, 0])) as Record<string, number>
  for (const f of snap.flags) if (f.category) statusCounts[f.status] = (statusCounts[f.status] ?? 0) + 1
  const obsCells = partition(ws, Object.fromEntries(Object.entries(impact).map(([cat, x]) => [cat, x.observations])) as Record<string, number>)
  return {
    selection: selectionInfo(ws, r),
    policy: `Excluded categories: ${r.spec.qc.exclude.map((c) => QC_CATEGORY_LABELS[c]).join(', ') || 'none'}. Flagged values in other categories are included in analyses.`,
    byCategory: Object.fromEntries(
      Object.entries(impact).map(([cat, x]) => [x.label, { observations: obsCells[cat], participants: count(ws, x.participants), excludedNow: r.spec.qc.exclude.includes(cat as QcCategory) }])
    ),
    flagStatus: partition(ws, statusCounts),
    statusMeaning: {
      legend_exact: 'Colour exactly matches a legend entry.',
      needs_review: 'Colour resembles a legend QC colour; a curator must confirm. Never confirmed automatically.',
      unresolved: 'Undocumented formatting with unknown meaning; never an automatic exclusion.',
      curator_confirmed: 'Confirmed by a curator.'
    },
    variablesMostAffected: perVar,
    warnings: r.warnings
  }
}

export function savedViews(ws: Workspace) {
  const views = listViews(ws.project)
  return {
    views: views.map((v) => {
      const snap = ws.snapshot(v.datasetVersionId, v.metadataVersion)
      const byKey = new Map(snap.variables.map((x) => [x.key, x]))
      const name = (k: string | null | undefined) => (k ? (byKey.get(k)?.header ?? k) : null)
      const sel = computeSelection(snap, v.spec.selection)
      const visits = v.spec.selection.visitIds === 'all' ? 'all' : v.spec.selection.visitIds.map((id) => snap.visits.find((x) => x.id === id)?.name ?? id)
      return {
        id: v.id,
        // With free text withheld, use the id as `savedView` in other tools.
        name: freeText(ws, v.name),
        description: freeText(ws, v.description),
        createdAt: v.createdAt.slice(0, 10),
        datasetVersion: v.datasetVersionNumber,
        metadataVersion: v.metadataVersion,
        curationChangesSince: v.metadataChangedSince,
        chart: v.spec.chart.type,
        measure: name(v.spec.chart.measureKey),
        compareWith: name(v.spec.chart.compareKey),
        groupBy: name(v.spec.chart.groupKey),
        visits,
        filter: describeFilter(sel.ctx, v.spec.selection.filter),
        participants: count(ws, sel.participantIds.length)
      }
    })
  }
}
