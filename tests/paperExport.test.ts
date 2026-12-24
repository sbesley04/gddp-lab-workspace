// The paper in the main process: the draft is stored, the folder is complete, and nothing is written when it should not be.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, posix } from 'node:path'
import { tmpdir } from 'node:os'
import { strFromU8, unzipSync } from 'fflate'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Project } from '../src/main/project'
import { commitImport, parseSource, previewMapping, validate } from '../src/main/importService'
import { buildSnapshot } from '../src/main/snapshot'
import { saveView } from '../src/main/views'
import { editVariableMeta } from '../src/main/curation'
import { getPaper, savePaper, writePaper, type PaperImage } from '../src/main/paper'
import { registerTotals } from '../src/main/register'
import { verifyIntegrity } from '../src/main/integrity'
import { composeFigure, layoutFigure, pngSize } from '@core/figureSize'
import { emptyPaper, type PaperDraft } from '@core/paper'
import { emptyFilter, type ChartConfig } from '@core/types'
import { schemas } from '@shared/ipc'
import { solidPng } from '../src/main/png'

let root: string
let out: string
let project: Project
let draft: PaperDraft
let images: PaperImage[]
let keys: Record<'il6' | 'tnf' | 'sex', string>
let boxView: string
const none = { includeData: false, keyMode: 'project_pseudonym' as const, confirmedQuasiIdentifiers: [] as string[] }
const pdf = async () => new Uint8Array(Buffer.from('%PDF-1.4 test'))

const image = (figureId: string, width: 'single' | 'double', panels: number): PaperImage => {
  const l = layoutFigure(width, Array(panels).fill(null))
  const svg = composeFigure(l, l.panels.map((p) => `<svg xmlns="http://www.w3.org/2000/svg" width="${p.w}" height="${p.h}"><text x="1" y="9">x</text></svg>`))
  return { figureId, svg, png: 'data:image/png;base64,' + Buffer.from(solidPng(Math.round(l.widthPx), Math.round(l.heightPx))).toString('base64') }
}
/** Files below a folder, with "/" on Windows too, as the manifest writes them. */
const list = (d: string, sub = ''): string[] => readdirSync(join(d, sub), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(d, posix.join(sub, e.name)) : [posix.join(sub, e.name)])).sort()

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'bari-paper-'))
  out = mkdtempSync(join(tmpdir(), 'bari-paper-out-'))
  project = Project.create(root, 'Papers')
  const src = parseSource(new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'demo_workbook.xlsx'))), 'demo_workbook.xlsx')
  const sheet = src.wb.sheets[0].name
  const mp = previewMapping(project, src, sheet)
  const model = validate(src, { sheetName: sheet, headerRow: 1, participantColumn: mp.suggestion.participantColumn!, eventColumn: mp.suggestion.eventColumn })
  const datasetVersionId = commitImport(project, src, model, { authorLabel: 'Test RA', carryOverFrom: null }).datasetVersionId
  const snap = buildSnapshot(project, datasetVersionId)
  const key = (h: string) => snap.variables.find((v) => v.header === h)!.key
  keys = { il6: key('IL6'), tnf: key('TNF'), sex: key('Biological_Sex') }
  const baseline = snap.visits.find((v) => v.name === 'Baseline')!.id
  const view = (name: string, c: Partial<ChartConfig>) => saveView(project, {
    name, description: null, author: 'Test RA', metadataVersion: project.metadataVersion(),
    spec: { schema: 1, selection: { datasetVersionId, visitIds: [baseline], participantIds: null, qc: { exclude: ['curator_exclusion'] }, filter: emptyFilter() }, chart: { type: 'distribution', measureKey: null, compareKey: null, groupKey: null, xScale: 'linear', yScale: 'linear', tableColumns: [], ...c }, transformations: [], missingDataPolicy: 'exclude' }
  }).id
  boxView = view('IL6', { measureKey: keys.il6 })
  const scatter = view('IL6 and TNF', { type: 'scatter', measureKey: keys.il6, compareKey: keys.tnf, analysis: { requested: true, fitLine: true, confidenceBand: true, predictionBand: false, meanCi: false } })
  draft = {
    ...emptyPaper(), title: 'Cytokines: a/b',
    figures: [{ id: 'f1', title: null, width: 'single', panels: [scatter] }, { id: 'f2', title: 'Both views', width: 'double', panels: [boxView, scatter] }],
    table: { viewId: boxView, visitId: baseline, groupKey: null, variableKeys: [keys.il6, keys.sex], style: 'median' }
  }
  images = [image('f1', 'single', 1), image('f2', 'double', 2)]
})
afterAll(() => {
  project.close()
  rmSync(root, { recursive: true, force: true })
  rmSync(out, { recursive: true, force: true })
})

describe('paper draft', () => {
  it('starts empty, is stored, and passes its own schema', () => {
    expect(getPaper(project)).toMatchObject({ draft: emptyPaper(), updatedAt: null })
    expect(schemas['paper:save']!.safeParse({ draft }).success).toBe(true)
    savePaper(project, draft, 'Test RA')
    savePaper(project, draft, 'Test RA')
    const p = getPaper(project)
    expect(p.draft).toEqual(draft)
    expect(p.text.figures.map((f) => f.number)).toEqual([1, 2])
    expect(project.db.get<{ n: number }>('SELECT COUNT(*) n FROM paper_draft')!.n).toBe(1)
  })
})

describe('writePaper', () => {
  it('writes a complete folder whose files match the manifest', async () => {
    const dest = join(out, 'paper-1')
    const before = registerTotals(project).analyses
    const r = await writePaper(project, images, none, dest, 'Test RA', pdf)
    expect(list(dest)).toEqual([
      'Draft.docx', 'README.md', 'figures/Figure 1.pdf', 'figures/Figure 1.png', 'figures/Figure 1.svg', 'figures/Figure 2.pdf', 'figures/Figure 2.png', 'figures/Figure 2.svg',
      'manifest.json', 'tables/All tests.csv', 'tables/Figure 1 statistics.csv', 'tables/Figure 2A statistics.csv', 'tables/Figure 2B statistics.csv', 'tables/Table 1.csv'
    ])
    expect(r).toEqual({ folderName: 'paper-1', files: 14, figures: 2 })
    const manifest = JSON.parse(readFileSync(join(dest, 'manifest.json'), 'utf8'))
    for (const f of manifest.files) expect(createHash('sha256').update(readFileSync(join(dest, f.name))).digest('hex'), f.name).toBe(f.sha256)
    expect(manifest.files).toHaveLength(13)
    // The table of tests holds every p-value the methods count.
    expect(readFileSync(join(dest, 'tables/All tests.csv'), 'utf8').trim().split('\r\n')).toHaveLength(1 + getPaper(project).text.tests.reported)
    expect(manifest.figures[1].panels.map((p: { letter: string }) => p.letter)).toEqual(['A', 'B'])
    expect(manifest.participantLevelData).toBeNull()
    // The reported analysis is in the register, once.
    expect(registerTotals(project).analyses).toBe(before + 1)
    // No participant and no source file name in any text, including inside the Word file.
    const docx = unzipSync(new Uint8Array(readFileSync(join(dest, 'Draft.docx'))))
    const texts = [...list(dest).filter((f) => !/\.(png|docx|pdf)$/.test(f)).map((f) => readFileSync(join(dest, f), 'utf8')), ...Object.entries(docx).filter(([n]) => /xml|rels/.test(n)).map(([, b]) => strFromU8(b))]
    for (const t of texts) expect(t).not.toMatch(/DEMO-\d|demo_workbook/)
    expect(docx['word/media/image2.png']).toBeDefined()
    const png = new Uint8Array(readFileSync(join(dest, 'figures/Figure 1.png')))
    expect(Buffer.from(png).includes('pHYs')).toBe(true)
    expect(pngSize(png).width).toBe(Math.round(layoutFigure('single', [null]).widthPx))
    expect(project.db.get<{ kind: string }>("SELECT kind FROM export_record WHERE kind = 'paper'")).toBeTruthy()
    expect(verifyIntegrity(project.db).ok).toBe(true)
  })

  it('adds participant-level data only when asked, with pseudonymous keys', async () => {
    const dest = join(out, 'paper-data')
    await writePaper(project, images, { ...none, includeData: true }, dest, null, pdf)
    const data = list(dest).filter((f) => f.startsWith('data and code/'))
    expect(data.filter((f) => f.endsWith('.csv'))).toHaveLength(2)
    for (const f of data) expect(readFileSync(join(dest, f), 'utf8')).not.toMatch(/DEMO-\d/)
    // Its README and notebook name only files that are there.
    const words = data.filter((f) => /README|ipynb/.test(f)).map((f) => readFileSync(join(dest, f), 'utf8')).join('\n')
    expect(words).not.toMatch(/board\.png|NN-\*\.png|manifest\.json|with the image/)
  })

  it('asks for possible identifiers to be confirmed before they leave with the data', async () => {
    const v = project.db.get<{ spec_json: string }>('SELECT spec_json FROM saved_view WHERE id = ?', boxView)!
    const spec = JSON.parse(v.spec_json)
    const bySex = saveView(project, { name: 'by sex', description: null, author: null, metadataVersion: project.metadataVersion(), spec: { ...spec, chart: { ...spec.chart, groupKey: keys.sex } } }).id
    savePaper(project, { ...draft, figures: [{ id: 'f1', title: null, width: 'single', panels: [bySex] }] }, null)
    const dest = join(out, 'paper-quasi')
    await expect(writePaper(project, images, { ...none, includeData: true }, dest, null, pdf)).rejects.toThrow(/Confirm the possible identifiers/)
    expect(existsSync(dest)).toBe(false)
    await writePaper(project, images, { ...none, includeData: true, confirmedQuasiIdentifiers: [keys.sex] }, dest, null, pdf)
    savePaper(project, draft, null)
  })

  it('refuses images that are not the figures, and leaves nothing behind', async () => {
    const bad = async (img: PaperImage[], message: RegExp) => {
      const dest = join(out, 'paper-bad')
      await expect(writePaper(project, img, none, dest, null, pdf)).rejects.toThrow(message)
      expect(existsSync(dest)).toBe(false)
    }
    await bad([{ ...images[0], svg: images[0].svg.replace('<text', '<script>1</script><text') }], /something other than drawing/)
    await bad([image('f1', 'double', 1)], /not drawn at the width/)
    await bad([{ ...images[0], png: images[1].png }], /do not match/)
    await bad([{ ...images[0], figureId: 'other' }], /no figure to export/)
    await expect(writePaper(project, images, none, join(out, 'paper-1'), null, pdf)).rejects.toThrow(/already exists/)
    expect(readdirSync(out).some((f) => f.includes('partial'))).toBe(false)
  })

  it('marks a figure as out of date when its label changes, and keeps the pinned text', () => {
    const v = buildSnapshot(project, JSON.parse(project.db.get<{ spec_json: string }>('SELECT spec_json FROM saved_view WHERE id = ?', boxView)!.spec_json).selection.datasetVersionId)
    editVariableMeta(project, { datasetVersionId: v.datasetVersionId, varKey: keys.il6, field: 'displayLabel', value: 'Interleukin 6', status: 'confirmed', author: null, reason: null })
    const t = getPaper(project).text
    expect(t.checks.map((c) => c.id)).toEqual(expect.arrayContaining([`stale-f2-${boxView}`, 'stale-table']))
    expect(t.figures[1].legend).not.toContain('Interleukin 6')
  })
})
