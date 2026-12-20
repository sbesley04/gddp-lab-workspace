// Curator exclusions are stored as "varKey|participantId|visitId"; a participant ID is source text and may hold "|".
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Project } from '../src/main/project'
import { commitImport, parseSource, previewMapping, validate } from '../src/main/importService'
import { setCellExclusion } from '../src/main/curation'
import { buildSnapshot } from '../src/main/snapshot'

let root: string
let project: Project
let versionId: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'bari-curation-target-'))
  project = Project.create(root, 'Targets')
  const csv = 'Subject_ID,Event Name,IL6\n"DEMO|01",Baseline,1.5\nDEMO-02,Baseline,2.5\n'
  const src = parseSource(new TextEncoder().encode(csv), 'targets.csv')
  const sheet = src.wb.sheets[0].name
  const mp = previewMapping(project, src, sheet)
  const model = validate(src, { sheetName: sheet, headerRow: 1, participantColumn: mp.suggestion.participantColumn!, eventColumn: mp.suggestion.eventColumn })
  versionId = commitImport(project, src, model, { authorLabel: 'Test RA', carryOverFrom: null }).datasetVersionId
})
afterAll(() => {
  project.close()
  rmSync(root, { recursive: true, force: true })
})

describe('curator exclusion targets', () => {
  it('applies an exclusion to a participant whose ID contains "|"', () => {
    const before = buildSnapshot(project, versionId, project.metadataVersion())
    const il6 = before.variables.find((v) => v.header === 'IL6')!
    const row = before.rows.find((r) => r.participantId === 'DEMO|01')!
    setCellExclusion(project, { datasetVersionId: versionId, varKey: il6.key, participantId: row.participantId, visitId: row.visitId, excluded: true, author: 'Test RA', reason: 'synthetic' })
    const after = buildSnapshot(project, versionId, project.metadataVersion())
    expect(after.flags.filter((f) => f.kind === 'curator_exclusion').map((f) => [f.row, f.variable])).toEqual([[row.index, il6.index]])
  })
})
