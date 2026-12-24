// Legend profiles: a lab's formatting decisions (this colour is a sample QC warning; that one means nothing) saved as a
// small file and applied to another project or import. A profile holds format keys, interpretations and decisions
// only: no values, no participant IDs, no workbook text and no curator reasons. Its contents are data: they are
// validated field by field and can only ever propose decisions a curator could have recorded by hand.

export const LEGEND_PROFILE_SCHEMA = 'bari-legend-profile/1'
export const MAX_PROFILE_BYTES = 1024 * 1024
const MAX_DECISIONS = 2000
const MAX_NAME = 120

export type ProfileQcKind = 'qc_sample' | 'qc_target' | 'qc_both'
const QC_KINDS: readonly string[] = ['qc_sample', 'qc_target', 'qc_both']

export interface ProfileDecision {
  formatKey: string
  kind: string
  status: string
  decision: 'confirm' | 'reject'
  asKind?: ProfileQcKind
}

export interface LegendProfile {
  schema: typeof LEGEND_PROFILE_SCHEMA
  name: string
  createdAt: string
  decisions: ProfileDecision[]
}

/** One group of cells as the curation layer reports it, with the decision currently in force (if any). */
export interface ProfileGroup {
  groupKey: string
  formatKey: string
  kind: string
  status: string
  count: number
  decision: { decision: string; asKind?: string } | null
}

export class LegendProfileError extends Error {}

export const groupKeyOf = (d: { formatKey: string; kind: string; status: string }) => `${d.formatKey}|${d.kind}|${d.status}`

/** The decisions in force for a dataset version, as a profile. Withdrawn decisions are not decisions. */
export function buildLegendProfile(name: string, groups: ProfileGroup[], createdAt: string): LegendProfile {
  const clean = name.replace(/\s+/g, ' ').trim()
  if (!clean) throw new LegendProfileError('Give the profile a name, e.g. the lab or the workbook template it describes.')
  if (clean.length > MAX_NAME) throw new LegendProfileError(`Keep the profile name under ${MAX_NAME} characters.`)
  const decisions: ProfileDecision[] = []
  for (const g of groups) {
    const d = g.decision
    if (!d || (d.decision !== 'confirm' && d.decision !== 'reject')) continue
    decisions.push({ formatKey: g.formatKey, kind: g.kind, status: g.status, decision: d.decision, ...(d.decision === 'confirm' && d.asKind && QC_KINDS.includes(d.asKind) ? { asKind: d.asKind as ProfileQcKind } : {}) })
  }
  if (!decisions.length) throw new LegendProfileError('This version has no formatting decisions to save. Confirm or reject colours under Formatting & QC first.')
  decisions.sort((a, b) => groupKeyOf(a).localeCompare(groupKeyOf(b)))
  return { schema: LEGEND_PROFILE_SCHEMA, name: clean, createdAt, decisions }
}

const isString = (x: unknown, max: number): x is string => typeof x === 'string' && x.length > 0 && x.length <= max

/** Reads a profile file strictly: anything unexpected is refused, never guessed. */
export function parseLegendProfile(text: string): LegendProfile {
  let raw: unknown
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch {
    throw new LegendProfileError('This file is not a legend profile (it is not valid JSON).')
  }
  const o = raw as Record<string, unknown>
  if (!o || typeof o !== 'object' || o.schema !== LEGEND_PROFILE_SCHEMA) throw new LegendProfileError(`This file is not a legend profile (expected schema "${LEGEND_PROFILE_SCHEMA}").`)
  if (!isString(o.name, MAX_NAME)) throw new LegendProfileError('The profile has no valid name.')
  if (!Array.isArray(o.decisions) || o.decisions.length === 0) throw new LegendProfileError('The profile holds no decisions.')
  if (o.decisions.length > MAX_DECISIONS) throw new LegendProfileError(`The profile holds more than ${MAX_DECISIONS} decisions.`)
  const seen = new Set<string>()
  const decisions = o.decisions.map((d, i): ProfileDecision => {
    const x = d as Record<string, unknown>
    const where = `Decision ${i + 1}`
    if (!x || typeof x !== 'object') throw new LegendProfileError(`${where} is not an object.`)
    if (!isString(x.formatKey, 200) || !/^(fill|font|border):/.test(x.formatKey)) throw new LegendProfileError(`${where} has no valid format key.`)
    if (!isString(x.kind, 60) || !/^[a-z_]+$/.test(x.kind)) throw new LegendProfileError(`${where} has no valid interpretation.`)
    if (!isString(x.status, 60) || !/^[a-z_]+$/.test(x.status)) throw new LegendProfileError(`${where} has no valid status.`)
    if (x.decision !== 'confirm' && x.decision !== 'reject') throw new LegendProfileError(`${where} must be "confirm" or "reject".`)
    if (x.asKind !== undefined && (x.decision !== 'confirm' || typeof x.asKind !== 'string' || !QC_KINDS.includes(x.asKind))) throw new LegendProfileError(`${where} confirms as an unknown QC category.`)
    const out: ProfileDecision = { formatKey: x.formatKey, kind: x.kind, status: x.status, decision: x.decision, ...(x.asKind ? { asKind: x.asKind as ProfileQcKind } : {}) }
    const key = groupKeyOf(out)
    if (seen.has(key)) throw new LegendProfileError(`${where} repeats a colour already in the profile.`)
    seen.add(key)
    return out
  })
  return { schema: LEGEND_PROFILE_SCHEMA, name: o.name.trim(), createdAt: typeof o.createdAt === 'string' ? o.createdAt.slice(0, 40) : '', decisions }
}

export type ProfileOutcome =
  /** The version has this group and no decision on it: the profile's decision would be recorded. */
  | 'apply'
  /** The same decision is already in force. */
  | 'same'
  /** A curator decided this group differently; their decision is kept. */
  | 'kept'
  /** The version has no cells with this colour read this way. */
  | 'absent'

export interface ProfilePlanItem {
  decision: ProfileDecision
  outcome: ProfileOutcome
  /** Cells in the group, when the version has it. */
  cells: number
  current: { decision: string; asKind?: string } | null
}

export interface ProfilePlan {
  name: string
  items: ProfilePlanItem[]
  counts: Record<ProfileOutcome, number>
  /** Groups the version has that the profile says nothing about: left for review. */
  undecided: number
}

const sameDecision = (a: { decision: string; asKind?: string }, b: ProfileDecision) => a.decision === b.decision && (a.decision !== 'confirm' || (a.asKind ?? null) === (b.asKind ?? null))

/**
 * What applying the profile would do. Only an exact match (format key, interpretation and status) is decided, so a
 * colour this workbook's legend reads differently is never decided by a profile made for another legend.
 */
export function planLegendProfile(profile: LegendProfile, groups: ProfileGroup[]): ProfilePlan {
  const byKey = new Map(groups.map((g) => [g.groupKey, g]))
  const items = profile.decisions.map((d): ProfilePlanItem => {
    const g = byKey.get(groupKeyOf(d))
    if (!g) return { decision: d, outcome: 'absent', cells: 0, current: null }
    // cell_source groups can only be confirmed as a source, never as a QC category.
    // Unresolved font colours are shown in the inspector only and are never decided, by hand or by a profile.
    const fits = g.kind !== 'unresolved_font' && (d.decision === 'reject' || (g.kind === 'cell_source' ? !d.asKind : true))
    const outcome: ProfileOutcome = !fits ? 'absent' : !g.decision ? 'apply' : sameDecision(g.decision, d) ? 'same' : 'kept'
    return { decision: d, outcome, cells: g.count, current: g.decision }
  })
  const counts: Record<ProfileOutcome, number> = { apply: 0, same: 0, kept: 0, absent: 0 }
  for (const i of items) counts[i.outcome]++
  const covered = new Set(profile.decisions.map(groupKeyOf))
  const undecided = groups.filter((g) => !g.decision && !covered.has(g.groupKey) && g.kind !== 'unresolved_font').length
  return { name: profile.name, items, counts, undecided }
}

/** The reason recorded with each decision a profile writes. */
export function profileReason(name: string, sha256: string): string {
  return `From legend profile "${name}" (file SHA-256 ${sha256.slice(0, 12)})`
}
