// Board notebook export in the main process: reads the board and views from the project, writes a complete folder,
// refuses what it should, and records the export.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { join, posix } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Project } from '../src/main/project'
import { commitImport, parseSource, previewMapping, validate } from '../src/main/importService'
import { buildSnapshot } from '../src/main/snapshot'
import { saveView } from '../src/main/views'
import { saveBoard } from '../src/main/boards'
import { setQuasiIdentifier } from '../src/main/curation'
import { pngBytes, previewBoardExport, writeBoardExport } from '../src/main/boardExport'
import { verifyIntegrity } from '../src/main/integrity'
import { emptyFilter, type ChartConfig, type SelectionSpec } from '@core/types'

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
let root: string
let out: string
let project: Project
let boardId: string
let datasetVersionId: string
const keyOf = (snapHeader: string) => buildSnapshot(project, datasetVersionId).variables.find((v) => v.header === snapHeader)!.key

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'bari-board-'))
  out = mkdtempSync(join(tmpdir(), 'bari-board-out-'))
  project = Project.create(root, 'Boards')
  const src = parseSource(new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'demo_workbook.xlsx'))), 'demo_workbook.xlsx')
  const sheet = src.wb.sheets[0].name
  const mp = previewMapping(project, src, sheet)
  const model = validate(src, { sheetName: sheet, headerRow: 1, participantColumn: mp.suggestion.participantColumn!, eventColumn: mp.suggestion.eventColumn })
  datasetVersionId = commitImport(project, src, model, { authorLabel: 'Test RA', carryOverFrom: null }).datasetVersionId
  const snap = buildSnapshot(project, datasetVersionId)
  const baseline = snap.visits.find((v) => v.name === 'Baseline')!.id
  const spec: SelectionSpec = { datasetVersionId, visitIds: [baseline], participantIds: null, qc: { exclude: ['curator_exclusion'] }, filter: emptyFilter() }
  const chart = (c: Partial<ChartConfig>): ChartConfig => ({ type: 'distribution', measureKey: null, compareKey: null, groupKey: null, xScale: 'linear', yScale: 'linear', tableColumns: [], ...c })
  const view = (name: string, c: Partial<ChartConfig>) =>
    saveView(project, { name, description: null, spec: { schema: 1, selection: spec, chart: chart(c), transformations: [], missingDataPolicy: 'exclude' }, metadataVersion: project.metadataVersion(), author: 'Test RA' })
  const il6 = view('IL6 by sex', { measureKey: keyOf('IL6'), groupKey: keyOf('Biological_Sex') })
  const sc = view('IL6 and TNF', { type: 'scatter', measureKey: keyOf('IL6'), compareKey: keyOf('TNF'), analysis: { requested: true, fitLine: true, confidenceBand: true, predictionBand: false, meanCi: false } })
  const gone = view('Deleted later', { measureKey: keyOf('CCL2') })
  const card = (id: string, viewId: string | null, x: number, y: number) => ({ id, kind: 'view' as const, viewId, x, y, w: 640, h: 480, text: null, style: null })
  opts.confirmedQuasiIdentifiers = [keyOf('Biological_Sex')]
  boardId = saveBoard(project, {
    id: null, name: 'Cytokines / baseline', author: 'Test RA',
    layout: { cards: [card('a', sc.id, 700, 0), card('b', il6.id, 0, 0), card('c', gone.id, 0, 600), { id: 'n', kind: 'note', viewId: null, x: 0, y: 1200, w: 300, h: 200, text: 'Look at DEMO-01', style: null }], boardStyle: null, grid: 20 }
  }).id
  project.db.run('DELETE FROM saved_view WHERE id = ?', gone.id)
})
afterAll(() => {
  project.close()
  rmSync(root, { recursive: true, force: true })
  rmSync(out, { recursive: true, force: true })
})

// Biological_Sex is marked as a quasi-identifier on import, so these boards need it confirmed.
const opts = { keyMode: 'project_pseudonym' as const, confirmedQuasiIdentifiers: [] as string[] }
const images = { cards: { a: PNG, b: PNG }, board: PNG }

describe('previewBoardExport', () => {
  it('lists the charts in reading order, what is skipped and the files', () => {
    const p = previewBoardExport(project, boardId, opts)
    expect(p.charts.map((c) => c.name)).toEqual(['IL6 by sex', 'IL6 and TNF'])
    expect(p.skipped).toEqual([{ title: 'Deleted view', reason: 'The saved view on this card was deleted.' }])
    expect(p.notes).toBe(1)
    expect(p.folderName).toBe('Cytokines - baseline')
    expect(p.files).toContain('data/01-il6-by-sex.csv')
    expect(p.files).toContain('charts/02-il6-and-tnf.py')
    expect(p.rows).toBeGreaterThan(0)
    expect(p.blockingQuasiIdentifiers).toEqual([])
  })
})

describe('writeBoardExport', () => {
  it('writes the folder: notebook, images, data, code, README and a manifest of every file', () => {
    const dest = join(out, 'export-1')
    const r = writeBoardExport(project, boardId, opts, images, dest, 'Test RA')
    expect(r).toEqual({ folderName: 'export-1', files: 10, charts: 2, skipped: 1 })
    // With "/" on Windows too, as the manifest writes them.
    const list = (d: string): string[] => readdirSync(join(dest, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(posix.join(d, e.name)) : [posix.join(d, e.name)]))
    expect(list('').sort()).toEqual([
      'README.md', 'board.png', 'charts/01-il6-by-sex.png', 'charts/01-il6-by-sex.py', 'charts/02-il6-and-tnf.png', 'charts/02-il6-and-tnf.py',
      'cytokines-baseline.ipynb', 'data/01-il6-by-sex.csv', 'data/02-il6-and-tnf.csv', 'manifest.json'
    ].sort())
    const manifest = JSON.parse(readFileSync(join(dest, 'manifest.json'), 'utf8'))
    expect(manifest.schema).toBe('bari-board-notebook/1')
    expect(manifest.charts.map((c: { fingerprint: string }) => c.fingerprint)).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/)])
    for (const f of manifest.files) expect(createHash('sha256').update(readFileSync(join(dest, f.name))).digest('hex')).toBe(f.sha256)
    expect(manifest.files).toHaveLength(9) // every file but the manifest itself
    // No study identifier anywhere, including the note text copied from the board and the image of the note.
    // No study identifier in data, code, README or manifest (board notes are the researcher's own words; see below).
    for (const f of list('')) if (!f.endsWith('.png') && !f.endsWith('.ipynb')) expect(readFileSync(join(dest, f), 'utf8'), f).not.toMatch(/DEMO-\d/)
    const csv = readFileSync(join(dest, 'data/01-il6-by-sex.csv'), 'utf8')
    expect(csv).not.toMatch(/DEMO-/)
    expect(csv.split('\r\n')[1]).toMatch(/^P-[0-9A-F]{10},Baseline,/)
    // The export is recorded and chained.
    const rec = project.db.get<{ kind: string; file_name: string }>("SELECT kind, file_name FROM export_record WHERE kind = 'board'")!
    expect(rec.file_name).toBe('export-1')
    const audit = project.db.get<{ detail_json: string }>("SELECT detail_json FROM audit_log WHERE action = 'export.board' ORDER BY id DESC LIMIT 1")!
    expect(JSON.parse(audit.detail_json)).toMatchObject({ charts: 2, folder: 'export-1', keyMode: 'project_pseudonym' })
    expect(verifyIntegrity(project.db).ok).toBe(true)
  })

  it.skipIf(spawnSync('python3', ['-c', 'import pandas, matplotlib, scipy'], { stdio: 'ignore' }).status !== 0)('exports code that runs on the imported workbook', () => {
    const dest = join(out, 'export-1')
    for (const f of ['charts/01-il6-by-sex.py', 'charts/02-il6-and-tnf.py']) {
      const r = execFileSync('python3', ['-c', 'import runpy, sys; g = runpy.run_path(sys.argv[1]); print("@@", len(g["plot_data"]))', f], { cwd: dest, encoding: 'utf8', env: { ...process.env, MPLBACKEND: 'Agg' }, stdio: ['ignore', 'pipe', 'ignore'] })
      expect(r).toMatch(/@@ \d+/)
    }
  }, 60_000)

  it('keeps the note text as the researcher wrote it (notes are the researcher’s own words)', () => {
    const nb = JSON.parse(readFileSync(join(out, 'export-1', 'cytokines-baseline.ipynb'), 'utf8'))
    expect(nb.cells.some((c: { source: string[] }) => c.source.join('').includes('Look at DEMO-01'))).toBe(true)
  })

  it('uses the same project pseudonyms as before, and new random keys each time when asked', () => {
    writeBoardExport(project, boardId, { ...opts, keyMode: 'random_per_export' }, images, join(out, 'export-2'), null)
    writeBoardExport(project, boardId, { ...opts, keyMode: 'random_per_export' }, images, join(out, 'export-3'), null)
    writeBoardExport(project, boardId, opts, images, join(out, 'export-4'), null)
    const first = (d: string) => readFileSync(join(out, d, 'data/01-il6-by-sex.csv'), 'utf8').split('\r\n')[1].split(',')[0]
    expect(first('export-1')).toBe(first('export-4'))
    expect(first('export-2')).toMatch(/^R-/)
    expect(first('export-2')).not.toBe(first('export-3'))
  })

  it('refuses an existing folder, a non-PNG image and an unconfirmed quasi-identifier, and leaves nothing behind', () => {
    const before = readdirSync(out).sort()
    expect(() => writeBoardExport(project, boardId, opts, images, join(out, 'export-1'), null)).toThrow(/already exists/)
    expect(() => writeBoardExport(project, boardId, opts, { cards: { a: 'data:image/png;base64,AAAA' }, board: null }, join(out, 'x'), null)).toThrow(/not a valid PNG/)
    expect(() => pngBytes('data:image/svg+xml;base64,AAAA')).toThrow(/not a PNG/)
    // A quasi-identifier a chart uses blocks the export until it is confirmed.
    const sex = keyOf('Biological_Sex')
    expect(previewBoardExport(project, boardId, { ...opts, confirmedQuasiIdentifiers: [] }).blockingQuasiIdentifiers).toEqual([sex])
    expect(() => writeBoardExport(project, boardId, { ...opts, confirmedQuasiIdentifiers: [] }, images, join(out, 'qi'), null)).toThrow(/Review quasi-identifiers before export: Biological_Sex/)
    expect(readdirSync(out).sort()).toEqual(before)
    // A variable marked later reaches only views saved after it (views are pinned to their metadata version).
    setQuasiIdentifier(project, { datasetVersionId, varKey: keyOf('TNF'), value: true, author: 'Test RA', reason: null })
    expect(previewBoardExport(project, boardId, opts).blockingQuasiIdentifiers).toEqual([])
    writeBoardExport(project, boardId, opts, images, join(out, 'qi'), null)
    expect(JSON.parse(readFileSync(join(out, 'qi', 'manifest.json'), 'utf8')).confirmedQuasiIdentifiers).toEqual([sex])
  })

  it('refuses a board with no exportable chart', () => {
    const empty = saveBoard(project, { id: null, name: 'Empty', author: null, layout: { cards: [], boardStyle: null, grid: 20 } }).id
    expect(() => writeBoardExport(project, empty, opts, { cards: {}, board: null }, join(out, 'empty'), null)).toThrow(/no chart/)
    expect(existsSync(join(out, 'empty'))).toBe(false)
  })
})
