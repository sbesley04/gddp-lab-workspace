// Board notebook export: a folder with each chart's image, data, Python code and one Jupyter notebook.
// The board layout and its saved views are read from the database here, every selection is recomputed, and the data,
// code, notebook and manifest are built in this process. Only the drawn PNG images come from the renderer.
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { buildBoardPackage, type BoardCardInput, type BoardKeyMode, type BoardPackage, BOARD_EXPORT_SCHEMA } from '@core/boardNotebook'
import { normalizeChart } from '@core/chartStyle'
import type { ChartStyle, DatasetSnapshot } from '@core/types'
import type { Project } from './project'
import { getBoard } from './boards'
import { getView } from './views'
import { buildSnapshot } from './snapshot'
import { chartRecord, keyFunction } from './exportService'
import { sha256 } from './importService'
import { APP_VERSION } from './version'
import { chainHead } from './integrity'
import { removeTree } from './fsutil'

export interface BoardExportOptions {
  keyMode: BoardKeyMode
  /** Quasi-identifiers the researcher chose to include. Any other one a chart uses blocks the export. */
  confirmedQuasiIdentifiers: string[]
}

export interface BoardExportImages {
  /** PNG data URLs by card id, as drawn on the board. */
  cards: Record<string, string>
  /** The whole board as a PNG data URL. */
  board: string | null
}

export interface BoardExportPreview {
  boardName: string
  folderName: string
  charts: { number: number; name: string; type: string; rows: number; participants: number; datasetVersionNumber: number; metadataVersion: number }[]
  notes: number
  skipped: { title: string; reason: string }[]
  rows: number
  participants: number
  quasiIdentifiers: { key: string; label: string }[]
  blockingQuasiIdentifiers: string[]
  files: string[]
}

export interface LayoutCard {
  id: string
  kind: 'view' | 'note'
  viewId: string | null
  x: number
  y: number
  w: number
  h: number
  text: string | null
  style: ChartStyle | null
}

const MAX_IMAGE_BYTES = 30 * 1024 * 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** PNG bytes from a data URL, or an error: nothing but a PNG is written from the renderer. */
export function pngBytes(dataUrl: string): Buffer {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/]+=*)$/.exec(dataUrl)
  if (!m) throw new Error('A chart image is not a PNG.')
  const bytes = Buffer.from(m[1], 'base64')
  if (bytes.length > MAX_IMAGE_BYTES || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('A chart image is not a valid PNG.')
  return bytes
}

/** Reads each card's saved view, pinned snapshot and fingerprint. Used for boards and for the data behind a paper. */
export function resolveCards(project: Project, layoutCards: LayoutCard[], boardStyle: ChartStyle | null): BoardCardInput[] {
  const snapshots = new Map<string, DatasetSnapshot>()
  const snapshotOf = (versionId: string, asOf: number) => {
    const k = `${versionId}@${asOf}`
    if (!snapshots.has(k)) snapshots.set(k, buildSnapshot(project, versionId, asOf))
    return snapshots.get(k)!
  }
  return layoutCards.map((c) => {
    if (c.kind === 'note') return { kind: 'note', id: c.id, x: c.x, y: c.y, text: c.text ?? '' }
    const view = c.viewId ? getView(project, c.viewId) : null
    const style = c.style ?? boardStyle
    if (!view) return { kind: 'view', id: c.id, x: c.x, y: c.y, w: c.w, h: c.h, view: null, style, snapshot: null, fingerprint: null }
    let snapshot: DatasetSnapshot | null = null
    let fingerprint: string | null = null
    try {
      snapshot = snapshotOf(view.datasetVersionId, view.metadataVersion)
      const chart = normalizeChart(view.spec.chart)
      fingerprint = chartRecord(project, { spec: view.spec.selection, chart: style ? { ...chart, style } : chart, metadataVersion: view.metadataVersion }).provenance.fingerprint
    } catch {
      snapshot = null
    }
    return {
      kind: 'view', id: c.id, x: c.x, y: c.y, w: c.w, h: c.h, style, snapshot, fingerprint,
      view: { id: view.id, name: view.name, datasetVersionNumber: view.datasetVersionNumber, metadataVersion: view.metadataVersion, metadataChangedSince: view.metadataChangedSince, spec: view.spec }
    }
  })
}

function buildPackage(project: Project, boardId: string, opts: BoardExportOptions, images: Record<string, string> | undefined, createdAt: string): BoardPackage {
  const board = getBoard(project, boardId)
  if (!board) throw new Error('Board not found.')
  const layout = (board.layout ?? {}) as { cards?: LayoutCard[]; boardStyle?: ChartStyle | null }
  const cards = resolveCards(project, layout.cards ?? [], layout.boardStyle ?? null)
  return buildBoardPackage({
    boardName: board.name, createdAt, appVersion: APP_VERSION, keyMode: opts.keyMode,
    keyFor: keyFunction(project, opts.keyMode), cards, images
  })
}

function previewOf(pkg: BoardPackage, boardName: string, opts: BoardExportOptions, withImages: Set<string>): BoardExportPreview {
  const files = [
    pkg.notebookName, 'README.md', 'manifest.json', 'board.png',
    ...pkg.charts.flatMap((c) => [c.data, c.code, ...(c.type !== 'table' && withImages.has(c.cardId) ? [`charts/${c.slug}.png`] : [])])
  ]
  return {
    boardName,
    folderName: pkg.folderName,
    charts: pkg.charts.map((c) => ({ number: c.number, name: c.name, type: c.type, rows: c.rows, participants: c.participants, datasetVersionNumber: c.datasetVersionNumber, metadataVersion: c.metadataVersion })),
    notes: pkg.notes,
    skipped: pkg.skipped,
    rows: pkg.rows,
    participants: pkg.participants,
    quasiIdentifiers: pkg.quasiIdentifiers,
    blockingQuasiIdentifiers: pkg.quasiIdentifiers.map((q) => q.key).filter((k) => !opts.confirmedQuasiIdentifiers.includes(k)),
    files: files.sort()
  }
}

export function previewBoardExport(project: Project, boardId: string, opts: BoardExportOptions): BoardExportPreview {
  const board = getBoard(project, boardId)
  if (!board) throw new Error('Board not found.')
  // The preview's pseudonyms are never shown, so a random key is enough here.
  const pkg = buildPackage(project, boardId, { ...opts, keyMode: 'random_per_export' }, undefined, new Date().toISOString())
  const all = new Set(pkg.charts.map((c) => c.cardId))
  return previewOf(pkg, board.name, opts, all)
}

/** Writes files into a temporary folder beside destDir, then renames it, so a failed export leaves nothing behind. */
export function writeFolder(destDir: string, files: Record<string, Uint8Array>): void {
  const tmp = join(dirname(destDir), `.${basename(destDir)}.partial-${randomBytes(4).toString('hex')}`)
  try {
    for (const [name, bytes] of Object.entries(files)) {
      const path = join(tmp, ...name.split('/'))
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, bytes)
    }
    renameSync(tmp, destDir)
  } catch (e) {
    removeTree(tmp)
    throw e
  }
}

export interface BoardExportResult {
  folderName: string
  files: number
  charts: number
  skipped: number
}

/** Writes the export into a new folder at destDir, which must not exist yet. */
export function writeBoardExport(project: Project, boardId: string, opts: BoardExportOptions, images: BoardExportImages, destDir: string, author: string | null): BoardExportResult {
  if (existsSync(destDir)) throw new Error(`A file or folder named “${basename(destDir)}” already exists there. Choose another name.`)
  const createdAt = new Date().toISOString()
  const cardImages: Record<string, Buffer> = {}
  for (const [id, url] of Object.entries(images.cards)) cardImages[id] = pngBytes(url)
  const boardImage = images.board ? pngBytes(images.board) : null
  const pkg = buildPackage(project, boardId, opts, Object.fromEntries(Object.entries(cardImages).map(([id, b]) => [id, b.toString('base64')])), createdAt)
  const blocking = pkg.quasiIdentifiers.map((q) => q.key).filter((k) => !opts.confirmedQuasiIdentifiers.includes(k))
  if (blocking.length) throw new Error(`Review quasi-identifiers before export: ${pkg.quasiIdentifiers.filter((q) => blocking.includes(q.key)).map((q) => q.label).join(', ')}. Confirm them to include them.`)
  if (!pkg.charts.length) throw new Error('This board has no chart that can be exported.')

  const out: Record<string, Buffer> = {}
  for (const [name, text] of Object.entries(pkg.files)) out[name] = Buffer.from(text, 'utf8')
  for (const c of pkg.charts) if (c.image) out[c.image] = cardImages[c.cardId]
  if (boardImage) out['board.png'] = boardImage
  const listing = Object.entries(out)
    .map(([name, bytes]) => ({ name, sha256: sha256(bytes), bytes: bytes.byteLength }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const exportId = randomUUID()
  const board = getBoard(project, boardId)!
  const manifest = {
    schema: BOARD_EXPORT_SCHEMA,
    exportId,
    createdAt,
    app: APP_VERSION,
    board: { id: board.id, name: board.name },
    participantKeys: opts.keyMode,
    confirmedQuasiIdentifiers: pkg.quasiIdentifiers.map((q) => q.key),
    charts: pkg.charts.map((c) => {
      const card = (board.layout as { cards?: LayoutCard[] }).cards?.find((x) => x.id === c.cardId)
      const view = card?.viewId ? getView(project, card.viewId) : null
      return {
        number: c.number, name: c.name, type: c.type, viewId: view?.id ?? null, datasetVersionId: view?.datasetVersionId ?? null,
        datasetVersion: c.datasetVersionNumber, metadataVersion: c.metadataVersion, fingerprint: c.fingerprint, rows: c.rows, participants: c.participants,
        variables: c.variables, files: [c.data, c.code, ...(c.image ? [c.image] : [])]
      }
    }),
    skipped: pkg.skipped,
    integrity: { head: chainHead(project.db) },
    files: listing
  }
  out['manifest.json'] = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8')

  writeFolder(destDir, out)
  const versions = [...new Set(pkg.charts.map((c) => `${c.datasetVersionNumber}@${c.metadataVersion}`))]
  project.db.transaction(() => {
    project.db.run(
      'INSERT INTO export_record(id, kind, dataset_version_id, metadata_version, file_name, manifest_json, created_at) VALUES (?,?,?,?,?,?,?)',
      exportId, 'board', manifest.charts[0]?.datasetVersionId ?? null, pkg.charts[0]?.metadataVersion ?? null, basename(destDir),
      JSON.stringify({ ...manifest, files: listing }), createdAt
    )
    project.audit('export.board', { exportId, board: board.id, folder: basename(destDir), charts: pkg.charts.length, rows: pkg.rows, versions, keyMode: opts.keyMode, quasiIdentifiers: manifest.confirmedQuasiIdentifiers }, author)
  })
  return { folderName: basename(destDir), files: listing.length + 1, charts: pkg.charts.length, skipped: pkg.skipped.length }
}
