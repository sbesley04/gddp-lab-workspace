// The participant table of a paper ("Table 1"): one column per group plus all participants, one block per variable.
// Each participant must count once, so a selection with repeated visits is refused rather than counted twice.
// Missing, censored, non-numeric and QC-excluded values are counted in their own lines, never imputed. No p-values:
// testing baseline differences is a decision for the analysis plan, not a default.

import type { DatasetSnapshot, SelectionSpec, VariableInfo } from './types'
import { computeSelection, describeFilter, getObservation } from './selection'
import { categoryLabel, MISSING_GROUP, orderedCategories } from './chartData'
import { CENSORING_BIAS_THRESHOLD, censoringOf } from './censoring'
import { summarizeNumbers } from './stats'
import { repeatInfo, visitsOfRows } from './independence'
import { label } from './labels'
import { oneLine } from './figureText'
import { countPercent, decimalsFor, listText, num } from './reportFormat'

export type SummaryStyle = 'mean' | 'median' | 'both'

export interface SummaryTableSpec {
  selection: SelectionSpec
  groupKey: string | null
  variableKeys: string[]
  style: SummaryStyle
}

export interface SummaryRow {
  label: string
  /** 0 for a variable, 1 for a category or a count of values left out. */
  level: 0 | 1
  cells: string[]
}

export interface SummaryTable {
  title: string
  columns: { label: string; n: number }[]
  rows: SummaryRow[]
  notes: string[]
  variables: VariableInfo[]
  /** Keys of the variables summarised as quantities, which need a unit. */
  quantities: string[]
  /** Smallest count above zero in a category cell, for the small-numbers check. */
  smallestCount: number | null
  /** Why no table was made, or null. */
  problem: string | null
}

const unitSuffix = (v: VariableInfo) => (v.meta.unit.value ? `, ${v.meta.unit.value}` : '')

/** Text categories, and numbers with at most two distinct values (codes such as 0/1), are counted; the rest summarised. */
export function isCounted(v: VariableInfo, values: string[]): boolean {
  if (v.kind === 'categorical') return true
  return v.kind === 'numeric' && new Set(values).size <= 2
}

export function summaryTable(snapshot: DatasetSnapshot, spec: SummaryTableSpec): SummaryTable {
  const byKey = new Map(snapshot.variables.map((v) => [v.key, v]))
  const group = spec.groupKey ? byKey.get(spec.groupKey) ?? null : null
  const vars = [...new Set(spec.variableKeys)].map((k) => byKey.get(k)).filter((v): v is VariableInfo => !!v && v !== group)
  const sel = computeSelection(snapshot, spec.selection)
  const visits = visitsOfRows(snapshot, sel.rows)
  const empty: SummaryTable = { title: 'Participant characteristics', columns: [], rows: [], notes: [], variables: [...vars, ...(group ? [group] : [])], quantities: [], smallestCount: null, problem: null }
  if (!sel.rows.length) return { ...empty, problem: 'No row matches this selection.' }
  const rep = repeatInfo(snapshot, sel.rows)
  if (rep.repeated) return { ...empty, problem: `${rep.repeatedParticipants} of ${rep.participants} participants have more than one visit in this selection, so they would be counted twice. Choose one visit.` }
  if (!vars.length) return { ...empty, problem: 'Choose at least one variable.' }

  const groupOf = new Map(sel.rows.map((r) => [r, categoryLabel(sel, r, group?.index ?? null)]))
  const labels = group ? orderedCategories(groupOf.values()) : []
  const sets: { label: string; rows: number[] }[] = [
    ...labels.map((l) => ({ label: l === MISSING_GROUP ? `${label(group!)} missing` : l, rows: sel.rows.filter((r) => groupOf.get(r) === l) })),
    { label: 'All', rows: sel.rows }
  ]
  const rows: SummaryRow[] = []
  let smallest: number | null = null
  const count = (n: number) => {
    if (n > 0 && (smallest === null || n < smallest)) smallest = n
    return n
  }
  const biased: string[] = []
  const quantities: string[] = []
  let counted = false
  let means = false
  let medians = false

  for (const v of vars) {
    const cols = sets.map((s) => {
      const obs = s.rows.map((r) => getObservation(sel.ctx, r, v.index))
      const usable = obs.filter((o) => o.value.k !== 'missing' && !o.qcExcludedBy.length)
      return {
        missing: obs.filter((o) => o.value.k === 'missing').length,
        qc: obs.filter((o) => o.value.k !== 'missing' && o.qcExcludedBy.length).length,
        numbers: usable.flatMap((o) => (o.value.k === 'number' ? [o.value.v] : [])),
        texts: usable.flatMap((o) => (o.value.k === 'missing' ? [] : [o.value.raw.trim()])),
        nonNumeric: usable.filter((o) => o.value.k === 'text').length,
        cens: censoringOf(usable.map((o) => o.value))
      }
    })
    const all = cols[cols.length - 1]
    const extra = (name: string, pick: (c: (typeof cols)[number]) => number) => {
      if (pick(all) > 0) rows.push({ label: name, level: 1, cells: cols.map((c) => String(pick(c))) })
    }
    if (isCounted(v, all.texts)) {
      counted = true
      rows.push({ label: `${label(v)}, n (%)`, level: 0, cells: cols.map(() => '') })
      for (const cat of orderedCategories(all.texts)) rows.push({ label: cat, level: 1, cells: cols.map((c) => countPercent(count(c.texts.filter((t) => t === cat).length), c.texts.length)) })
    } else {
      if (cols.some((c) => c.cens.biased)) biased.push(oneLine(label(v)))
      quantities.push(v.key)
      const style = spec.style
      const stats = cols.map((c) => summarizeNumbers(c.numbers))
      const d = decimalsFor(stats[stats.length - 1].sd)
      const mean = stats.map((s) => (s.n ? `${num(s.mean, d)} (${num(s.sd, d)})` : '—'))
      const median = stats.map((s) => (s.n ? `${num(s.median, d)} [${num(s.q1, d)}, ${num(s.q3, d)}]` : '—'))
      if (style !== 'median') {
        means = true
        rows.push({ label: `${label(v)}${unitSuffix(v)}, mean (SD)`, level: 0, cells: mean })
      }
      if (style !== 'mean') {
        medians = true
        rows.push({ label: `${label(v)}${unitSuffix(v)}, median [IQR]`, level: 0, cells: median })
      }
      if (all.cens.censored) rows.push({ label: 'Below or above a limit, left out', level: 1, cells: cols.map((c) => countPercent(c.cens.censored, c.cens.numeric + c.cens.censored)) })
      extra('Not numeric, left out', (c) => c.nonNumeric)
    }
    extra('Missing', (c) => c.missing)
    extra('Excluded for quality control', (c) => c.qc)
  }

  const notes = [
    `${visits.length === 1 ? `Data are from ${visits[0].name}. ` : ''}Values are ${listText([means ? 'mean (SD)' : null, medians ? 'median [interquartile range]' : null, counted ? 'n (%)' : null].filter((x): x is string => !!x))}.${counted ? ' Percentages are of participants with a recorded value.' : ''}`,
    ...(spec.selection.filter.children.length ? [`Included: ${describeFilter(sel.ctx, spec.selection.filter)}.`] : []),
    ...(biased.length ? [`More than ${Math.round(CENSORING_BIAS_THRESHOLD * 100)}% of the values of ${listText(biased)} in at least one column are below or above a limit and left out, so the mean and the median of the rest are biased.`] : [])
  ]
  return {
    ...empty,
    title: oneLine(`Participant characteristics${group ? ` by ${label(group)}` : ''}`),
    columns: sets.map((s) => ({ label: oneLine(s.label), n: s.rows.length })),
    quantities, rows: rows.map((r) => ({ ...r, label: oneLine(r.label) })), notes: notes.map(oneLine), smallestCount: smallest
  }
}

/** Rows for a CSV file or a pasted table. */
export function summaryTableRows(t: SummaryTable): string[][] {
  return [['', ...t.columns.map((c) => `${c.label} (n = ${c.n})`)], ...t.rows.map((r) => [`${r.level ? '  ' : ''}${r.label}`, ...r.cells])]
}
