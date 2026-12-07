// Main-process guards: metadata versions from the window, participant lists in written files, backup expansion and
// manifest checks, backup record atomicity, project-bound pending tokens and the lock message. Synthetic data only.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { lockedMessage, Project, ProjectLockedError } from '../src/main/project'
import { commitImport, parseSource, previewMapping, validate } from '../src/main/importService'
import { buildSnapshot, buildSnapshotCuration } from '../src/main/snapshot'
import { chartRecord, previewContextExport, writeChartFiles, writeContextExport } from '../src/main/exportService'
import { createBackup, restoreBackup, unzipBackup } from '../src/main/backup'
import { ProjectTokens } from '../src/main/pendingTokens'
import { emptyFilter, type ChartConfig, type SelectionSpec } from '@core/types'

let root: string
let project: Project
let versionId: string
let ids: string[]
let chart: ChartConfig

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'bari-guards-'))
  project = Project.create(root, 'Guards')
  const src = parseSource(new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'demo_workbook.xlsx'))), 'demo_workbook.xlsx')
  const sheet = src.wb.sheets[0].name
  const mp = previewMapping(project, src, sheet)
  const model = validate(src, { sheetName: sheet, headerRow: 1, participantColumn: mp.suggestion.participantColumn!, eventColumn: mp.suggestion.eventColumn })
  versionId = commitImport(project, src, model, { authorLabel: 'Test RA', carryOverFrom: null }).datasetVersionId
  const snap = buildSnapshot(project, versionId)
  ids = [...new Set(snap.rows.map((r) => r.participantId))].slice(0, 6)
  chart = { type: 'distribution', measureKey: snap.variables.find((v) => v.header === 'IL6')!.key, compareKey: null, groupKey: null, xScale: 'linear', yScale: 'linear', tableColumns: [] }
})
afterAll(() => {
  project.close()
  rmSync(root, { recursive: true, force: true })
})

const spec = (participantIds: string[] | null = null): SelectionSpec => ({ datasetVersionId: versionId, visitIds: 'all', participantIds, qc: { exclude: ['curator_exclusion'] }, filter: emptyFilter() })
const exportOptions = (keys: string[]) => ({ variableKeys: keys, confirmedQuasiIdentifiers: [] as string[], participantKeyMode: 'project_pseudonym' as const, includeCommentText: false, analysisQuestion: '' })

describe('metadata versions from the window', () => {
  it('refuses a metadata version newer than the project for snapshots, curation and exports', () => {
    const future = project.metadataVersion() + 1
    expect(() => buildSnapshot(project, versionId, future)).toThrow(/newer than this project/)
    expect(() => buildSnapshotCuration(project, versionId, future)).toThrow(/newer than this project/)
    expect(() => previewContextExport(project, spec(), exportOptions([chart.measureKey!]), future)).toThrow(/newer than this project/)
    expect(() => writeContextExport(project, spec(), exportOptions([chart.measureKey!]), future, join(root, 'future.zip'), null)).toThrow(/newer than this project/)
    expect(existsSync(join(root, 'future.zip'))).toBe(false)
    // The current version is still accepted.
    expect(buildSnapshot(project, versionId, project.metadataVersion()).metadataVersion).toBe(project.metadataVersion())
  })
})

describe('participant lists in written files', () => {
  it('writes the size of a participant list, never the identifiers, to manifest.json and .chart.json', () => {
    expect(ids.length).toBeGreaterThan(2)
    const restricted = spec(ids)
    const dest = join(root, 'restricted.zip')
    writeContextExport(project, restricted, exportOptions([chart.measureKey!]), project.metadataVersion(), dest, null)
    const files = unzipSync(new Uint8Array(readFileSync(dest)))
    const manifest = JSON.parse(strFromU8(files['manifest.json']))
    expect(manifest.selection.spec.participantIds).toBeUndefined()
    expect(manifest.selection.spec.participantList.count).toBe(ids.length)
    const everything = Object.values(files).map((u) => strFromU8(u)).join('\n')
    for (const id of ids) expect(everything).not.toContain(id)
    // The export record kept in the project carries the same manifest.
    const rec = project.db.get<{ manifest_json: string }>("SELECT manifest_json FROM export_record WHERE kind = 'context' ORDER BY created_at DESC LIMIT 1")!
    for (const id of ids) expect(rec.manifest_json).not.toContain(id)

    const settings = chartRecord(project, { spec: restricted, chart, metadataVersion: project.metadataVersion() }).settings
    expect(settings.selection.participantList).toMatchObject({ count: ids.length })
    const out = join(root, 'restricted-chart.svg')
    writeChartFiles(project, { format: 'svg', data: '<svg xmlns="http://www.w3.org/2000/svg"/>', sidecars: true, context: { spec: restricted, chart, metadataVersion: project.metadataVersion() } }, out, null)
    const sidecar = readFileSync(join(root, 'restricted-chart.chart.json'), 'utf8')
    for (const id of ids) expect(sidecar).not.toContain(id)
  })
})

describe('backups', () => {
  it('refuses a backup that would expand beyond the bound, and one whose manifest omits the database', async () => {
    const dest = join(root, 'guards-backup.zip')
    await createBackup(project, dest, null)
    const bytes = new Uint8Array(readFileSync(dest))
    expect(() => unzipBackup(bytes, 1024)).toThrow(/expands beyond/)
    expect(Object.keys(unzipBackup(bytes))).toContain('workspace.sqlite')

    const files = unzipSync(bytes)
    const manifest = JSON.parse(strFromU8(files['manifest.json']))
    manifest.files = manifest.files.filter((f: { path: string }) => f.path !== 'workspace.sqlite')
    files['manifest.json'] = strToU8(JSON.stringify(manifest))
    const noDb = join(root, 'no-db.zip')
    writeFileSync(noDb, zipSync(files))
    expect(() => restoreBackup(noDb, root, 'No database')).toThrow(/does not list workspace\.sqlite/)
    expect(existsSync(join(root, 'No database.bariproj'))).toBe(false)
  })

  it('writes the backup record and its audit entry together or not at all', async () => {
    const before = project.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM export_record WHERE kind = 'backup'")!.n
    const audit = project.audit.bind(project)
    project.audit = () => {
      throw new Error('audit failed')
    }
    try {
      await expect(createBackup(project, join(root, 'atomic.zip'), null)).rejects.toThrow(/audit failed/)
    } finally {
      project.audit = audit
    }
    expect(project.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM export_record WHERE kind = 'backup'")!.n).toBe(before)
  })
})

describe('pending tokens', () => {
  it('cannot be redeemed in another project and are dropped on clear', () => {
    const t = new ProjectTokens<string>()
    const token = t.issue('/projects/A.bariproj', 'parsed file')
    expect(t.get('/projects/A.bariproj', token)).toBe('parsed file')
    expect(t.get('/projects/B.bariproj', token)).toBeUndefined()
    expect(t.get(null, token)).toBeUndefined()
    t.clear()
    expect(t.size).toBe(0)
    expect(t.get('/projects/A.bariproj', token)).toBeUndefined()
  })
})

describe('lock message', () => {
  it('does not promise the lock clears by itself, and says how to recover', () => {
    const msg = lockedMessage(new ProjectLockedError({ pid: 1, host: 'other-host', at: 'now', sessionId: 'x' }))
    expect(msg).not.toMatch(/clears automatically/)
    expect(msg).toMatch(/another computer/)
    expect(msg).toMatch(/delete the file named "\.lock"/)
  })
})
