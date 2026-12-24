// Saving a version's formatting decisions as a legend profile, and applying a profile to a version. As with data
// dictionaries, the file is read here and the plan is recomputed from the file and the current curation when it is
// applied, so nothing the renderer sends decides what is written.
import { createHash } from 'node:crypto'
import { buildLegendProfile, LegendProfileError, parseLegendProfile, planLegendProfile, profileReason, MAX_PROFILE_BYTES, groupKeyOf, type LegendProfile, type ProfilePlan } from '@core/legendProfile'
import type { Project } from './project'
import { formatGroups } from './curation'

export interface ParsedProfile {
  sha256: string
  profile: LegendProfile
}

function currentGroups(project: Project, datasetVersionId: string) {
  if (!project.db.get('SELECT 1 FROM dataset_version WHERE id = ?', datasetVersionId)) throw new Error('Dataset version not found.')
  return formatGroups(project, datasetVersionId, project.metadataVersion())
}

/** Builds the profile for the decisions in force now, hands its text to `write`, then audits the export (not stored). */
export function exportLegendProfile(project: Project, datasetVersionId: string, name: string, author: string | null, write: (text: string) => void): { name: string; decisions: number } {
  const profile = buildLegendProfile(name, currentGroups(project, datasetVersionId), new Date().toISOString())
  const text = `${JSON.stringify(profile, null, 2)}\n`
  write(text)
  project.audit('format.export_profile', { datasetVersionId, name: profile.name, decisions: profile.decisions.length, sha256: createHash('sha256').update(text).digest('hex') }, author)
  return { name: profile.name, decisions: profile.decisions.length }
}

export function readLegendProfile(bytes: Uint8Array): ParsedProfile {
  if (bytes.byteLength > MAX_PROFILE_BYTES) throw new LegendProfileError('This file is larger than a legend profile should be (1 MB limit).')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new LegendProfileError('This file is not a legend profile (it is not UTF-8 text).')
  }
  return { sha256: createHash('sha256').update(bytes).digest('hex'), profile: parseLegendProfile(text) }
}

export function planProfileFor(project: Project, datasetVersionId: string, parsed: ParsedProfile): ProfilePlan {
  return planLegendProfile(parsed.profile, currentGroups(project, datasetVersionId))
}

/** Records every "apply" decision of the plan as a format_decision revision, in one transaction with one audit entry. */
export function applyLegendProfile(project: Project, datasetVersionId: string, parsed: ParsedProfile, author: string | null): { decisions: number; kept: number } {
  const plan = planProfileFor(project, datasetVersionId, parsed)
  const toApply = plan.items.filter((i) => i.outcome === 'apply')
  const reason = profileReason(parsed.profile.name, parsed.sha256)
  return project.db.transaction(() => {
    const before = project.maxRowId('revision')
    const now = new Date().toISOString()
    for (const { decision: d } of toApply)
      project.db.run(
        'INSERT INTO revision(dataset_version_id, kind, target, field, value_json, status, author_label, reason, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
        datasetVersionId, 'format_decision', groupKeyOf(d), null, JSON.stringify({ decision: d.decision, asKind: d.asKind }), d.decision, author, reason, now
      )
    project.chain('revision', before)
    project.audit('format.apply_profile', { datasetVersionId, name: parsed.profile.name, sha256: parsed.sha256, applied: toApply.length, kept: plan.counts.kept, same: plan.counts.same, absent: plan.counts.absent }, author)
    return { decisions: toApply.length, kept: plan.counts.kept }
  })
}
