// Tool implementations for the MCP server. Every tool goes through the app's single selection engine
// (computeSelection) and its R-validated statistics, so results match what the app shows for the same selection.
// Results are aggregate only: no participant identifiers, row numbers or individual values ever leave this module.

import type { CellValue, DatasetSnapshot, FilterCondition, QcCategory, SelectionSpec, VariableInfo } from '@core/types'
import { DEFAULT_QC_POLICY, META_FIELDS, QC_CATEGORIES, QC_CATEGORY_LABELS } from '@core/types'
import { computeSelection, countsFor, describeFilter, getObservation, isUsable, qcImpact, type SelectionResult } from '@core/selection'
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
  type Interval
} from '@core/analysis'
import { correlationFromSelection, numericGrid } from '@core/matrix'
import { repeatInfo } from '@core/independence'
import { gapSuggestion, pcaPlot } from '@core/pca'
import { buildTransform, TRANSFORM_FN, transformParams, type TransformId } from '@core/transforms'
import { getStudyContext } from '../main/curation'
import { segmentsOf } from '../main/snapshot'
import { getView, listViews } from '../main/views'
import { minSummaryN, ToolError, type Workspace } from './workspace'
import { isExact, partSum, primary, protectList, protectNested, protectRecord, smallCombination, SUPPRESSED, type Cell } from './disclosure'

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
    return { ws, snap, spec, sel: belowMinimumAsEmpty(ws, computeSelection(snap, spec)), versionNumber: view.datasetVersionNumber, warnings }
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
  return { ws, snap, spec, sel: belowMinimumAsEmpty(ws, computeSelection(snap, spec)), versionNumber: ver.versionNumber, warnings }
}

/**
 * A selection of fewer than k participants is replaced by the empty selection (its rows count as not matching the
 * filters). Every tool then answers exactly as it would for a selection of no one, so nothing in a result (counts,
 * labels, warnings or errors) can tell 0 participants from 1..k−1, whatever a count is derived from.
 */
function belowMinimumAsEmpty(ws: Workspace, sel: SelectionResult): SelectionResult {
  if (sel.participantIds.length >= ws.policy.minCellSize || sel.participantIds.length === 0) return sel
  return {
    ...sel,
    rows: [],
    participantIds: [],
    excludedRows: [...sel.excludedRows, ...sel.rows.map((row) => ({ row, reason: 'Did not match: fewer than the minimum cell size selected' }))]
  }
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

/** Most visits for which attendance patterns are worked out; with more, the multi-visit counts are suppressed. */
const MAX_PATTERN_VISITS = 12

/**
 * The selection-level counts every tool reports (participants, rows, participants at each visit, and how many visits
 * each participant was seen at), as one deterministic function of the selected rows, so every tool shows the same
 * values for the same selection.
 *
 * With one visit, rows equal participants (the importer refuses duplicate participant/visit rows). With several, all
 * of these are sums of one partition of the participants: by attendance pattern, the set of selected visits at which a
 * participant was seen (2^V − 1 patterns, empty ones included). Together they can give a pattern back by subtraction
 * (with two visits: participants − participants at "to" = participants seen only at "from"). So they are shown only
 * when every attendance pattern holds at least k participants; otherwise each is "suppressed" and only the
 * participants are shown. Whether a pattern is empty or small makes no difference to the result.
 */
interface SelectionShape {
  participants: Cell
  rows: Cell
  visitParticipants: Cell[]
  visitsPerParticipant: Record<string, Cell>
  /** All the counts above are exact (a single visit, or every attendance pattern at least k). */
  clean: boolean
}

const visitsLabel = (j: number) => `${j} visit${j === 1 ? '' : 's'}`

function selectionShape(ws: Workspace, snap: DatasetSnapshot, rows: number[], visits: { id: string }[]): SelectionShape {
  const k = K(ws)
  const V = Math.max(1, visits.length)
  const byPid = new Map<string, number>()
  const vIndex = new Map(visits.map((v, i) => [v.id, i]))
  for (const row of rows) {
    const info = snap.rows[row]
    byPid.set(info.participantId, (byPid.get(info.participantId) ?? 0) | (1 << (vIndex.get(info.visitId) ?? 0)))
  }
  const P = byPid.size
  const visitPeople = visits.map((_, i) => [...byPid.values()].filter((m) => m & (1 << i)).length)
  const dist: Record<string, number> = {}
  for (let j = 1; j <= V; j++) dist[visitsLabel(j)] = 0
  for (const m of byPid.values()) {
    let bits = 0
    for (let x = m; x; x >>= 1) bits += x & 1
    dist[visitsLabel(bits)]++
  }
  let clean = P >= k
  if (clean && V > 1 && k > 1) {
    if (V > MAX_PATTERN_VISITS) clean = false
    else {
      const patterns = new Array<number>(1 << V).fill(0)
      for (const m of byPid.values()) patterns[m]++
      clean = patterns.slice(1).every((n) => n >= k)
    }
  }
  if (P < k) {
    // Only the empty selection gets here with k > 1 (see belowMinimumAsEmpty): every count is "<k".
    const small = primary(0, k)
    return { participants: primary(P, k), rows: primary(rows.length, k), visitParticipants: visits.map(() => small), visitsPerParticipant: Object.fromEntries(Object.keys(dist).map((key) => [key, primary(dist[key], k)])), clean: k <= 1 }
  }
  const shown = (n: number): Cell => (clean ? n : SUPPRESSED)
  return {
    participants: P,
    rows: shown(rows.length),
    visitParticipants: visitPeople.map(shown),
    visitsPerParticipant: Object.fromEntries(Object.entries(dist).map(([key, n]) => [key, shown(n)])),
    clean
  }
}

function shapeOf(ws: Workspace, r: Resolved): SelectionShape {
  return selectionShape(ws, r.snap, r.sel.rows, selectedVisits(r))
}

// ------------------------------------------------------------------ shared result parts

/** The selection block: the same in every tool for the same selection. */
function selectionInfo(ws: Workspace, r: Resolved) {
  const { snap, spec, sel } = r
  const visitNames = spec.visitIds === 'all' ? 'all' : spec.visitIds.map((id) => snap.visits.find((v) => v.id === id)?.name ?? id)
  const sc = shapeOf(ws, r)
  return {
    datasetVersion: r.versionNumber,
    metadataVersion: snap.metadataVersion,
    visits: visitNames,
    filter: describeFilter(sel.ctx, spec.filter),
    qcExcluded: spec.qc.exclude.map((c) => QC_CATEGORY_LABELS[c]),
    participants: sc.participants,
    rows: sc.rows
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

/**
 * The values a transform is estimated from. Box-Cox λ is estimated only from at least max(3, k) positive values: with
 * fewer, it is reported as not estimable, so whether it can be estimated says nothing about 0 versus a few values.
 */
function transformBasis(ws: Workspace, id: TransformId | undefined, values: number[]): number[] {
  if (id !== 'boxcox') return values
  return values.filter((x) => x > 0 && Number.isFinite(x)).length >= Math.max(3, K(ws)) ? values : []
}

/** States a parameter the transform estimated from the selection (Box-Cox λ), so the analysis can be reproduced. */
function noteTransform(ws: Workspace, id: TransformId | undefined, basis: number[], warnings: string[], what: string) {
  const prm = id ? transformParams(id, basis) : null
  if (!prm) return
  // The number of positive values is not quoted: it is the sum of the per-group analysed counts.
  warnings.push(
    prm.lambda === null
      ? `Box-Cox λ cannot be estimated for ${what} (fewer than ${Math.max(3, K(ws))} positive values, possibly none, or no spread), so it has no transformed values.`
      : `Box-Cox λ = ${sig(prm.lambda)} for ${what}, estimated by maximum likelihood (y ~ 1) from the positive values in this selection.${prm.atLimit ? ' λ reached the search limit (±10), so Box-Cox fits these values poorly.' : ''}`
  )
}

const transformName = (id: TransformId | undefined) => (id && id !== 'none' ? TRANSFORM_FN[id as Exclude<TransformId, 'none'>] : '')

const MIN_N = (ws: Workspace) => minSummaryN(ws.policy)

/** Whether individual values (the extremes) are withheld for a variable. */
const extremesWithheld = (ws: Workspace, quasiIdentifier: boolean) => quasiIdentifier || !ws.policy.showExtremes

/**
 * The parts of a distribution summary that are safe to return, as one gate used by every tool.
 * - Below the minimum summary n (default max(10, 2k)), only n: with 5 values, the quartiles are three of them and the
 *   mean and SD give the other two; with 6, the median interval and skewness give them all.
 * - All values equal (SD 0): the summary would be every value. It says so, and the value itself is withheld unless
 *   extremes may be returned for the variable.
 * - At least half the values equal (Q1 = Q3): the median and quartiles are withheld (they are those values).
 * - A distribution-free median interval runs between two order statistics; when an end is one of the two lowest or
 *   highest values, the interval is withheld.
 */
function summaryParts(ws: Workspace, xs: number[], quasiIdentifier: boolean) {
  const d = describe(xs)
  const minN = MIN_N(ws)
  const hideExtremes = extremesWithheld(ws, quasiIdentifier)
  if (d.n < minN) return { d, withheld: `withheld: fewer than ${minN} values, from which individual values could be worked out` } as const
  if (d.sd === 0) return { d, withheld: hideExtremes ? 'all values are equal; the value is withheld, because it is every individual value' : `all values are equal (${sig(d.mean)})` } as const
  const x = [...xs].sort((p, q) => p - q)
  const quantilesOk = d.q1 !== d.q3
  // An order-statistic interval whose end is one of the two lowest or highest values gives that value: withheld, with
  // or without --show-extremes.
  const medianCiOk = !!d.medianCi && quantilesOk && d.medianCi.lower > x[1] && d.medianCi.upper < x[x.length - 2]
  return { d, withheld: null, quantilesOk, medianCiOk } as const
}

const QUANTILES_WITHHELD = 'withheld (at least half the values are equal)'
const MEDIAN_CI_WITHHELD = 'withheld (an end of the interval is one of the two lowest or highest values, or the quartiles are withheld)'

/**
 * A distribution summary. With `nShown` false (its count is hidden to protect another count), n and everything that
 * would give it back (the intervals, skewness and the Shapiro–Wilk p) are withheld.
 */
function descriptive(ws: Workspace, xs: number[], quasiIdentifier: boolean, nShown = true) {
  const s = summaryParts(ws, xs, quasiIdentifier)
  const d = s.d
  const N_DEPENDENT = 'withheld (it would give n, which is hidden to protect a small count)'
  if (s.withheld !== null) return { n: nShown ? d.n : SUPPRESSED, summary: s.withheld }
  if (!nShown)
    return {
      n: SUPPRESSED,
      mean: sig(d.mean),
      sd: sig(d.sd),
      meanCi95: N_DEPENDENT,
      median: s.quantilesOk ? sig(d.median) : QUANTILES_WITHHELD,
      medianCi95: N_DEPENDENT,
      q1: s.quantilesOk ? sig(d.q1) : QUANTILES_WITHHELD,
      q3: s.quantilesOk ? sig(d.q3) : QUANTILES_WITHHELD,
      min: quasiIdentifier ? 'withheld (quasi-identifier)' : ws.policy.showExtremes ? sig(d.min) : EXTREMES_WITHHELD,
      max: quasiIdentifier ? 'withheld (quasi-identifier)' : ws.policy.showExtremes ? sig(d.max) : EXTREMES_WITHHELD,
      geometricMean: sig(d.geoMean),
      skewness: N_DEPENDENT,
      shapiroWilkP: N_DEPENDENT
    }
  const extreme = (x: number | null) => (quasiIdentifier ? 'withheld (quasi-identifier)' : ws.policy.showExtremes ? sig(x) : EXTREMES_WITHHELD)
  return {
    n: d.n,
    mean: sig(d.mean),
    sd: sig(d.sd),
    meanCi95: ci(d.meanCi),
    median: s.quantilesOk ? sig(d.median) : QUANTILES_WITHHELD,
    medianCi95: s.medianCiOk ? ci(d.medianCi) : MEDIAN_CI_WITHHELD,
    q1: s.quantilesOk ? sig(d.q1) : QUANTILES_WITHHELD,
    q3: s.quantilesOk ? sig(d.q3) : QUANTILES_WITHHELD,
    // Extremes are individual values: withheld unless the server was started with --show-extremes, and always
    // withheld for quasi-identifiers (age, BMI...).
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

/**
 * The rows of a group by what happened to the variable's value: analysed (with its transformed value), missing,
 * QC-excluded, censored, text, or with no transform. Rows, not counts, so the participants behind each can be counted.
 */
function rowsByKind(sel: SelectionResult, variable: number, rows: number[], f: (x: number) => number | null) {
  const out = { analysed: [] as number[], missing: [] as number[], qcExcluded: [] as number[], censored: [] as number[], text: [] as number[], noTransform: [] as number[] }
  const xs: number[] = []
  for (const row of rows) {
    const o = getObservation(sel.ctx, row, variable)
    if (o.value.k === 'missing') out.missing.push(row)
    else if (o.qcExcludedBy.length) out.qcExcluded.push(row)
    else if (o.value.k === 'censored') out.censored.push(row)
    else if (o.value.k === 'text') out.text.push(row)
    else {
      const t = f(o.value.v)
      if (t === null) out.noTransform.push(row)
      else {
        out.analysed.push(row)
        xs.push(t)
      }
    }
  }
  return { xs, rows: out }
}

type ValueKind = 'missing' | 'qcExcluded' | 'censored' | 'text' | 'noTransform'

/**
 * The kinds of value a variable has anywhere in the dataset version, under the selection's QC policy. A kind it never
 * has is a structural zero: the same for every selection, and public, so it is shown as 0 and treated as known
 * rather than hidden. "No transform" is structural only for transforms that need no estimate (log, square root).
 */
function kindsAnywhere(r: Resolved, varIndex: number, transform?: TransformId): Set<ValueKind> {
  const out = new Set<ValueKind>()
  const f = transform === 'log2' || transform === 'log10' || transform === 'sqrt' ? buildTransform(transform, []) : null
  if (transform && transform !== 'none' && !f) out.add('noTransform')
  for (const row of r.snap.rows) {
    const o = getObservation(r.sel.ctx, row.index, varIndex)
    if (o.value.k === 'missing') out.add('missing')
    else if (o.qcExcludedBy.length) out.add('qcExcluded')
    else if (o.value.k === 'censored') out.add('censored')
    else if (o.value.k === 'text') out.add('text')
    else if (f && f(o.value.v) === null) out.add('noTransform')
  }
  return out
}

/**
 * With several visits, a count of rows can come from fewer participants than rows. The mask passed to protectNested
 * or protectList as `asZero` (see disclosure.ts): undefined with one visit (rows are participants), and otherwise true
 * for each count whose rows come from fewer than k participants, which is then shown as an empty count would be.
 */
function peopleMask(ws: Workspace, r: Resolved, rowLists: number[][]): boolean[] | undefined {
  if (selectedVisits(r).length <= 1) return undefined
  return rowLists.map((rows) => participantsOfRows(r.snap, rows) < K(ws))
}

function measure(r: Resolved, ref: string): VariableInfo {
  const v = resolveVariable(r.snap, ref)
  requireRole(v, 'a measure')
  if (v.kind === 'categorical' || v.kind === 'empty') throw new ToolError(`${v.header} is ${v.kind}, not numeric. Use it as groupBy or in a "oneOf" filter.`)
  return v
}

/**
 * Notes about values left out are decided on the whole dataset version, never on the selection: a note that appeared
 * only when the selection held some (or at least k) such values would say something about a few people, since k
 * values can come from fewer than k participants over several visits.
 */
function censoredNote(v: VariableInfo, warnings: string[], where: string) {
  if (v.counts.censored > 0)
    warnings.push(`${v.header} has censored values in this dataset version (e.g. "<0.5", below a detection limit). Any in this selection are not numbers and were left out, never replaced by their bound (counted in ${where}). Results may be biased upward when many values are censored.`)
}
function noTransformNote(id: TransformId | undefined, what: string, warnings: string[], where: string) {
  if (id && id !== 'none') warnings.push(`Values of ${what} with no ${transformName(id)} transform (e.g. zero or negative under a log) are left out${where ? `; see ${where}` : ''}.`)
}

// ------------------------------------------------------------------ tools

/** Flags counted by a key (category or status), with the distinct participants behind each count. */
function flagTable<F extends { row: number }>(snap: DatasetSnapshot, flags: F[], keys: readonly string[], keyOf: (f: F) => string): { n: number; people: number }[] {
  return keys.map((key) => {
    const mine = flags.filter((f) => keyOf(f) === key)
    return { n: mine.length, people: participantsOfRows(snap, mine.map((f) => f.row)) }
  })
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
  // Every category is listed. Flags span variables and visits, so one participant can have many: each count is shown
  // only when at least k participants are behind it; a category with no flags at all is a structural zero (0).
  const cats = flagTable(snap, snap.flags.filter((f) => f.category), QC_CATEGORIES, (f) => f.category!)
  const catCells = byPeople(ws, cats, false, true, cats.map((x) => x.n === 0))
  const unresolvedMeta = measures.filter((v) => v.meta.unit.status === 'unknown' || v.meta.definition.status === 'unknown').length
  const [review] = flagTable(snap, snap.flags, ['needs_review'], (f) => f.status)
  const needsReview = byPeople(ws, [review], false, false, [review.n === 0])[0]
  const study = getStudyContext(ws.project, latest.id, snap.metadataVersion)
  // The same counts get_cohort_counts gives for the whole version with every visit selected.
  const versionShape = (id: string) => {
    const s = ws.snapshot(id)
    return selectionShape(ws, s, s.rows.map((r) => r.index), s.visits)
  }
  const visitPeople = versionShape(latest.id).visitParticipants
  return {
    project: freeText(ws, ws.project.info.name),
    // The source file is identified by SHA-256 only, as in the analysis log: file names often carry dates or study details.
    datasetVersions: versions.map((v) => ({ version: v.versionNumber, sourceSha256: v.sha256, sheet: v.sheetName, importedAt: v.createdAt.slice(0, 10), rows: versionShape(v.id).rows, participants: count(ws, v.participants), columns: v.columns })),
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
      qcFlaggedObservations: Object.fromEntries(QC_CATEGORIES.map((c, i) => [QC_CATEGORY_LABELS[c], catCells[i]])),
      measuresWithUnknownUnitOrDefinition: unresolvedMeta,
      formattingNeedingCuratorReview: needsReview,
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
      // Dataset-level counts: a kind of value with none is a structural zero, shown as 0.
      values: partition(ws, { ...v.counts }, { fixed: (Object.keys(v.counts) as (keyof typeof v.counts)[]).filter((key) => v.counts[key] === 0) }),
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
  // Every selected visit is listed, even with no rows, so an empty visit looks like one with a few participants.
  const visits = selectedVisits(r)
  // Each visit's participants (one row per participant per visit) come from the selection's shape, as in every tool.
  const visitTotals = shapeOf(ws, r).visitParticipants
  const rowsOf = visits.map((vis) => sel.rows.filter((row) => snap.rows[row].visitId === vis.id))
  // Each visit's rows are one partition: missing + QC-excluded + the included values split by kind and label. Its
  // total is known when the visit's participants are shown, and hidden otherwise. The included, censored and text
  // counts are sums of its parts, shown only when they can be worked out from what is shown anyway.
  // Kinds of value the variable never has in the dataset version are structural zeros: shown as 0 and known.
  const present = kindsAnywhere(r, v.index)
  const byVisit = visits.map((vis, i) => {
    const rows = rowsOf[i]
    const sub = { ...sel, rows }
    const c = countsFor(sub, v.index)
    const nums = numericColumn(sub, v.index)
    const withSummary = v.role === 'measure' && !isCategorical && nums.length >= Math.max(3, k) && participantsOfRows(snap, rows) >= k
    const valueLabels = (kind: 'censored' | 'text') =>
      rows.flatMap((row) => {
        const o = getObservation(sel.ctx, row, v.index)
        return o.value.k === kind && !o.qcExcludedBy.length ? [o.value.raw.trim()] : []
      })
    const cells: { part: 'missing' | 'qcExcluded' | 'numeric' | 'censored' | 'text' | 'category'; label?: string; n: number; fixed?: boolean }[] = [
      { part: 'missing', n: c.missing, fixed: !present.has('missing') },
      { part: 'qcExcluded', n: c.qcExcluded, fixed: !present.has('qcExcluded') }
    ]
    if (reportable) {
      const cats = labelCounts(rows.map((row) => categoryLabel(sub, row, v.index)).filter((l) => !isSpecialGroup(l)), orderedCategories(reportable), OTHER_CATEGORY)
      for (const [label, n] of Object.entries(cats)) cells.push({ part: 'category', label, n })
    } else {
      // The numeric count is protected like the others; when it is hidden, the summary leaves out n.
      cells.push({ part: 'numeric', n: c.numeric })
      const cens = named && named.censored.length ? labelCounts(valueLabels('censored'), named.censored, OTHER_CENSORED) : { '': c.censored }
      for (const [label, n] of Object.entries(cens)) cells.push({ part: 'censored', label: label || undefined, n, fixed: !present.has('censored') })
      const text = named && named.text.length ? labelCounts(valueLabels('text'), named.text, OTHER_TEXT) : { '': c.text }
      for (const [label, n] of Object.entries(text)) cells.push({ part: 'text', label: label || undefined, n, fixed: !present.has('text') })
    }
    const visitShown = visitTotals[i]
    const shown = protectList(
      cells.map((x) => x.n),
      k,
      { totalHidden: !isExact(visitShown), fixed: cells.map((x) => !!x.fixed) }
    )
    const subtotal = (pick: (x: (typeof cells)[number]) => boolean): Cell =>
      partSum(
        cells.map((x) => x.n),
        shown,
        cells.map(pick),
        visitShown,
        k
      )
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
      summary: withSummary ? descriptive(ws, nums, v.quasiIdentifier, isExact(cellOf('numeric'))) : undefined,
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
  // One variable: one observation per participant per visit, so with several visits a count is thresholded on people.
  const flagsAnywhere = qcImpact(snap, snap.rows.map((row) => row.index), [v.index], [...QC_CATEGORIES], sel.ctx.flagIndex)
  const flagShown = byPeople(ws, shownCats.map((c) => ({ n: flags[c].observations, people: flags[c].participants })), visits.length <= 1, true, shownCats.map((c) => flagsAnywhere[c].observations === 0))
  const flagCells = Object.fromEntries(shownCats.map((c, i) => [flags[c].label, flagShown[i]]))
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
  const visits = selectedVisits(r)
  const shape = shapeOf(ws, r)
  // The same rows, unfiltered: the version's rows at the selected visits, and at every visit.
  const atVisits = selectionShape(ws, snap, snap.rows.filter((row) => visits.some((v) => v.id === row.visitId)).map((row) => row.index), visits)
  const everything = selectionShape(ws, snap, snap.rows.map((row) => row.index), snap.visits)
  // The reasons are two fixed buckets: listing each combination of failing conditions would show which combinations
  // occur at all, which says something about the few people behind a rare one. Each bucket is the difference of two
  // row counts, so it is shown only when both of those are.
  const notVisit = sel.excludedRows.filter((e) => e.reason === 'Visit not selected').length
  const noMatch = sel.excludedRows.length - notVisit
  const difference = (n: number, a: Cell, b: Cell) => (isExact(a) && isExact(b) ? count(ws, n) : SUPPRESSED)
  return {
    selection: selectionInfo(ws, r),
    byVisit: visits.map((vis, i) => ({ visit: vis.name, participants: shape.visitParticipants[i] })),
    visitsPerParticipant: shape.visitsPerParticipant,
    excludedRowsByReason: {
      'Visit not selected': difference(notVisit, everything.rows, atVisits.rows),
      'Did not match the filters': difference(noMatch, atVisits.rows, shape.rows)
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
  const basis = transformBasis(ws, input.transform, numericColumn(r.sel, v.index))
  noteTransform(ws, input.transform, basis, warnings, v.header)
  const sc = { ...shapeOf(ws, r), visits: selectedVisits(r).length }
  const groups = groupRows(r, g, input.groupFrom ?? 'same_row', r.sel.rows, warnings)
  const withTransform = !!input.transform && input.transform !== 'none'
  const f = buildTransform(input.transform ?? 'none', basis)
  const partNames: ('analysed' | 'missing' | 'qcExcluded' | 'censored' | 'text' | 'noTransform')[] = ['analysed', 'missing', 'qcExcluded', 'censored', 'text', ...(withTransform ? (['noTransform'] as const) : [])]
  const raw = groups.map((grp) => {
    const kinds = rowsByKind(r.sel, v.index, grp.rows, f)
    const parts = partNames.map((name) => kinds.rows[name])
    const people = participantsOfRows(r.snap, grp.rows)
    // The summary needs at least k values from at least k participants.
    return { grp, xs: kinds.xs, parts, people, withSummary: participantsOfRows(r.snap, kinds.rows.analysed) >= k && kinds.xs.length >= k }
  })
  // One flat partition of the selection's rows: for each group, analysed + missing + QC-excluded + censored + text
  // (+ no transform). A group's observations are its subtotal. A kind of value the variable never has in the dataset
  // version is a structural zero: shown as 0 and known. The analysed count is protected like the others; when it is
  // hidden, the summary leaves out n and everything that would give it back. With several visits, a count from fewer
  // than k participants is treated as empty.
  const present = kindsAnywhere(r, v.index, input.transform)
  const structural = partNames.map((name) => name !== 'analysed' && !present.has(name))
  const masks = raw.map((x) => peopleMask(ws, r, x.parts))
  const prot = protectNested(
    raw.map((x) => x.parts.map((rows) => rows.length)),
    k,
    { totalHidden: !isExact(sc.rows), fixed: raw.map(() => structural), asZero: masks[0] ? (masks as boolean[][]) : undefined }
  )
  // With one visit, a group's participants are its observations. With several, participants per group are protected
  // on their own (they add up to the participants with groupFrom "participant") and hidden wherever the group's
  // observations are.
  const ppl = sc.visits <= 1 ? prot.subtotals : protectList(raw.map((x) => x.people), k, { totalHidden: !isExact(sc.participants), asZero: raw.map((x) => x.people < k) }).map((c, i) => (isExact(prot.subtotals[i]) ? c : isExact(c) ? SUPPRESSED : c))
  const out = raw.map((x, i) => {
    const cells = Object.fromEntries(partNames.map((name, j) => [name, prot.cells[i][j]])) as Record<string, Cell>
    const { analysed, ...notAnalysed } = cells
    return {
      group: x.grp.label,
      participants: ppl[i],
      observations: prot.subtotals[i],
      analysed,
      notAnalysed,
      summary: x.withSummary ? descriptive(ws, x.xs, v.quasiIdentifier, isExact(prot.cells[i][0])) : `suppressed (fewer than ${k} values or participants, possibly none)`
    }
  })
  censoredNote(v, warnings, 'notAnalysed.censored')
  noTransformNote(input.transform, v.header, warnings, 'notAnalysed.noTransform')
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
  const basis = transformBasis(ws, input.transform, numericColumn(r.sel, v.index))
  noteTransform(ws, input.transform, basis, warnings, v.header)
  const f = buildTransform(input.transform ?? 'none', basis)
  // A group is compared only with at least k values from at least k distinct participants.
  const data = groups.map((gr) => {
    const kinds = rowsByKind(r.sel, v.index, gr.rows, f)
    return { label: gr.label, xs: kinds.xs, people: participantsOfRows(r.snap, kinds.rows.analysed) }
  })
  // The same message whether a group is empty or has a few values.
  // Each group needs as many values as a distribution summary, so that its mean, SD and quartiles cannot give its values.
  const minValues = Math.max(3, k, MIN_N(ws))
  const tooSmall = data.filter((d) => d.xs.length < minValues || d.people < k)
  if (tooSmall.length)
    throw new ToolError(`Group(s) ${tooSmall.map((d) => `"${d.label}"`).join(', ')} have fewer than ${minValues} usable values or fewer than ${k} participants (possibly none), so the comparison is suppressed. Choose other groups or broaden the selection.`)
  // Decided on the dataset version, not the selection, so the warnings say nothing about 0 versus a few.
  censoredNote(v, warnings, 'no count here; use summarize')
  noTransformNote(input.transform, v.header, warnings, '')
  const groupSummaries = data.map((d) => {
    const p = summaryParts(ws, d.xs, v.quasiIdentifier)
    const s = p.d
    if (p.withheld !== null) return { group: d.label, n: d.xs.length, summary: p.withheld }
    return { group: d.label, n: d.xs.length, mean: sig(s.mean), sd: sig(s.sd), median: p.quantilesOk ? sig(s.median) : QUANTILES_WITHHELD, iqr: p.quantilesOk ? [sig(s.q1), sig(s.q3)] : QUANTILES_WITHHELD, shapiroWilkP: pval(s.shapiro?.p) }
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
  const bx = transformBasis(ws, input.transformX, numericColumn(r.sel, xv.index))
  const by = transformBasis(ws, input.transformY, numericColumn(r.sel, yv.index))
  const fx = buildTransform(input.transformX ?? 'none', bx)
  const fy = buildTransform(input.transformY ?? 'none', by)
  noteTransform(ws, input.transformX, bx, warnings, `x (${input.x})`)
  noteTransform(ws, input.transformY, by, warnings, `y (${input.y})`)
  const x: number[] = []
  const y: number[] = []
  const rows: number[] = []
  // The rows behind each pair count, so the participants behind it can be counted (as pairedObservations sorts them).
  const byKind = { missingX: [] as number[], missingY: [] as number[], missingBoth: [] as number[], censoredOrText: [] as number[], qcExcluded: [] as number[], noTransform: [] as number[] }
  for (const row of r.sel.rows) {
    const xo = getObservation(r.sel.ctx, row, xv.index)
    const yo = getObservation(r.sel.ctx, row, yv.index)
    const xm = xo.value.k === 'missing'
    const ym = yo.value.k === 'missing'
    if (xm && ym) byKind.missingBoth.push(row)
    else if (xm) byKind.missingX.push(row)
    else if (ym) byKind.missingY.push(row)
    else if (xo.qcExcludedBy.length || yo.qcExcludedBy.length) byKind.qcExcluded.push(row)
    else if (xo.value.k !== 'number' || yo.value.k !== 'number') byKind.censoredOrText.push(row)
    else {
      const a = fx(xo.value.v)
      const b = fy(yo.value.v)
      if (a === null || b === null) byKind.noTransform.push(row)
      else {
        x.push(a)
        y.push(b)
        rows.push(row)
      }
    }
  }
  repeatedWarning(ws, r, rows, warnings)
  const people = participantsOfRows(r.snap, rows)
  // As many pairs as a distribution summary needs: the fit's residuals and intervals describe the points.
  const minPairs = Math.max(3, k, MIN_N(ws))
  if (x.length < minPairs || people < k)
    throw new ToolError(`Fewer than ${minPairs} complete pairs or fewer than ${k} participants with both values (possibly none), so the correlation is suppressed. Broaden the selection.`)
  const withTransform = (input.transformX && input.transformX !== 'none') || (input.transformY && input.transformY !== 'none')
  // The pair counts add up to the selection's rows. The complete count is the n behind the test (its df shows it),
  // so it is never the part hidden. With several visits, a count from fewer than k participants is treated as empty.
  // A pair count that must be 0 in every selection (from the kinds of value each variable has anywhere in the dataset
  // version) is a structural zero: shown as 0 and known.
  const kx = kindsAnywhere(r, xv.index, input.transformX)
  const ky = kindsAnywhere(r, yv.index, input.transformY)
  const structuralPair = (key: string) =>
    key === 'missingX' ? !kx.has('missing') : key === 'missingY' ? !ky.has('missing') : key === 'missingBoth' ? !kx.has('missing') || !ky.has('missing') : key === 'qcExcluded' ? !kx.has('qcExcluded') && !ky.has('qcExcluded') : key === 'censoredOrText' ? !kx.has('censored') && !kx.has('text') && !ky.has('censored') && !ky.has('text') : key === 'noTransform' ? !kx.has('noTransform') && !ky.has('noTransform') : false
  const lists: [string, number[]][] = [['complete', rows], ['missingX', byKind.missingX], ['missingY', byKind.missingY], ['missingBoth', byKind.missingBoth], ['censoredOrText', byKind.censoredOrText], ['qcExcluded', byKind.qcExcluded], ...(withTransform ? [['noTransform', byKind.noTransform] as [string, number[]]] : [])]
  const pairCells = protectList(
    lists.map(([, l]) => l.length),
    k,
    { totalHidden: !isExact(shapeOf(ws, r).rows), fixed: lists.map(([key]) => key === 'complete' || structuralPair(key)), asZero: peopleMask(ws, r, lists.map(([, l]) => l)) }
  )
  const pairs = Object.fromEntries(lists.map(([key], i) => [key, pairCells[i]])) as Record<string, Cell>
  // Decided on the dataset version and the request, not the selection (see censoredNote).
  if (withTransform) warnings.push('Pairs with a value that has no defined transform (e.g. zero under a log) are left out; see pairs.noTransform.')
  if (xv.counts.censored + xv.counts.text + yv.counts.censored + yv.counts.text > 0)
    warnings.push('One or both variables have censored or text values in this dataset version; pairs with such a value are left out (see pairs.censoredOrText).')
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
      // Rows, which with several visits can be fewer participants: thresholded on people then.
      influentialPoints: selectedVisits(r).length <= 1 ? count(ws, fit.influential.length) : participantsOfRows(r.snap, fit.influential.map((p) => rows[p.index])) >= k ? fit.influential.length : SUPPRESSED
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
  const min = Math.max(3, ws.policy.minCellSize, MIN_N(ws))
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
  // Pairwise n overlap, and with the selection's rows they give counts by inclusion and exclusion (rows − n is the
  // rows missing either variable; the difference of two n is rows with one variable and not another). So the n are
  // shown only if no small combination of them and the rows gives a count from 1 to k − 1 (see smallCombination);
  // otherwise none is. With several visits, those counts are rows that can come from a few people, so no n is shown.
  // The diagonal (rows with each variable) is not returned.
  const pooled = selectedVisits(r).length > 1
  const cellN: Cell[][] = m.n.map((row) => row.map((n) => count(ws, n)))
  const shownN: number[] = []
  for (let i = 0; i < vars.length; i++) for (let j = i + 1; j < vars.length; j++) if (isExact(cellN[i][j])) shownN.push(cellN[i][j] as number)
  const rowsShown = shapeOf(ws, r).rows
  const leaks = (pooled && K(ws) > 1) || smallCombination([...shownN, ...(isExact(rowsShown) ? [rowsShown] : [])], K(ws)).found
  const nOut: (Cell | null)[][] = cellN.map((row, i) => row.map((c, j) => (i === j ? null : leaks ? SUPPRESSED : c)))
  for (let i = 0; i < vars.length; i++) for (let j = i + 1; j < vars.length; j++) if (rr[i][j] !== null) top.push({ a: vars[i].key, b: vars[j].key, r: rr[i][j]!, n: nOut[i][j]! })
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
    n: nOut,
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
  // With several visits, a count of rows from fewer than k participants is treated as empty (see disclosure.ts).
  const keptSet = new Set(pin.rows)
  const droppedRows = r.sel.rows.filter((row) => !keptSet.has(row))
  const mask = peopleMask(ws, r, [droppedRows, ...grs.map((gr) => gr.rows)])
  const prot = protectNested([[pin.dropped], grs.map((gr) => gr.rows.length)], k, { totalHidden: !isExact(shapeOf(ws, r).rows), asZero: mask && [[mask[0]], mask.slice(1)] })
  const kept = { completeRows: prot.subtotals[1], droppedRows: prot.cells[0][0] }
  const ns = prot.cells[1]
  // Every variable is listed in a fixed order (counts below k sort as 0). A count is shown only when the number of
  // dropped rows is itself shown; otherwise one variable's count could equal the hidden total.
  // With several visits these are rows, so they are thresholded on the participants behind them: from fewer than k
  // they count (and sort) as none.
  const blockerPeople = pin.blockers.map((b) => {
    if (!mask) return Infinity
    const v = vars.find((x) => x.key === b.key)!
    return participantsOfRows(
      r.snap,
      r.sel.rows.filter((row) => {
        const o = getObservation(r.sel.ctx, row, v.index)
        return !(o.value.k === 'number' && o.qcExcludedBy.length === 0)
      })
    )
  })
  const blockerCount = (i: number) => (blockerPeople[i] >= k ? pin.blockers[i].count : 0)
  const blockers = pin.blockers
    .map((b, i) => ({ ...b, i }))
    .sort((a, b) => sortKey(ws, blockerCount(b.i)) - sortKey(ws, blockerCount(a.i)) || a.i - b.i)
    .slice(0, 10)
    .map((b) => {
      // A variable that is never missing or unusable in the dataset version is a structural zero.
      if (kindsAnywhere(r, vars.find((x) => x.key === b.key)!.index).size === 0) return { key: b.key, count: 0 as Cell }
      return { key: b.key, count: !isExact(kept.droppedRows) ? SUPPRESSED : !mask ? count(ws, b.count) : blockerPeople[b.i] >= k ? b.count : SUPPRESSED }
    })
  // The counts overlap each other and the dropped rows (a row can miss several variables): if a small combination of
  // them with the rows, complete and dropped rows gives a count from 1 to k − 1, none of them is shown.
  const rowsShown = shapeOf(ws, r).rows
  const known = [rowsShown, kept.completeRows, kept.droppedRows, ...blockers.map((b) => b.count)].filter(isExact)
  if (smallCombination(known, k).found) for (const b of blockers) if (b.count !== 0) b.count = SUPPRESSED
  const gap = gapSuggestion(r.sel, vars, pin)
  const base = {
    exploratory: 'PCA on standardised variables (correlation matrix, like R prcomp(scale. = TRUE)). Complete cases only; nothing is imputed.',
    selection: selectionInfo(ws, r),
    completeRows: kept.completeRows,
    droppedRows: kept.droppedRows,
    mostMissingVariables: blockers,
    // Offered only when it gains at least k rows, so its presence says nothing about a few dropped rows.
    suggestion:
      // Not offered with several visits: the rows it would gain could be fewer participants.
      gap && !mask && gap.rows - pin.rows.length >= k && isExact(kept.completeRows)
        ? `Dropping the ${gap.removed} variable(s) with gaps in more than 10% of rows would keep ${count(ws, gap.rows)} complete rows instead of ${kept.completeRows}: ${gap.keep.map((v) => v.key).join(', ')}`
        : null
  }
  if (isExact(kept.completeRows) && isExact(kept.droppedRows) && pin.dropped > pin.rows.length)
    warnings.push(`Complete-case analysis kept only ${kept.completeRows} of the selection's rows (${kept.droppedRows} dropped); results describe that subset, which may not be representative.`)
  // Checked before anything else can fail, so an empty and a small complete set give the same answer.
  const minRows = Math.max(k, MIN_N(ws))
  if (keptPeople < k || pin.rows.length < minRows) return { ...base, error: `Fewer than ${minRows} complete rows or ${k} participants (possibly none); PCA suppressed.`, warnings }
  if (!result || plot.error) return { ...base, error: plot.error ?? 'PCA could not be computed.', warnings }
  repeatedWarning(ws, r, pin.rows, warnings)
  const comps = Math.min(input.components ?? 3, result.k)
  let groupMeans: unknown
  if (g) {
    groupRows(r, g, input.groupFrom ?? 'same_row', pin.rows, warnings)
    const idx = new Map(pin.rows.map((row, i) => [row, i]))
    // Scores are centred, so sum(n × mean) = 0 over groups: a group whose size is hidden must not show its means,
    // or its size could be solved for. Rows from pooled visits can be few people: suppress on participants too.
    // A group's mean scores are a summary of its rows: they need the minimum summary n.
    const shownMeans = grs.map((gr, gi) => isExact(ns[gi]) && gr.rows.length >= Math.max(k, MIN_N(ws)) && participantsOfRows(r.snap, gr.rows) >= k)
    // For the same reason, a single group with means withheld could have them worked out from the others
    // (mean = −sum(other n × mean) / n): then the means of the smallest group shown are withheld as well.
    if (shownMeans.filter((x) => !x).length === 1 && shownMeans.some(Boolean)) {
      let j = -1
      shownMeans.forEach((ok, gi) => {
        if (ok && (j < 0 || grs[gi].rows.length < grs[j].rows.length)) j = gi
      })
      shownMeans[j] = false
    }
    groupMeans = grs.map((gr, gi) => {
      if (!shownMeans[gi]) return { group: gr.label, n: ns[gi], meanScores: 'suppressed' }
      const n = gr.rows.length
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
  // As for any distribution summary: with fewer pairs, the changes could be worked out from their summary.
  const minPairs = Math.max(3, k, MIN_N(ws))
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
  const basis = transformBasis(ws, input.transform, numericColumn(r.sel, v.index))
  const f = buildTransform(input.transform ?? 'none', basis)
  noteTransform(ws, input.transform, basis, warnings, input.variable)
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
  // The participants P split into: seen only at "from", only at "to", and at both. Those counts are the selection's
  // attendance patterns, shown exactly as get_cohort_counts shows them for the same selection (see selectionShape):
  // all exact when each is at least k, otherwise all suppressed. Those seen at both split into not usable, no
  // transform and each group's pairs, protected as a partition whose total is known when the patterns are shown.
  // A group's pair count is the n behind its statistics, so it is never the part hidden.
  const shape = shapeOf(ws, r)
  const oneParts = [skipped.onlyFrom, skipped.onlyTo]
  const bothParts = [skipped.notUsable, ...(withTransform ? [skipped.noTransform] : []), ...sizes]
  const bothFixed = [false, ...(withTransform ? [false] : []), ...withStats]
  const one: Cell[] = oneParts.map((n) => (shape.clean ? n : isExact(shape.participants) ? SUPPRESSED : primary(n, k)))
  const both = protectList(bothParts, k, { fixed: bothFixed, totalHidden: !shape.clean })
  const offset = withTransform ? 2 : 1
  const out = groups.map((gr, gi) => {
    const ps = gr.rows.map((row) => pairByRow.get(row)!)
    if (!withStats[gi]) return { group: gr.label, participants: both[offset + gi], change: `suppressed (fewer than ${minPairs} participants with both visits, possibly none)` }
    const dp = summaryParts(ws, ps.map((p) => p.b - p.a), v.quasiIdentifier)
    const ap = summaryParts(ws, ps.map((p) => p.a), v.quasiIdentifier)
    const bp = summaryParts(ws, ps.map((p) => p.b), v.quasiIdentifier)
    const d = dp.d
    // A centre is withheld where the summary gate withholds that visit's summary (all values equal).
    const centre = (x: typeof ap, what: 'mean' | 'median') => (x.withheld !== null ? x.withheld : what === 'median' && !x.quantilesOk ? QUANTILES_WITHHELD : sig(x.d[what]))
    // increased + decreased + unchanged = the group's participants, which are shown.
    const dir = partition(ws, { increased: ps.filter((p) => p.b > p.a).length, decreased: ps.filter((p) => p.b < p.a).length, unchanged: ps.filter((p) => p.b === p.a).length })
    return {
      group: gr.label,
      participants: ps.length,
      fromMean: centre(ap, 'mean'),
      toMean: centre(bp, 'mean'),
      fromMedian: centre(ap, 'median'),
      toMedian: centre(bp, 'median'),
      change:
        dp.withheld !== null
          ? dp.withheld
          : { meanChange: sig(d.mean), meanChangeCi95: ci(d.meanCi), sdChange: sig(d.sd), medianChange: dp.quantilesOk ? sig(d.median) : QUANTILES_WITHHELD, medianChangeCi95: dp.medianCiOk ? ci(d.medianCi) : MEDIAN_CI_WITHHELD },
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
    selection: selectionInfo(ws, r),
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

/**
 * Counts of observations that can come from fewer participants than observations (several variables, or several
 * visits). Each is shown only when at least k participants contribute; otherwise it is "suppressed", exactly as it
 * would be with no participant at all. When one participant contributes at most one observation (one variable at one
 * visit), the count is the participants and is protected as a partition instead. With `complement`, if exactly one
 * count in the list is hidden, the smallest one shown is hidden as well, so that a total elsewhere cannot give it back.
 */
function byPeople(ws: Workspace, items: { n: number; people: number }[], onePerParticipant: boolean, complement: boolean, structural: boolean[] = []): Cell[] {
  const k = K(ws)
  // A structural zero (none anywhere in the dataset version) is public: shown as 0, never hidden or used as a complement.
  if (onePerParticipant) return complement ? protectList(items.map((x) => x.n), k, { totalHidden: true, fixed: structural }) : items.map((x, i) => (structural[i] ? 0 : count(ws, x.n)))
  const out: Cell[] = items.map((x, i) => (structural[i] ? 0 : k > 1 && x.people < k ? SUPPRESSED : x.n))
  if (complement && out.filter((c) => !isExact(c)).length === 1) {
    let j = -1
    out.forEach((c, i) => {
      if (isExact(c) && !structural[i] && (j < 0 || items[i].n < items[j].n)) j = i
    })
    if (j >= 0) out[j] = SUPPRESSED
  }
  return out
}

/** Observations of some variables in some rows that satisfy `test`, and the participants they come from. */
function obsAndPeople(snap: DatasetSnapshot, rows: number[], test: (row: number) => boolean) {
  const people = new Set<string>()
  let n = 0
  for (const row of rows)
    if (test(row)) {
      n++
      people.add(snap.rows[row].participantId)
    }
  return { n, people: people.size }
}

export function qcOverview(ws: Workspace, input: SelectionInput & { variables?: string[] }) {
  const r = resolveSelection(ws, input)
  const { snap, sel } = r
  const vars = input.variables?.length ? input.variables.map((ref) => resolveVariable(snap, ref)) : snap.variables.filter((v) => v.role === 'measure')
  const impact = qcImpact(snap, sel.rows, vars.map((v) => v.index), [...QC_CATEGORIES], sel.ctx.flagIndex)
  const singleVisit = selectedVisits(r).length <= 1
  const flaggedRows = new Set(snap.flags.filter((f) => f.category && f.status !== 'curator_rejected').map((f) => `${f.row}:${f.variable}`))
  // Sorted with counts below k treated as 0, so the order says nothing about them.
  const top = vars
    .map((v, i) => {
      const obs = (test: (o: ReturnType<typeof getObservation>) => boolean) => obsAndPeople(snap, sel.rows, (row) => test(getObservation(sel.ctx, row, v.index)))
      const flagged = obsAndPeople(snap, sel.rows, (row) => flaggedRows.has(`${row}:${v.index}`))
      const missing = obs((o) => o.value.k === 'missing')
      const qcExcluded = obs((o) => o.value.k !== 'missing' && o.qcExcludedBy.length > 0)
      const censored = obs((o) => o.value.k === 'censored' && !o.qcExcludedBy.length)
      const text = obs((o) => o.value.k === 'text' && !o.qcExcludedBy.length)
      const kinds = kindsAnywhere(r, v.index)
      const flaggedAnywhere = snap.rows.some((row) => flaggedRows.has(`${row.index}:${v.index}`))
      const structural = { flagged: !flaggedAnywhere, missing: !kinds.has('missing'), qcExcluded: !kinds.has('qcExcluded'), censored: !kinds.has('censored'), text: !kinds.has('text') }
      return { i, key: v.key, header: v.header, flagged, missing, censored, text, qcExcluded, structural }
    })
    .sort((a, b) => sortKey(ws, b.flagged.people) - sortKey(ws, a.flagged.people) || sortKey(ws, b.missing.people) - sortKey(ws, a.missing.people) || a.i - b.i)
    .slice(0, 20)
  // Each column counts observations of one variable: one per participant with one visit, possibly several with more.
  // Flagged and QC-excluded counts add up, over the variables, to totals that the categories below come close to,
  // so a lone hidden count in those columns is protected by hiding another.
  // A kind of value a variable never has in the dataset version is a structural zero, shown as 0.
  type Kind = 'flagged' | 'missing' | 'qcExcluded' | 'censored' | 'text'
  const col = (kind: Kind, complement: boolean) => byPeople(ws, top.map((x) => x[kind]), singleVisit, complement, top.map((x) => x.structural[kind]))
  const flaggedCol = col('flagged', true)
  const excludedCol = col('qcExcluded', true)
  const missingCol = col('missing', false)
  const censoredCol = col('censored', false)
  const textCol = col('text', false)
  const perVar = top.map((x, j) => ({ key: x.key, header: x.header, flagged: flaggedCol[j], missing: missingCol[j], censored: censoredCol[j], text: textCol[j], qcExcluded: excludedCol[j] }))
  // Flags of the whole dataset version by status: thresholded on the participants behind them, zeros structural.
  const statuses = flagTable(snap, snap.flags.filter((f) => f.category), FLAG_STATUSES, (f) => f.status)
  const statusCells = byPeople(ws, statuses, false, true, statuses.map((x) => x.n === 0))
  // A category's observations span variables (and visits), so one participant can contribute many: they are shown
  // only when at least k participants contribute, and otherwise look exactly as they would for none.
  // A category with no flags on these variables anywhere in the dataset version is a structural zero.
  const cats = Object.entries(impact)
  const anywhere = qcImpact(snap, snap.rows.map((row) => row.index), vars.map((v) => v.index), [...QC_CATEGORIES], sel.ctx.flagIndex)
  const catStructural = cats.map(([cat]) => anywhere[cat].observations === 0)
  const obsCells = byPeople(ws, cats.map(([, x]) => ({ n: x.observations, people: x.participants })), false, true, catStructural)
  return {
    selection: selectionInfo(ws, r),
    policy: `Excluded categories: ${r.spec.qc.exclude.map((c) => QC_CATEGORY_LABELS[c]).join(', ') || 'none'}. Flagged values in other categories are included in analyses.`,
    byCategory: Object.fromEntries(
      cats.map(([cat, x], i) => [x.label, { observations: obsCells[i], participants: catStructural[i] ? 0 : count(ws, x.participants), excludedNow: r.spec.qc.exclude.includes(cat as QcCategory) }])
    ),
    flagStatus: Object.fromEntries(FLAG_STATUSES.map((st, i) => [st, statusCells[i]])),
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
