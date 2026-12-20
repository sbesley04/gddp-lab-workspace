// Materialises an immutable dataset version plus curation "as of" a metadata version into a DatasetSnapshot.
import type {
  Alias,
  Annotation,
  CellFlag,
  CellValue,
  DatasetSnapshot,
  InterpretationKind,
  InterpretationStatus,
  MetaField,
  MetaFieldName,
  QcCategory,
  VariableInfo,
  VariableMeta
} from '@core/types'
import { META_FIELDS } from '@core/types'
import { DICTIONARY_PROVENANCE, DICTIONARY_REASON_RE } from '@core/redcapDictionary'
import type { Segment } from '@importer/model'
import type { Project } from './project'

export interface DatasetVersionSummary {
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

export function listVersions(project: Project): DatasetVersionSummary[] {
  return project.db
    .all<any>(
      `SELECT dv.id, dv.version_number, dv.sheet_name, dv.created_at, dv.import_report_json, sf.original_name, sf.sha256, sf.kind
       FROM dataset_version dv JOIN source_file sf ON sf.id = dv.source_file_id ORDER BY dv.version_number DESC`
    )
    .map((r) => {
      const rep = JSON.parse(r.import_report_json)
      return {
        id: r.id,
        versionNumber: r.version_number,
        sourceFileName: r.original_name,
        sha256: r.sha256,
        sheetName: r.sheet_name,
        createdAt: r.created_at,
        rows: rep.summary.dataRows,
        columns: rep.summary.columns,
        participants: rep.summary.participants,
        events: rep.summary.events,
        sourceKind: r.kind
      }
    })
}

interface RevisionRow {
  id: number
  dataset_version_id: string
  kind: string
  target: string
  field: string | null
  value_json: string | null
  status: string | null
  author_label: string | null
  reason: string | null
  created_at: string
}

export function revisionsAsOf(project: Project, datasetVersionId: string, asOf: number): RevisionRow[] {
  return project.db.all<RevisionRow>('SELECT * FROM revision WHERE dataset_version_id = ? AND id <= ? ORDER BY id', datasetVersionId, asOf)
}

const CARRIED_RE = /^Carried over from dataset v\d+ \(revision #(\d+)\) into v\d+$/
const DICTIONARY_AUDIT_WINDOW_MS = 60_000

/**
 * Which of these revisions a REDCap data dictionary import wrote, rather than a person. The revision table has no
 * column for this, and adding one would need a migration, so a revision counts as a dictionary value only when all
 * of these hold (projects from before this rule are recognised the same way):
 * - its reason is exactly the one applyDictionary writes, naming the first 12 hex digits of the file's SHA-256;
 * - the audit log has a `metadata.import_dictionary` entry for the same dataset version, with a checksum that starts
 *   with those digits, the same author label, and a time within a minute of the revision.
 * A curator could type that reason by hand, but not also produce the matching audit entry, so a curator's own value is
 * never taken for a dictionary value. A revision carried over to a later dataset version is a dictionary value when
 * the revision it names is one, with the same kind, target, field, value and status.
 */
export function dictionaryRevisionIds(project: Project, revs: RevisionRow[]): Set<number> {
  const out = new Set<number>()
  const candidates = revs.filter((r) => (r.kind === 'variable_meta' || r.kind === 'quasi_identifier') && r.author_label !== 'Importer' && r.reason && (DICTIONARY_REASON_RE.test(r.reason) || CARRIED_RE.test(r.reason)))
  if (!candidates.length) return out
  const audits = project.db
    .all<{ at: string; detail_json: string; author_label: string | null }>("SELECT at, detail_json, author_label FROM audit_log WHERE action = 'metadata.import_dictionary'")
    .map((a) => {
      let d: { datasetVersionId?: unknown; sha256?: unknown } = {}
      try {
        d = JSON.parse(a.detail_json) ?? {}
      } catch {
        /* an unreadable entry matches nothing */
      }
      return { at: Date.parse(a.at), version: typeof d.datasetVersionId === 'string' ? d.datasetVersionId : null, sha: typeof d.sha256 === 'string' ? d.sha256 : '', author: a.author_label }
    })
  if (!audits.length) return out
  const memo = new Map<number, boolean>()
  const byId = (id: number) => project.db.get<RevisionRow>('SELECT * FROM revision WHERE id = ?', id)
  const isDictionary = (r: RevisionRow, depth: number): boolean => {
    const known = memo.get(r.id)
    if (known !== undefined) return known
    let result = false
    if ((r.kind === 'variable_meta' || r.kind === 'quasi_identifier') && r.author_label !== 'Importer' && r.reason) {
      const direct = DICTIONARY_REASON_RE.exec(r.reason)
      if (direct) {
        const at = Date.parse(r.created_at)
        result = audits.some((a) => a.version === r.dataset_version_id && a.sha.startsWith(direct[1]) && (a.author ?? null) === (r.author_label ?? null) && Math.abs(a.at - at) <= DICTIONARY_AUDIT_WINDOW_MS)
      } else {
        const carried = CARRIED_RE.exec(r.reason)
        const from = carried && depth < 1000 ? byId(Number(carried[1])) : undefined
        result = !!from && from.id < r.id && from.kind === r.kind && from.target === r.target && (from.field ?? null) === (r.field ?? null) && from.value_json === r.value_json && from.status === r.status && isDictionary(from, depth + 1)
      }
    }
    memo.set(r.id, result)
    return result
  }
  for (const r of candidates) if (isDictionary(r, 0)) out.add(r.id)
  return out
}

const KIND_TO_CAT: Record<string, QcCategory> = { qc_sample: 'sample_warning', qc_target: 'target_warning', qc_both: 'both_warnings' }

export function categoryFor(kind: InterpretationKind, status: InterpretationStatus): QcCategory | null {
  if (status === 'curator_rejected') return null
  if (kind === 'qc_sample' || kind === 'qc_target' || kind === 'qc_both') {
    if (status === 'needs_review') return kind === 'qc_sample' ? 'possible_sample_warning' : 'possible_target_warning'
    return KIND_TO_CAT[kind]
  }
  if (kind === 'unresolved_highlight') return 'unresolved_highlight'
  if (kind === 'curator_exclusion') return 'curator_exclusion'
  return null
}

export function segmentsOf(project: Project, datasetVersionId: string, asOf: number): Segment[] {
  const row = project.db.get<{ segments_json: string }>('SELECT segments_json FROM dataset_version WHERE id = ?', datasetVersionId)
  const segs: Segment[] = row ? JSON.parse(row.segments_json) : []
  for (const r of revisionsAsOf(project, datasetVersionId, asOf))
    if (r.kind === 'segment_name') {
      const s = segs.find((x) => `segment:${x.index}` === r.target)
      if (s) {
        s.name = JSON.parse(r.value_json ?? 'null')
        s.status = (r.status as Segment['status']) ?? 'confirmed'
        s.note = `Named by curator${r.author_label ? ` (${r.author_label})` : ''} on ${r.created_at.slice(0, 10)}`
      }
    }
  return segs
}

/**
 * The part of a dataset version that can never change: visits, rows, cell values, the formatting found on import and
 * the workbook's comments. Imports are immutable (triggers refuse updates and deletes), so this is read from the
 * database once per version and reused. Only curation (metadata, formatting decisions, exclusions) is re-read when a
 * snapshot is rebuilt, which is what happens after every curation edit.
 */
interface VersionBase {
  visits: DatasetSnapshot['visits']
  rows: DatasetSnapshot['rows']
  values: CellValue[][]
  interpretations: { row_index: number; var_index: number; kind: string; status: string; format_key: string; detail: string }[]
  annotations: Annotation[]
}

// The two most recently used versions per project: enough for the one on screen and one being compared with it.
const baseCache = new WeakMap<Project, Map<string, VersionBase>>()
const BASES_KEPT = 2

function versionBase(project: Project, datasetVersionId: string, variableCount: number): VersionBase {
  let perProject = baseCache.get(project)
  if (!perProject) baseCache.set(project, (perProject = new Map()))
  const hit = perProject.get(datasetVersionId)
  if (hit) {
    // Move to the end: the map keeps insertion order, so the first key is the least recently used.
    perProject.delete(datasetVersionId)
    perProject.set(datasetVersionId, hit)
    return hit
  }
  const db = project.db
  const visits = db
    .all<any>('SELECT id, event_name, sort_order FROM visit WHERE dataset_version_id = ? ORDER BY sort_order', datasetVersionId)
    .map((v) => ({ id: v.id, name: v.event_name, order: v.sort_order, actualDate: null as null }))
  const rows = db
    .all<any>(
      `SELECT sr.row_index, sr.row_number, p.source_identifier, sr.visit_id FROM source_row sr JOIN participant p ON p.id = sr.participant_id
       WHERE sr.dataset_version_id = ? ORDER BY sr.row_index`,
      datasetVersionId
    )
    .map((r) => ({ index: r.row_index, rowNumber: r.row_number, participantId: r.source_identifier, visitId: r.visit_id }))
  const values: CellValue[][] = Array.from({ length: variableCount }, () => new Array(rows.length).fill({ k: 'missing' }))
  for (const c of db.all<any>('SELECT var_index, row_index, value_kind, raw_text, numeric_value, censor_op FROM cell WHERE dataset_version_id = ?', datasetVersionId)) {
    let v: CellValue
    switch (c.value_kind) {
      case 'number':
        v = { k: 'number', v: c.numeric_value, raw: c.raw_text }
        break
      case 'censored':
        v = { k: 'censored', op: c.censor_op, bound: c.numeric_value, raw: c.raw_text }
        break
      case 'text':
        v = { k: 'text', raw: c.raw_text }
        break
      default:
        v = { k: 'missing' }
    }
    values[c.var_index][c.row_index] = v
  }
  const interpretations = db.all<any>('SELECT row_index, var_index, kind, status, format_key, detail FROM format_interpretation WHERE dataset_version_id = ?', datasetVersionId)
  const annotations: Annotation[] = db
    .all<any>('SELECT * FROM annotation WHERE dataset_version_id = ? ORDER BY id', datasetVersionId)
    .map((a) => ({ id: String(a.id), address: a.address, row: a.row_index, variable: a.var_index, text: a.text, author: a.author, threaded: !!a.threaded }))
  // Shared by every snapshot of this version, so nothing may write to it. Frozen so that an attempt fails loudly.
  for (const column of values) Object.freeze(column)
  const base: VersionBase = { visits: Object.freeze(visits) as typeof visits, rows: Object.freeze(rows.map((r) => Object.freeze(r))) as typeof rows, values: Object.freeze(values) as CellValue[][], interpretations, annotations: Object.freeze(annotations) as Annotation[] }
  perProject.set(datasetVersionId, base)
  while (perProject.size > BASES_KEPT) perProject.delete(perProject.keys().next().value!)
  return base
}

/** The parts of a snapshot that curation can change. Everything else is fixed for a dataset version. */
export type SnapshotCuration = Pick<DatasetSnapshot, 'datasetVersionId' | 'metadataVersion' | 'variables' | 'flags'>

/**
 * What a window that already holds a version's snapshot needs after a curation edit: the curated parts only.
 * The imported rows and values are not sent again.
 */
export function buildSnapshotCuration(project: Project, datasetVersionId: string, asOfInput?: number): SnapshotCuration {
  const s = buildSnapshot(project, datasetVersionId, asOfInput)
  return { datasetVersionId: s.datasetVersionId, metadataVersion: s.metadataVersion, variables: s.variables, flags: s.flags }
}

/**
 * A metadata version later than the project's latest would describe curation that does not exist yet: a snapshot
 * "as of" it would silently change meaning once more edits are made. Refuse it, as views, register and charts do.
 */
export function assertKnownMetadataVersion(project: Project, metadataVersion: number) {
  if (!Number.isInteger(metadataVersion) || metadataVersion < 0 || metadataVersion > project.metadataVersion())
    throw new Error(`Metadata version ${metadataVersion} is newer than this project (latest is ${project.metadataVersion()}). Reload the project and try again.`)
}

export function buildSnapshot(project: Project, datasetVersionId: string, asOfInput?: number): DatasetSnapshot {
  const db = project.db
  const dv = db.get<any>(
    `SELECT dv.*, sf.original_name, sf.sha256, sf.kind FROM dataset_version dv JOIN source_file sf ON sf.id = dv.source_file_id WHERE dv.id = ?`,
    datasetVersionId
  )
  if (!dv) throw new Error('Dataset version not found.')
  const asOf = asOfInput ?? project.metadataVersion()
  assertKnownMetadataVersion(project, asOf)
  const revs = revisionsAsOf(project, datasetVersionId, asOf)
  const segments = segmentsOf(project, datasetVersionId, asOf)

  // Metadata: importer seeds < segment names (for area) < curator edits.
  const seed = new Map<string, RevisionRow>()
  const curated = new Map<string, RevisionRow>()
  const qi = new Map<string, RevisionRow>()
  const cov = new Map<string, RevisionRow>()
  const fromDictionary = dictionaryRevisionIds(project, revs)
  for (const r of revs) {
    if (r.kind === 'variable_meta' && r.field) {
      const k = `${r.target}\u0000${r.field}`
      if (r.author_label === 'Importer') seed.set(k, r)
      else curated.set(k, r)
    } else if (r.kind === 'quasi_identifier') qi.set(r.target, r)
    else if (r.kind === 'covariate') cov.set(r.target, r)
  }
  const metaField = (key: string, field: MetaFieldName, segName: Segment | undefined): MetaField => {
    const k = `${key}\u0000${field}`
    const c = curated.get(k)
    if (c) {
      const origin = fromDictionary.has(c.id) ? DICTIONARY_PROVENANCE : 'Curator'
      return { value: JSON.parse(c.value_json ?? 'null'), status: (c.status as MetaField['status']) ?? 'confirmed', provenance: `${origin}${c.author_label ? ` · ${c.author_label}` : ''} · ${c.created_at.slice(0, 10)}${c.reason ? ` · ${c.reason}` : ''}`, revisionId: c.id }
    }
    if (field === 'area' && segName?.name && segName.note.startsWith('Named by curator')) return { value: segName.name, status: segName.status, provenance: segName.note, revisionId: null }
    const s = seed.get(k)
    if (s) return { value: JSON.parse(s.value_json ?? 'null'), status: (s.status as MetaField['status']) ?? 'unknown', provenance: s.reason ?? 'Importer', revisionId: s.id }
    return { value: null, status: 'unknown', provenance: 'Not documented', revisionId: null }
  }

  const variables: VariableInfo[] = db
    .all<any>('SELECT * FROM variable WHERE dataset_version_id = ? ORDER BY var_index', datasetVersionId)
    .map((v) => {
      const seg = segments.find((s) => s.index === v.segment)
      const meta = Object.fromEntries(META_FIELDS.map((f) => [f, metaField(v.var_key, f, seg)])) as VariableMeta
      if (!meta.displayLabel.value) meta.displayLabel = { ...meta.displayLabel, value: v.header }
      const q = qi.get(v.var_key)
      return {
        index: v.var_index,
        columnIndex: v.column_index,
        letter: v.column_letter,
        key: v.var_key,
        header: v.header,
        headerRuns: v.header_runs_json ? JSON.parse(v.header_runs_json) : null,
        role: v.role,
        kind: v.kind,
        groupSegment: v.segment,
        subgroupSegment: v.subsegment,
        meta,
        aliases: JSON.parse(v.aliases_json) as Alias[],
        attribution: v.attribution_json ? JSON.parse(v.attribution_json) : null,
        quasiIdentifier: q ? JSON.parse(q.value_json ?? 'false') : v.quasi_identifier === 1,
        covariate: cov.has(v.var_key) ? JSON.parse(cov.get(v.var_key)!.value_json ?? 'false') : false,
        categories: JSON.parse(v.categories_json),
        counts: JSON.parse(v.counts_json)
      }
    })

  const { visits, rows, values, interpretations, annotations } = versionBase(project, datasetVersionId, variables.length)

  // Formatting decisions apply to every interpretation sharing a format key.
  const decisions = new Map<string, { decision: string; asKind?: InterpretationKind; rev: RevisionRow }>()
  const exclusions = new Map<string, { excluded: boolean; rev: RevisionRow }>()
  for (const r of revs) {
    if (r.kind === 'format_decision') decisions.set(r.target, { ...JSON.parse(r.value_json ?? '{}'), rev: r })
    if (r.kind === 'cell_exclusion') exclusions.set(r.target, { ...JSON.parse(r.value_json ?? '{}'), rev: r })
  }
  const flags: CellFlag[] = []
  for (const f of interpretations) {
    let kind = f.kind as InterpretationKind
    let status = f.status as InterpretationStatus
    let detail = f.detail as string
    const d = decisions.get(`${f.format_key}|${f.kind}|${f.status}`) ?? decisions.get(f.format_key)
    if (d && d.decision !== 'reset') {
      if (d.decision === 'confirm') {
        kind = d.asKind ?? kind
        status = 'curator_confirmed'
      } else if (d.decision === 'reject') status = 'curator_rejected'
      detail = `${detail} — Curator ${d.decision === 'confirm' ? `confirmed as ${kind.replace('qc_', '')}` : 'rejected this interpretation'}${d.rev.author_label ? ` (${d.rev.author_label})` : ''}, ${d.rev.created_at.slice(0, 10)}${d.rev.reason ? `: ${d.rev.reason}` : ''}`
    }
    flags.push({ row: f.row_index, variable: f.var_index, kind, status, category: categoryFor(kind, status), formatKey: f.format_key, detail })
  }
  const varByKey = new Map(variables.map((v) => [v.key, v]))
  const rowByKey = new Map(rows.map((r) => [`${r.participantId}@${r.visitId}`, r]))
  for (const [target, ex] of exclusions) {
    if (!ex.excluded) continue
    // varKey|participantId|visitId: keys are slugs and visit ids UUIDs, but a participant ID is source text and may
    // itself contain "|", so split at the first and last bar only.
    const a = target.indexOf('|')
    const b = target.lastIndexOf('|')
    const vk = target.slice(0, a)
    const pid = target.slice(a + 1, b)
    const visitId = target.slice(b + 1)
    const v = varByKey.get(vk)
    const r = rowByKey.get(`${pid}@${visitId}`)
    if (!v || !r) continue
    flags.push({
      row: r.index,
      variable: v.index,
      kind: 'curator_exclusion',
      status: 'curator_confirmed',
      category: 'curator_exclusion',
      formatKey: 'curator',
      detail: `Excluded by curator${ex.rev.author_label ? ` (${ex.rev.author_label})` : ''} on ${ex.rev.created_at.slice(0, 10)}: ${ex.rev.reason ?? 'no reason given'}`
    })
  }

  return {
    datasetVersionId,
    versionNumber: dv.version_number,
    sourceFileName: dv.original_name,
    sourceSha256: dv.sha256,
    sheetName: dv.sheet_name,
    importedAt: dv.created_at,
    sourceKind: dv.kind,
    metadataVersion: asOf,
    visits,
    rows,
    variables,
    values,
    flags,
    annotations
  }
}
