// Board notebook export: the generator's files, the data written for each chart and the notebook structure.
// tests/boardNotebookPython.test.ts runs the generated code and checks what it draws against the app.
import { describe, expect, it } from 'vitest'
import { buildBoardPackage, chartCsv, safeFolderName, slugify } from '@core/boardNotebook'
import { comment, py } from '@core/boardNotebookPython'
import { computeSelection } from '@core/selection'
import { boardInput, boardSnapshot, baseline, keyFor } from './boardFixture'

const snap = boardSnapshot()
const pkg = buildBoardPackage(boardInput(snap))

describe('buildBoardPackage', () => {
  it('writes a notebook, a README and, per chart, a CSV and a Python file', () => {
    expect(pkg.charts).toHaveLength(15)
    expect(pkg.notes).toBe(1)
    expect(pkg.skipped).toEqual([{ title: 'Deleted view', reason: 'The saved view on this card was deleted.' }])
    const names = Object.keys(pkg.files).sort()
    expect(names).toContain('README.md')
    expect(names).toContain(pkg.notebookName)
    for (const c of pkg.charts) {
      expect(names).toContain(c.data)
      expect(names).toContain(c.code)
      expect(c.slug).toMatch(/^\d\d-[a-z0-9-]+$/)
    }
    expect(pkg.charts.map((c) => c.type)).toEqual(['distribution', 'distribution', 'distribution', 'distribution', 'histogram', 'histogram', 'scatter', 'scatter', 'scatter', 'scatter', 'pca', 'correlation', 'correlation', 'heatmap', 'table'])
    // Cards are numbered in reading order (top to bottom, then left to right).
    expect(pkg.charts[0].name).toBe('Box by group, coloured')
    expect(pkg.charts[1].name).toBe('Box, log axis + bounds')
    expect(pkg.charts.find((c) => c.type === 'table')!.image).toBeNull()
    expect(pkg.charts[0].image).toBe(`charts/${pkg.charts[0].slug}.png`)
  })

  it('never writes a study participant ID', () => {
    const ids = [...new Set(snap.rows.map((r) => r.participantId))]
    for (const [name, text] of Object.entries(pkg.files)) for (const id of ids) expect(text.includes(`${id},`) || text.includes(`"${id}"`), `${id} in ${name}`).toBe(false)
    expect(pkg.files[pkg.charts[0].data]).toMatch(/^participant,visit,visit_order,/)
    expect(pkg.files[pkg.charts[0].data].split('\r\n')[1]).toMatch(/^P-[0-9A-F]{10},Baseline,1,/)
  })

  it('writes exactly the selected rows, keeping missing, censored and text values as such', () => {
    const sel = computeSelection(snap, baseline(snap, { visitIds: 'all' }))
    const csv = chartCsv(sel, ['n1'], keyFor).trimEnd().split('\r\n')
    expect(csv[0]).toBe('participant,visit,visit_order,n1,n1__kind,n1__raw,n1__qc')
    expect(csv.length - 1).toBe(sel.rows.length)
    const kinds = new Map<string, number>()
    sel.rows.forEach((row, i) => {
      const cells = csv[i + 1].split(',')
      const v = snap.values[1][row]
      kinds.set(v.k, (kinds.get(v.k) ?? 0) + 1)
      expect(cells[4]).toBe(v.k)
      if (v.k === 'number') expect(Number(cells[3])).toBe(v.v)
      else expect(cells[3]).toBe('') // never a number for missing, censored or text
      if (v.k === 'missing') expect(cells[5]).toBe('')
      if (v.k === 'censored') expect(cells[5]).toBe(v.raw)
    })
    expect(kinds.get('censored')).toBeGreaterThan(0)
    expect(kinds.get('missing')).toBeGreaterThan(0)
    expect(kinds.get('text')).toBeGreaterThan(0)
  })

  it('records QC categories but leaves curator-rejected flags out', () => {
    const s = boardSnapshot()
    s.flags = [
      { row: 0, variable: 0, kind: 'qc_sample', status: 'legend_exact', category: 'sample_warning', formatKey: 'f', detail: '' },
      { row: 0, variable: 0, kind: 'qc_sample', status: 'curator_rejected', category: 'target_warning', formatKey: 'f', detail: '' },
      { row: 0, variable: 0, kind: 'cell_source', status: 'legend_exact', category: null, formatKey: 'f', detail: '' }
    ]
    const sel = computeSelection(s, baseline(s))
    expect(chartCsv(sel, ['n0'], keyFor).split('\r\n')[1].split(',')[6]).toBe('sample_warning')
  })

  it('builds a valid nbformat 4 notebook with the images attached and notes as Markdown', () => {
    const nb = JSON.parse(pkg.files[pkg.notebookName])
    expect(nb.nbformat).toBe(4)
    expect(nb.nbformat_minor).toBe(5)
    const ids = nb.cells.map((c: { id: string }) => c.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9-_]{1,64}$/)
    const code = nb.cells.filter((c: { cell_type: string }) => c.cell_type === 'code')
    expect(code).toHaveLength(15)
    for (const c of code) {
      expect(c.outputs).toEqual([])
      expect(c.execution_count).toBeNull()
    }
    const withImages = nb.cells.filter((c: { attachments?: object }) => c.attachments)
    expect(withImages).toHaveLength(14)
    expect(Object.values(withImages[0].attachments)[0]).toHaveProperty('image/png')
    const text = nb.cells.map((c: { source: string[] }) => c.source.join('')).join('\n')
    expect(text).toContain('> Compare \\*these\\* \\<b\\>two\\</b\\>')
    expect(text).toContain('- Deleted view: The saved view on this card was deleted.')
    // A pasted cell is self-contained: it sets DATA_DIR and reads its own CSV.
    for (const c of pkg.charts) {
      const src = pkg.files[c.code]
      expect(src).toContain('DATA_DIR = Path(".")')
      expect(src).toContain(`pd.read_csv(DATA_DIR / "${c.data}"`)
      expect(src).toContain('QC_EXCLUDE = {"curator_exclusion"')
    }
  })

  it('keeps workbook text out of code: labels are string literals and comments cannot break a line', () => {
    const src = pkg.files[pkg.charts[0].code]
    expect(src).toContain('TITLE = "IL-6 \\"plasma\\" \\\\ test (pg/mL)"')
    for (const line of pkg.files[pkg.charts[1].code].split('\n')) expect(line.startsWith('line two')).toBe(false)
    expect(comment('a\nimport os b')).toBe('# a import os b')
    expect(py({ a: [1, null, true, 'x"y'] })).toBe('{"a": [1, None, True, "x\\"y"]}')
  })

  it('makes safe file and folder names', () => {
    expect(slugify('IL-6 by group (Baseline) ✓')).toBe('il-6-by-group-baseline')
    expect(slugify('***')).toBe('chart')
    expect(slugify('Ünïcode naïve')).toBe('unicode-naive')
    expect(safeFolderName('Cytokines: "baseline" / follow-up')).toBe('Cytokines- -baseline- - follow-up')
    expect(safeFolderName('trailing dots...')).toBe('trailing dots')
    expect(pkg.folderName).toBe('Cytokines- -baseline- - follow-up')
  })

  it('skips charts it cannot draw and says why', () => {
    const input = boardInput(snap, false)
    const v = input.cards[0]
    if (v.kind !== 'view' || !v.view) throw new Error('fixture')
    input.cards = [
      { ...v, id: 'pca', view: { ...v.view, name: 'Bad PCA', spec: { ...v.view.spec, chart: { ...v.view.spec.chart, type: 'pca', variableSet: ['n0'] } } } },
      { ...v, id: 'empty', view: { ...v.view, name: 'Empty', spec: { ...v.view.spec, selection: { ...v.view.spec.selection, visitIds: [] } } } }
    ]
    const p = buildBoardPackage(input)
    expect(p.charts).toHaveLength(0)
    expect(p.skipped).toEqual([{ title: 'Bad PCA', reason: 'Choose at least two variables.' }, { title: 'Empty', reason: 'Its selection contains no rows.' }])
  })

  it('lists quasi-identifiers that the charts use', () => {
    const s = boardSnapshot()
    s.variables.find((v) => v.key === 'c0')!.quasiIdentifier = true
    expect(buildBoardPackage(boardInput(s, false)).quasiIdentifiers).toEqual([{ key: 'c0', label: 'c0' }])
    // One that only a cohort filter tests is written out with the filter, so it is listed too.
    const input = boardInput(boardSnapshot(), false)
    const card = input.cards.find((c) => c.kind === 'view' && c.view?.spec.chart.type === 'distribution' && c.view.spec.chart.measureKey !== 'n5')!
    if (card.kind !== 'view') throw new Error('not a view')
    card.snapshot!.variables.find((v) => v.key === 'n5')!.quasiIdentifier = true
    card.view!.spec.selection.filter = { type: 'group', id: 'r', op: 'and', children: [{ type: 'cond', id: 'c', variableKey: 'n5', test: { kind: 'present' }, onMissing: 'exclude' }] }
    expect(buildBoardPackage({ ...input, cards: [card] }).quasiIdentifiers).toEqual([{ key: 'n5', label: 'n5' }])
  })
})
