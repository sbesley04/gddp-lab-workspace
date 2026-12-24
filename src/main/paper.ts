// The paper draft and its export. The draft lists saved views; legends, results, the participant table, the checks,
// the Word file and the manifest are all built here from those views. Only the drawn figures come from the window, and
// each is checked for its size and content before it is written.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { buildPaper, emptyPaper, normalizePaper, printStyle, tableSelection, testRows, type PaperDraft, type PaperText, type PaperView } from '@core/paper'
import { paperBlocks, type DrawnFigure } from '@core/paperDocument'
import { buildDocx } from '@core/docx'
import { assertPlainSvg, figureSizeMm, FIGURE_WIDTHS, pngSize, withPngDpi } from '@core/figureSize'
import { summaryTableRows } from '@core/summaryTable'
import { buildBoardPackage, safeFolderName, type BoardKeyMode, type BoardPackage } from '@core/boardNotebook'
import { toCsv } from '@core/csv'
import type { DatasetSnapshot } from '@core/types'
import type { Project } from './project'
import { buildSnapshot } from './snapshot'
import { getView } from './views'
import { recordAnalysis, registerTotals } from './register'
import { chartRecord, keyFunction } from './exportService'
import { pngBytes, resolveCards, writeFolder } from './boardExport'
import { sha256 } from './importService'
import { chainHead } from './integrity'
import { APP_VERSION } from './version'

export const PAPER_EXPORT_SCHEMA = 'bari-paper-package/1'
const ROW = 'paper'
const APP = `BARI-CNS Research Workspace ${APP_VERSION}`

export interface PaperState {
  draft: PaperDraft
  text: PaperText
  updatedAt: string | null
}

// A snapshot as of a metadata version never changes; a paper needs a few at once, so the last ones are kept.
const snapshots = new WeakMap<Project, Map<string, DatasetSnapshot>>()
function snapshotOf(project: Project, versionId: string, asOf: number): DatasetSnapshot {
  let cache = snapshots.get(project)
  if (!cache) snapshots.set(project, (cache = new Map()))
  const key = `${versionId}@${asOf}`
  let s = cache.get(key)
  if (s) cache.delete(key)
  else s = buildSnapshot(project, versionId, asOf)
  cache.set(key, s)
  if (cache.size > 6) cache.delete(cache.keys().next().value!)
  return s
}

function readDraft(project: Project): { draft: PaperDraft; updatedAt: string | null } {
  const r = project.db.get<{ draft_json: string; updated_at: string }>('SELECT draft_json, updated_at FROM paper_draft WHERE id = ?', ROW)
  return r ? { draft: normalizePaper(JSON.parse(r.draft_json)), updatedAt: r.updated_at } : { draft: emptyPaper(), updatedAt: null }
}

function textOf(project: Project, draft: PaperDraft): PaperText {
  const views = new Map<string, PaperView | null>()
  return buildPaper({
    draft,
    viewOf: (id) => {
      if (!views.has(id)) views.set(id, getView(project, id))
      return views.get(id)!
    },
    snapshotOf: (versionId, asOf) => snapshotOf(project, versionId, asOf),
    currentMetadataVersion: project.metadataVersion(),
    register: registerTotals(project),
    app: APP
  })
}

export function getPaper(project: Project): PaperState {
  const { draft, updatedAt } = readDraft(project)
  return { draft, text: textOf(project, draft), updatedAt }
}

export function savePaper(project: Project, input: PaperDraft, author: string | null): PaperState {
  const draft = normalizePaper(input)
  const now = new Date().toISOString()
  project.db.transaction(() => {
    if (project.db.get('SELECT 1 FROM paper_draft WHERE id = ?', ROW)) project.db.run('UPDATE paper_draft SET draft_json = ?, updated_at = ? WHERE id = ?', JSON.stringify(draft), now, ROW)
    else {
      project.db.run('INSERT INTO paper_draft(id, draft_json, created_at, updated_at, author_label) VALUES (?,?,?,?,?)', ROW, JSON.stringify(draft), now, now, author)
      project.audit('paper.create', {}, author)
    }
  })
  return { draft, text: textOf(project, draft), updatedAt: now }
}

export interface PaperExportOptions {
  /** Add each figure's participant-level data (pseudonymous keys) and the Python code that redraws it. */
  includeData: boolean
  keyMode: BoardKeyMode
  /** Quasi-identifiers the researcher agreed to include in the data files. */
  confirmedQuasiIdentifiers: string[]
}

export interface PaperImage {
  figureId: string
  svg: string
  /** PNG data URL of the same drawing. */
  png: string
}

export interface PaperExportResult {
  folderName: string
  files: number
  figures: number
}

function dataPackage(project: Project, draft: PaperDraft, opts: PaperExportOptions, createdAt: string): BoardPackage {
  const ids = [...new Set(draft.figures.flatMap((f) => f.panels))]
  const cards = resolveCards(project, ids.map((viewId, i) => ({ id: viewId, kind: 'view', viewId, x: 0, y: i, w: 640, h: 480, text: null, style: null })), printStyle(draft.look))
  return buildBoardPackage({ boardName: draft.title.trim() || 'Paper', createdAt, appVersion: APP_VERSION, keyMode: opts.keyMode, keyFor: keyFunction(project, opts.keyMode), cards, inPaper: true })
}

const csv = (rows: (string | number | null)[][]) => strToU8('\ufeff' + toCsv(rows).text)

function readme(title: string, text: PaperText, withData: boolean): string {
  const list = (level: 'fix' | 'review') => text.checks.filter((c) => c.level === level).map((c) => `- ${c.title}. ${c.detail}`).join('\n')
  const fixes = list('fix')
  const reviews = list('review')
  return `# ${title || 'Paper draft'}

Made with ${APP}.

- \`Draft.docx\`: methods, results, Table 1, figures with legends, and the checks below. Text in square brackets needs your input.
- \`figures/\`: each figure as PDF (vector, for journals), PNG (600 dpi) and SVG (to edit in Illustrator or Inkscape), at its printed size with 7 pt text.
- \`tables/\`: Table 1, and group summaries and tests with full precision, as CSV.${text.tests.reported ? ' `All tests.csv` lists every test behind the paper, for the supplement.' : ''}
${withData ? '- `data and code/`: the rows behind each figure with pseudonymous participant keys, and Python code that redraws it. This is participant-level data: share it only as your ethics approval allows.\n' : ''}- \`manifest.json\`: which saved views, dataset and metadata versions each figure came from, with checksums.

Results are exploratory. They describe associations in the selected observations and do not establish cause or treatment effect.
${fixes ? `\n## Fix before submitting\n\n${fixes}\n` : ''}${reviews ? `\n## Decide before submitting\n\n${reviews}\n` : ''}`
}

/** Writes the paper folder at destDir, which must not exist yet. `toPdf` turns a checked SVG into a one-page PDF. */
export async function writePaper(
  project: Project,
  images: PaperImage[],
  opts: PaperExportOptions,
  destDir: string,
  author: string | null,
  toPdf: (svg: string, size: { width: number; height: number }) => Promise<Uint8Array>
): Promise<PaperExportResult> {
  if (existsSync(destDir)) throw new Error(`A file or folder named “${basename(destDir)}” already exists there. Choose another name.`)
  const { draft } = readDraft(project)
  // Every analysis the paper reports belongs in the register, even if the view was made in an earlier version.
  for (const id of new Set(draft.figures.flatMap((f) => f.panels))) {
    const v = getView(project, id)
    if (v?.spec.chart.analysis?.requested) recordAnalysis(project, { spec: v.spec.selection, chart: v.spec.chart, metadataVersion: v.metadataVersion, author })
  }
  const text = textOf(project, draft)
  const createdAt = new Date().toISOString()
  const drawn = new Map<string, DrawnFigure>()
  const out: Record<string, Uint8Array> = {}
  for (const f of text.figures) {
    const img = images.find((i) => i.figureId === f.id)
    if (!img) continue
    assertPlainSvg(img.svg)
    const size = figureSizeMm(img.svg)
    if (Math.abs(size.width - FIGURE_WIDTHS[f.width].mm) > 0.5) throw new Error(`Figure ${f.number} was not drawn at the width chosen for it. Try again.`)
    const raw = pngBytes(img.png)
    const px = pngSize(raw)
    if (Math.abs(px.width / px.height / (size.width / size.height) - 1) > 0.02) throw new Error(`The images of figure ${f.number} do not match. Try again.`)
    const png = withPngDpi(raw, px.width / (size.width / 25.4))
    drawn.set(f.id, { png, widthMm: size.width, heightMm: size.height })
    out[`figures/Figure ${f.number}.svg`] = strToU8(img.svg)
    out[`figures/Figure ${f.number}.png`] = png
    out[`figures/Figure ${f.number}.pdf`] = await toPdf(img.svg, size)
  }
  if (!drawn.size) throw new Error('There is no figure to export. Add a chart to the paper first.')
  if (text.table && !text.table.summary.problem) out['tables/Table 1.csv'] = csv(summaryTableRows(text.table.summary))
  for (const f of text.figures) for (const p of f.panels) if (p.content?.table) out[`tables/Figure ${f.number}${p.letter ?? ''} statistics.csv`] = csv(p.content.table)
  if (text.tests.reported) out['tables/All tests.csv'] = csv(testRows(text.figures))
  if (opts.includeData) {
    const pkg = dataPackage(project, draft, opts, createdAt)
    const blocking = pkg.quasiIdentifiers.filter((q) => !opts.confirmedQuasiIdentifiers.includes(q.key))
    if (blocking.length) throw new Error(`Confirm the possible identifiers in the data files first: ${blocking.map((q) => q.label).join(', ')}.`)
    for (const [name, content] of Object.entries(pkg.files)) out[`data and code/${name}`] = strToU8(content)
  }
  const title = draft.title.trim()
  const parts = buildDocx({ title: title || 'Paper draft', createdAt, app: APP, blocks: paperBlocks(title, text, drawn) })
  out['Draft.docx'] = zipSync(Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, typeof v === 'string' ? strToU8(v) : v])), { level: 6 })
  out['README.md'] = strToU8(readme(title, text, opts.includeData))

  const exportId = randomUUID()
  const files = Object.entries(out).map(([name, bytes]) => ({ name, sha256: sha256(bytes), bytes: bytes.byteLength })).sort((a, b) => a.name.localeCompare(b.name))
  const manifest = {
    schema: PAPER_EXPORT_SCHEMA, exportId, createdAt, app: APP_VERSION, title,
    participantLevelData: opts.includeData ? { participantKeys: opts.keyMode, confirmedQuasiIdentifiers: opts.confirmedQuasiIdentifiers } : null,
    figures: text.figures.map((f) => ({
      number: f.number, title: f.title, widthMm: FIGURE_WIDTHS[f.width].mm,
      panels: f.panels.map((p) => {
        const v = getView(project, p.viewId)
        return {
          letter: p.letter, viewId: p.viewId, datasetVersion: v?.datasetVersionNumber ?? null, metadataVersion: v?.metadataVersion ?? null,
          fingerprint: v ? chartRecord(project, { spec: v.spec.selection, chart: v.spec.chart, metadataVersion: v.metadataVersion }).provenance.fingerprint : null,
          rows: p.content?.rows ?? null, participants: p.content?.participants ?? null, tests: p.content?.tests.length ?? 0
        }
      })
    })),
    table: text.table && !text.table.summary.problem ? { viewId: draft.table!.viewId, visits: tableSelection(draft.table!, getView(project, draft.table!.viewId)!).visitIds, variables: text.table.summary.variables.map((v) => v.header) } : null,
    checks: text.checks.map((c) => ({ level: c.level, title: c.title, detail: c.detail })),
    integrity: { head: chainHead(project.db) },
    files
  }
  out['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2))
  writeFolder(destDir, out)
  const first = draft.figures[0] ? getView(project, draft.figures[0].panels[0]) : null
  project.db.transaction(() => {
    project.db.run(
      'INSERT INTO export_record(id, kind, dataset_version_id, metadata_version, file_name, manifest_json, created_at) VALUES (?,?,?,?,?,?,?)',
      exportId, 'paper', first?.datasetVersionId ?? null, first?.metadataVersion ?? null, basename(destDir), JSON.stringify(manifest), createdAt
    )
    project.audit('export.paper', { exportId, folder: basename(destDir), figures: drawn.size, tests: text.tests.reported, participantLevelData: opts.includeData, quasiIdentifiers: opts.includeData ? opts.confirmedQuasiIdentifiers : [] }, author)
  })
  return { folderName: basename(destDir), files: files.length + 1, figures: drawn.size }
}

export const paperFolderName = (project: Project) => safeFolderName(readDraft(project).draft.title.trim() || 'Paper draft')
