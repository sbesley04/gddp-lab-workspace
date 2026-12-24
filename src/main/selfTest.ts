// `--self-test [outDir]`: verifies an installed build end to end on bundled SYNTHETIC data in a temp folder.
// Useful for smoke-testing installers (including on Windows) without touching real projects.
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { removeTree } from './fsutil'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { unzipSync, strFromU8 } from 'fflate'
import { Project } from './project'
import { commitImport, parseSource, previewMapping, validate, datasetContentHash, sha256 } from './importService'
import { buildSnapshot } from './snapshot'
import { saveView, getView } from './views'
import { writeContextExport } from './exportService'
import { createBackup, restoreBackup } from './backup'
import { recordAnalysis } from './register'
import { verifyIntegrity } from './integrity'
import { savePaper, writePaper } from './paper'
import { solidPng } from './png'
import { computeSelection } from '@core/selection'
import { pcaPlot } from '@core/pca'
import { correlationFromSelection } from '@core/matrix'
import { composeFigure, FIGURE_WIDTHS, layoutFigure } from '@core/figureSize'
import { emptyPaper } from '@core/paper'
import { emptyFilter } from '@core/types'
import { APP_VERSION } from './version'

/** Writes a failure report and exits; used by the crash handler and watchdog in index.ts. */
export function abortSelfTest(outDir: string | undefined, reason: string): never {
  const report = { app: 'BARI-CNS Research Workspace', version: APP_VERSION, platform: `${process.platform}-${process.arch}`, at: new Date().toISOString(), ok: false, steps: [{ step: 'self-test aborted', ok: false, detail: reason }] }
  const text = JSON.stringify(report, null, 2)
  try {
    if (outDir && existsSync(outDir) && statSync(outDir).isDirectory()) writeFileSync(join(outDir, 'bari-self-test.json'), text)
  } catch {
    /* fall through to stdout */
  }
  process.stdout.write(text + '\n')
  process.exit(2)
}

/** The parts that need Electron, handed in by index.ts. */
export interface SelfTestElectron {
  uiSmoke: () => Promise<string>
  toPdf: Parameters<typeof writePaper>[5]
}

export async function runSelfTest(outDir: string | undefined, demoPath: string, electron?: SelfTestElectron): Promise<number> {
  const steps: { step: string; ok: boolean; detail?: string }[] = []
  const work = mkdtempSync(join(tmpdir(), 'bari-selftest-'))
  const check = (step: string, ok: boolean, detail?: string) => {
    steps.push({ step, ok, detail })
    // Progress on stdout so CI logs show exactly where a run stops.
    process.stdout.write(`[self-test] ${ok ? 'ok  ' : 'FAIL'} ${step}${detail ? ` — ${detail}` : ''}\n`)
    if (!ok) throw new Error(`${step} failed${detail ? `: ${detail}` : ''}`)
  }
  let code = 0
  try {
    let p = Project.create(work, 'Self test')
    check('create project', existsSync(join(p.dir, 'workspace.sqlite')))
    const src = parseSource(new Uint8Array(readFileSync(demoPath)), 'demo_workbook.xlsx')
    const sheet = src.wb.sheets[0].name
    const mp = previewMapping(p, src, sheet)
    const model = validate(src, { sheetName: sheet, headerRow: 1, participantColumn: mp.suggestion.participantColumn!, eventColumn: mp.suggestion.eventColumn })
    const { datasetVersionId } = commitImport(p, src, model, { authorLabel: 'self-test', carryOverFrom: null })
    const snap = buildSnapshot(p, datasetVersionId)
    check('import synthetic workbook', snap.rows.length === 24 && snap.variables.length === 23, `${snap.rows.length} rows, ${snap.variables.length} columns`)
    const il6 = snap.variables.find((v) => v.header === 'IL6')!
    const spec = { datasetVersionId, visitIds: 'all' as const, participantIds: null, qc: { exclude: ['sample_warning' as const] }, filter: emptyFilter() }
    const sel = computeSelection(snap, spec)
    const view = saveView(p, { name: 'self-test', description: null, metadataVersion: p.metadataVersion(), author: null, spec: { schema: 1, selection: spec, chart: { type: 'distribution', measureKey: il6.key, compareKey: null, groupKey: null, xScale: 'linear', yScale: 'linear', tableColumns: [] }, transformations: [], missingDataPolicy: 'exclude-missing' } })
    const hash = datasetContentHash(p, datasetVersionId)
    p.close()
    p = Project.open(join(work, 'Self test.bariproj'))
    const v2 = getView(p, view.id)!
    const sel2 = computeSelection(buildSnapshot(p, datasetVersionId, v2.metadataVersion), v2.spec.selection)
    check('saved view reproduces after reopen', JSON.stringify(sel2.rows) === JSON.stringify(sel.rows))
    const zipPath = join(work, 'context.zip')
    writeContextExport(p, spec, { variableKeys: [il6.key], confirmedQuasiIdentifiers: [], participantKeyMode: 'project_pseudonym', includeCommentText: false, analysisQuestion: 'self-test' }, v2.metadataVersion, zipPath, null)
    const files = unzipSync(new Uint8Array(readFileSync(zipPath)))
    const manifest = JSON.parse(strFromU8(files['manifest.json']))
    check('context export checksums', manifest.files.every((f: any) => sha256(files[f.name]) === f.sha256))
    check('analysis log in export', strFromU8(files['analysis_log.R']).includes(`# chain fingerprint: ${manifest.analysisLog.fingerprint}`))
    const numeric = snap.variables.filter((v) => v.role === 'measure' && v.kind === 'numeric').slice(0, 6)
    const plot = pcaPlot(sel, numeric, null)
    const corr = correlationFromSelection(sel, numeric, 'spearman')
    check('PCA and correlation matrix compute', !!plot.result && corr.r.every((row) => row.every((r) => r === null || Math.abs(r) <= 1)), plot.result ? `${plot.result.n} complete rows, ${numeric.length} variables` : plot.error ?? '')
    const tnf = snap.variables.find((v) => v.header === 'TNF')
    if (tnf) {
      const scatter = { type: 'scatter' as const, measureKey: il6.key, compareKey: tnf.key, groupKey: null, xScale: 'linear' as const, yScale: 'linear' as const, tableColumns: [] }
      const first = recordAnalysis(p, { spec, chart: scatter, metadataVersion: v2.metadataVersion, author: null })
      const again = recordAnalysis(p, { spec, chart: scatter, metadataVersion: v2.metadataVersion, author: null })
      check('analysis register records each analysis once', first.recorded && !again.recorded && again.totals.analyses === 1 && again.totals.tests === first.tests, `${first.tests} p-values`)
      if (electron) {
        // One figure with a plain drawing. What differs between computers is the PDF, printed by a hidden window.
        const shown = saveView(p, { name: 'self-test figure', description: null, metadataVersion: v2.metadataVersion, author: null, spec: { schema: 1, selection: spec, chart: { ...scatter, analysis: { requested: true, fitLine: true, confidenceBand: true, predictionBand: false, meanCi: false } }, transformations: [], missingDataPolicy: 'exclude-missing' } })
        savePaper(p, { ...emptyPaper(), title: 'Self test', figures: [{ id: 'f1', title: null, width: 'single', panels: [shown.id] }] }, null)
        const l = layoutFigure('single', [null])
        const svg = composeFigure(l, l.panels.map((a) => `<svg xmlns="http://www.w3.org/2000/svg" width="${a.w}" height="${a.h}"><text x="20" y="40" font-family="Arial, Helvetica, sans-serif" font-size="12">Self test</text></svg>`))
        const png = `data:image/png;base64,${Buffer.from(solidPng(Math.round(l.widthPx), Math.round(l.heightPx))).toString('base64')}`
        const dir = join(work, 'paper')
        await writePaper(p, [{ figureId: 'f1', svg, png }], { includeData: false, keyMode: 'project_pseudonym', confirmedQuasiIdentifiers: [] }, dir, null, electron.toPdf)
        const listed = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).files as { name: string; sha256: string }[]
        const pdf = readFileSync(join(dir, 'figures', 'Figure 1.pdf')).toString('latin1')
        const width = Number(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)/.exec(pdf)?.[1])
        const word = strFromU8(unzipSync(new Uint8Array(readFileSync(join(dir, 'Draft.docx'))))['word/document.xml'])
        const wrong = [
          listed.every((f) => sha256(new Uint8Array(readFileSync(join(dir, ...f.name.split('/'))))) === f.sha256) ? '' : 'a file does not match its checksum',
          pdf.startsWith('%PDF-') && pdf.match(/\/Type\s*\/Page\b/g)?.length === 1 ? '' : 'the PDF is not one page',
          Math.abs((width / 72) * 25.4 - FIGURE_WIDTHS.single.mm) < 1 ? '' : `the PDF is ${width} points wide`,
          pdf.includes('/Font') ? '' : 'the PDF has no text',
          word.includes('Self test') && word.includes('Figure 1') ? '' : 'the Word draft has no title or legend'
        ].filter(Boolean)
        check('paper exports as Word, PDF, images and tables', !wrong.length, wrong.join('; ') || `${listed.length} files; PDF ${Math.round((width / 72) * 25.4)} mm wide`)
      }
    }
    const records = verifyIntegrity(p.db)
    check('audit log, revisions and analysis register verify against their hash chain', records.ok && records.entries > 0, `${records.entries} entries${records.problems[0] ? `; ${records.problems[0].detail}` : ''}`)
    const backupPath = join(work, 'backup.zip')
    await createBackup(p, backupPath, null)
    p.close()
    const restored = restoreBackup(backupPath, work, 'Restored')
    const p3 = Project.open(restored.dir)
    check('backup/restore preserves observations', datasetContentHash(p3, datasetVersionId) === hash)
    p3.close()
    if (electron) check('user interface loads', true, await electron.uiSmoke())
  } catch (e) {
    code = 1
    if (!steps.some((s) => !s.ok)) {
      steps.push({ step: 'unexpected error', ok: false, detail: (e as Error).message })
      process.stdout.write(`[self-test] FAIL unexpected error — ${(e as Error).message}\n`)
    }
  } finally {
    // Cleanup is checked too: a temp folder that cannot be removed is a real bug (e.g. read-only files on Windows).
    try {
      removeTree(work)
      check('temporary files removed', true)
    } catch (e) {
      code = 1
      steps.push({ step: 'temporary files removed', ok: false, detail: (e as Error).message })
    }
  }
  const report = { app: 'BARI-CNS Research Workspace', version: APP_VERSION, platform: `${process.platform}-${process.arch}`, at: new Date().toISOString(), ok: code === 0, steps }
  const text = JSON.stringify(report, null, 2)
  if (outDir && existsSync(outDir) && statSync(outDir).isDirectory()) writeFileSync(join(outDir, 'bari-self-test.json'), text)
  else process.stdout.write(text + '\n')
  return code
}
