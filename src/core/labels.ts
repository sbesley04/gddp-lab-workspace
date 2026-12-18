// Display labels shared by the renderer and by exports written in the main process, so a chart's titles read the same everywhere.
import type { QcCategory, VariableInfo } from './types'
import { QC_CATEGORY_LABELS } from './types'

export const label = (v: VariableInfo) => v.meta.displayLabel.value ?? v.header

export function unitText(v: VariableInfo): string {
  const u = v.meta.unit
  if (!u.value) return 'unit unknown'
  return u.status === 'confirmed' ? u.value : `${u.value}, ${u.status}`
}

export function axisTitle(v: VariableInfo): string {
  return `${label(v)} (${unitText(v)})`
}

export function qcPolicyText(qc: QcCategory[]): string {
  const other = qc.filter((c) => c !== 'curator_exclusion')
  const base = other.length === 0 ? 'Flagged included' : `Excluding ${other.map((c) => QC_CATEGORY_LABELS[c]).join(', ')}`
  return qc.includes('curator_exclusion') ? base : `${base} · curator exclusions ignored`
}
