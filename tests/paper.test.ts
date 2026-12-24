// The text side of a paper: legends, Table 1, checks, figure geometry and the Word file. Expected values are worked
// out by hand from a small table, so the text is not checked against the code that writes it.
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { crc32 } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { classifyValue } from '@core/values'
import { emptyFilter, type ChartConfig, type DatasetSnapshot, type SavedViewSpec, type SelectionSpec } from '@core/types'
import { panelContent } from '@core/figureText'
import { summaryTable, summaryTableRows } from '@core/summaryTable'
import { buildPaper, emptyPaper, normalizePaper, printStyle, testRows, type PaperDraft, type PaperView } from '@core/paper'
import { paperBlocks } from '@core/paperDocument'
import { buildDocx, xmlText } from '@core/docx'
import { assertPlainSvg, composeFigure, figureSizeMm, layoutFigure, mmToPx, pngScale, pngSize, withPngDpi } from '@core/figureSize'
import { countPercent, decimalsFor, listText, num, pText } from '@core/reportFormat'
import { boardSnapshot, boardViews } from './boardFixture'
import { variable } from './synthetic'
import { solidPng } from '../src/main/png'

const confirmed = (value: string) => ({ value, status: 'confirmed' as const, provenance: 'Curator', revisionId: null })

/** Eight participants at Baseline; the first two also come back at Month 6. */
function small(): DatasetSnapshot {
  const rows = [...Array(8).keys()].map((i) => ({ index: i, rowNumber: i + 2, participantId: `SYN-${i}`, visitId: 'v0' }))
  rows.push({ index: 8, rowNumber: 10, participantId: 'SYN-0', visitId: 'v1' }, { index: 9, rowNumber: 11, participantId: 'SYN-1', visitId: 'v1' })
  const crp = variable(0, 'crp', 'numeric')
  crp.meta.displayLabel = confirmed('CRP\n(serum)')
  crp.meta.unit = confirmed('mg/L')
  const arm = variable(1, 'arm', 'categorical', ['A', 'B'])
  arm.meta.displayLabel = confirmed('Arm')
  const smoker = variable(2, 'smoker', 'numeric')
  const col = (xs: (string | number | null)[]) => xs.map((x) => classifyValue(x))
  return {
    datasetVersionId: 'd1', versionNumber: 3, sourceFileName: 'SECRET-file.xlsx', sourceSha256: 'f'.repeat(64), sheetName: 'SECRET-sheet', importedAt: '', sourceKind: 'xlsx', metadataVersion: 5,
    visits: [{ id: 'v0', name: 'Baseline', order: 1, actualDate: null }, { id: 'v1', name: 'Month 6', order: 2, actualDate: null }],
    rows, variables: [crp, arm, smoker],
    values: [
      col([1, 2, 3, 6, 5, 7, '<0.5', null, 9, 9]),
      col(['A', 'A', 'A', 'B', 'B', 'B', 'A', 'B', 'A', 'A']),
      col([0, 1, 1, 0, 0, null, 1, 0, 0, 0])
    ],
    // Row 3 (6 mg/L, arm B) is flagged but included; nothing is excluded.
    flags: [{ row: 3, variable: 0, kind: 'qc_sample', status: 'legend_exact', category: 'sample_warning', formatKey: 'f', detail: '' }], annotations: []
  }
}

const sel = (extra: Partial<SelectionSpec> = {}): SelectionSpec => ({ datasetVersionId: 'd1', visitIds: ['v0'], participantIds: null, qc: { exclude: ['curator_exclusion'] }, filter: emptyFilter(), ...extra })
const chart = (c: Partial<ChartConfig>): ChartConfig => ({ type: 'distribution', measureKey: 'crp', compareKey: null, groupKey: 'arm', xScale: 'linear', yScale: 'linear', tableColumns: [], ...c })
const asked = { requested: true, fitLine: true, confidenceBand: true, predictionBand: false, meanCi: true }

describe('report numbers', () => {
  it('rounds by the spread, keeps a true minus and never prints p = 0', () => {
    expect(decimalsFor(3.29927)).toBe(1)
    expect(decimalsFor(0.0123)).toBe(3)
    expect(decimalsFor(250)).toBe(0)
    expect(num(-1.25, 1)).toMatch(/^−1\.[23]$/)
    expect(num(-0.001, 1)).toBe('0.0')
    expect([pText(0.0471), pText(0.0002), pText(0.99999)]).toEqual(['p = .047', 'p < .001', 'p > .999'])
    expect(countPercent(1, 3)).toBe('1 (33%)')
    expect(listText(['a', 'b', 'c'])).toBe('a, b and c')
  })
  it('never rounds away a difference in very large or very small numbers', () => {
    expect([num(1010345, decimalsFor(668)), num(995267.4, decimalsFor(668))]).toEqual(['1010345', '995267'])
    expect(decimalsFor(3e-7)).toBe(8)
    expect([num(2.1e-6, 8), num(-3.04e-7, 8), num(0, 8)]).toEqual(['2.10 × 10⁻⁶', '−3.0 × 10⁻⁷', '0.000000'])
    expect(num(1.5e16, 0)).toBe('1.500000000000000 × 10¹⁶')
  })
})

describe('panelContent', () => {
  it('treats a real category that starts with a bracket as a group, not as missing', () => {
    const s = small()
    s.values[1] = s.values[1].map((v) => (v.k === 'text' && v.raw === 'A' ? classifyValue('(placebo)') : v))
    s.variables[1].categories = ['(placebo)', 'B']
    const c = panelContent(s, sel(), chart({}))
    expect(c.legend.join(' ')).toContain('n = 3 ((placebo)), 3 (B).')
    expect(c.groupSizes).toEqual([{ label: '(placebo)', n: 3 }, { label: 'B', n: 3 }])
  })
  it('says what is drawn, who is left out and what is flagged', () => {
    const c = panelContent(small(), sel(), chart({}))
    expect(c.title).toBe('CRP (serum) by Arm')
    const legend = c.legend.join(' ')
    expect(legend).toContain('Each point is one participant.')
    expect(legend).toContain('n = 3 (A), 3 (B).')
    expect(legend).toContain('Data are from Baseline.')
    expect(legend).toContain('Not shown: 1 missing and 1 censored')
    expect(legend).toContain('The triangle marks 1 value with a quality-control flag')
    // A: 1, 2, 3. B: 5, 6, 7. SD is 1 in both.
    expect(c.results.join(' ')).toContain('A: n = 3, mean 2.0 (SD 1.0), median 2.0 (IQR 1.5 to 2.5); B: n = 3, mean 6.0 (SD 1.0), median 6.0 (IQR 5.5 to 6.5)')
    expect(c.tests).toEqual([])
    expect(legend + c.results.join(' ')).not.toMatch(/test|p [=<]/)
    expect(c.groupSizes).toEqual([{ label: 'A', n: 3 }, { label: 'B', n: 3 }])
    expect(c.censored).toEqual(['CRP (serum), A']) // 1 of 4 measured values
  })

  it('reports tests only when they were computed, and never for repeated visits', () => {
    const c = panelContent(small(), sel(), chart({ analysis: asked }))
    // Means 2 and 6, SD 1, n 3: difference −4, SE √(2/3), t = −4.899, df 4.
    expect(c.legend.join(' ')).toContain('mean difference (A − B) −4.0')
    expect(c.legend.join(' ')).toContain('t(4.0) = −4.90')
    expect(c.tests.length).toBeGreaterThan(0)
    const pooled = panelContent(small(), sel({ visitIds: 'all' }), chart({ analysis: asked }))
    expect(pooled.blocked).toBe(true)
    expect(pooled.tests).toEqual([])
    expect(pooled.legend.join(' ')).toContain('8 observations from 6 participants')
    expect(pooled.legend.join(' ')).toContain('No test is reported')
    expect(JSON.stringify([pooled.legend, pooled.results])).not.toMatch(/p [=<>]/)
  })

  it('names only the visits its values come from', () => {
    // CRP missing at Month 6: with every visit selected, the figure still shows Baseline only and pools nothing.
    const s = small()
    s.values[0] = s.values[0].map((v, i) => (i >= 8 ? classifyValue(null) : v))
    const legend = panelContent(s, sel({ visitIds: 'all' }), chart({})).legend.join(' ')
    expect(legend).toContain('Data are from Baseline.')
    expect(legend).not.toContain('pooled')
    for (const type of ['correlation', 'heatmap'] as const) {
      s.values[2] = s.values[2].map((v, i) => (i >= 8 ? classifyValue(null) : v))
      expect(panelContent(s, sel({ visitIds: 'all' }), chart({ type, variableSet: ['crp', 'smoker'] })).legend.join(' '), type).toContain('Data are from Baseline.')
    }
  })

  it('says when a correlation uses log10 values', () => {
    const s = small()
    s.values[2] = [1, 2, 4, 8, 16, 32, 64, 128, 1, 1].map((v) => classifyValue(v))
    const log = panelContent(s, sel(), chart({ type: 'scatter', compareKey: 'smoker', xScale: 'log', yScale: 'log', analysis: asked }))
    expect(log.results.join(' ')).toMatch(/Pearson's r\(4\) = [^;]*\(log10 of both measures\); Spearman/)
    expect(log.methods).toContain('logAxis')
    const linear = panelContent(s, sel(), chart({ type: 'scatter', compareKey: 'smoker', analysis: asked }))
    expect(linear.results.join(' ')).not.toContain('log10')
    expect(linear.methods).not.toContain('logAxis')
  })

  it('counts values hidden by a log axis or axis limits', () => {
    const s = small()
    s.values[0][0] = classifyValue(0)
    const c = panelContent(s, sel(), chart({ yScale: 'log', yMax: 6.5 }))
    expect(c.hiddenByAxes).toBe(2)
    expect(c.legend.join(' ')).toContain('1 zero or negative on the logarithmic axis and 1 beyond the axis limits')
    expect(c.legend.join(' ')).toContain('No box is drawn for a group with a zero or negative value.')
  })

  it('writes one-line text without identifiers for every chart type, and refuses a table', () => {
    const s = boardSnapshot()
    for (const v of boardViews(s)) {
      const c = panelContent(s, v.selection, v.chart)
      const text = JSON.stringify([c.title, c.legend, c.results, c.table])
      expect(text, v.name).not.toMatch(/SYN-\d|\\n|undefined|NaN|\(\(/)
      expect(!!c.problem, v.name).toBe(v.chart.type === 'table')
      if (!c.problem) expect(c.legend.length, v.name).toBeGreaterThan(0)
    }
  })
})

describe('summaryTable', () => {
  const spec = (extra = {}) => ({ selection: sel(), groupKey: 'arm', variableKeys: ['crp', 'smoker'], style: 'both' as const, ...extra })
  it('counts each participant once and lists what was left out', () => {
    const t = summaryTable(small(), spec())
    expect(summaryTableRows(t)).toEqual([
      ['', 'A (n = 4)', 'B (n = 4)', 'All (n = 8)'],
      ['CRP (serum), mg/L, mean (SD)', '2.0 (1.0)', '6.0 (1.0)', '4.0 (2.4)'],
      ['CRP (serum), mg/L, median [IQR]', '2.0 [1.5, 2.5]', '6.0 [5.5, 6.5]', '4.0 [2.3, 5.8]'],
      ['  Below or above a limit, left out', '1 (25%)', '0 (0%)', '1 (14%)'],
      ['  Missing', '0', '1', '1'],
      ['smoker, n (%)', '', '', ''],
      ['  0', '1 (25%)', '3 (100%)', '4 (57%)'],
      ['  1', '3 (75%)', '0 (0%)', '3 (43%)'],
      ['  Missing', '0', '1', '1']
    ])
    expect(t.notes.join(' ')).toMatch(/More than 15% of the values of CRP \(serum\).*biased/)
    expect(t.smallestCount).toBe(1)
    expect(JSON.stringify(t.rows)).not.toMatch(/p [=<]/)
  })
  it('refuses repeated visits instead of counting people twice', () => {
    const t = summaryTable(small(), spec({ selection: sel({ visitIds: 'all' }) }))
    expect(t.problem).toMatch(/2 of 8 participants have more than one visit/)
    expect(t.rows).toEqual([])
  })
})

const view = (id: string, c: Partial<ChartConfig>, s: Partial<SelectionSpec> = {}): PaperView => ({
  id, name: id, datasetVersionNumber: 3, metadataVersion: 5, spec: { schema: 1, selection: sel(s), chart: chart(c), transformations: [], missingDataPolicy: 'exclude' } as SavedViewSpec
})
const bySex = { type: 'group' as const, id: 'r', op: 'and' as const, children: [{ type: 'cond' as const, id: 'c', variableKey: 'arm', test: { kind: 'in' as const, values: ['A'] }, onMissing: 'exclude' as const }] }
const views = [view('hist', { analysis: asked, distStyle: 'histogram' }), view('xy', { type: 'scatter', compareKey: 'smoker' }), view('corr', { type: 'correlation', variableSet: ['crp', 'smoker'] }), view('heat', { type: 'heatmap', variableSet: ['crp', 'smoker'] }), view('filtered', { groupKey: null }, { filter: bySex }), view('later', {}, { visitIds: ['v1'] }), { ...view('old', {}), datasetVersionNumber: 2, spec: { ...view('old', {}).spec, selection: sel({ datasetVersionId: 'd0' }) } },
  view('box', { analysis: asked }), view('plain', {}), view('pooled', { analysis: asked }, { visitIds: 'all' }), view('table', { type: 'table', tableColumns: ['crp'] }), view('dose', { measureKey: 'smoker' })]
const build = (draft: Partial<PaperDraft>, o: { current?: DatasetSnapshot; tests?: number } = {}) =>
  buildPaper({
    draft: { ...emptyPaper(), ...draft }, viewOf: (id) => views.find((v) => v.id === id) ?? null,
    snapshotOf: (_, asOf) => (asOf === 5 ? small() : o.current ?? small()), currentMetadataVersion: o.current ? 9 : 5, register: { analyses: 4, tests: o.tests ?? 30 }, app: 'App 1'
  })
const fig = (id: string, panels: string[]) => ({ id, title: null, width: 'single' as const, panels })
const ids = (t: ReturnType<typeof build>) => t.checks.map((c) => c.id)

describe('buildPaper', () => {
  it('numbers figures, letters panels and says each method once', () => {
    const t = build({ figures: [fig('f1', ['box']), fig('f2', ['box', 'plain'])] })
    expect(t.figures.map((f) => [f.number, f.panels.map((p) => p.letter)])).toEqual([[1, [null]], [2, ['A', 'B']]])
    expect(t.figures[1].legend).toMatch(/^\(A\) CRP \(serum\) by Arm\. .* \(B\) CRP/)
    expect(t.methods.join(' ').match(/Welch's t-test \(mean difference/g)).toHaveLength(1)
    expect(t.results[0]).toMatch(/\(Figure 1\)\.$/)
    // The same view in two figures is one analysis.
    const own = panelContent(small(), sel(), chart({ analysis: asked })).tests.length
    expect(t.tests).toEqual({ reported: own, project: 30, analyses: 4 })
    expect(JSON.stringify(t)).not.toMatch(/SECRET|SYN-\d/)
  })

  it('lists what stands between the draft and submission', () => {
    const t = build({ figures: [fig('f1', ['box']), fig('f2', ['pooled']), fig('f3', ['deleted']), fig('f4', ['table']), fig('f5', ['dose'])] })
    expect(ids(t)).toEqual(expect.arrayContaining(['blocked-f2-pooled', 'gone-f3-deleted', 'problem-f4-table', 'units', 'censored', 'flags', 'small', 'selections', 'tests', 'statistician']))
    expect(t.checks.find((c) => c.id === 'units')!.detail).toContain('Axis titles read')
    // Only quantities need a unit: not the group, and not a 0/1 code counted in Table 1.
    expect(t.checks.find((c) => c.id === 'units')!.title).toBe('1 measure has no unit')
    const coded = build({ figures: [fig('f1', ['box'])], table: { viewId: 'box', visitId: 'v0', groupKey: 'arm', variableKeys: ['smoker'], style: 'mean' } })
    expect(ids(coded)).not.toContain('units')
    const levels = t.checks.map((c) => c.level)
    expect(levels.lastIndexOf('fix')).toBeLessThan(levels.indexOf('review'))
  })

  it('offers an update only when later edits change the figure', () => {
    expect(ids(build({ figures: [fig('f1', ['plain'])] }, { current: small() }))).not.toContain('stale-f1-plain')
    const renamed = small()
    renamed.variables[0].meta.displayLabel = confirmed('C-reactive protein')
    expect(ids(build({ figures: [fig('f1', ['plain'])] }, { current: renamed }))).toContain('stale-f1-plain')
  })

  it('notices a later unit, definition, label or exclusion on every kind of chart', () => {
    const edits: [string, (s: DatasetSnapshot) => void][] = [
      ['unit', (s) => { s.variables[2].meta.unit = confirmed('mg') }],
      ['definition', (s) => { s.variables[2].meta.definition = confirmed('Smokes daily') }],
      ['label', (s) => { s.variables[2].meta.displayLabel = confirmed('Smoker') }],
      ['exclusion', (s) => { s.flags.push({ row: 1, variable: 2, kind: 'curator_exclusion', status: 'curator_confirmed', category: 'curator_exclusion', formatKey: 'f', detail: '' } as DatasetSnapshot['flags'][number]) }]
    ]
    for (const [what, edit] of edits)
      for (const id of ['xy', 'corr', 'heat']) {
        const current = small()
        edit(current)
        expect(ids(build({ figures: [fig('f1', [id])] }, { current })), `${what} on ${id}`).toContain(`stale-f1-${id}`)
      }
    for (const id of ['xy', 'corr', 'heat', 'box']) expect(ids(build({ figures: [fig('f1', [id])] }, { current: small() }))).not.toContain(`stale-f1-${id}`)
  })

  it('counts each analysis once and lists every test it counts', () => {
    // A box plot and a histogram of the same analysis.
    const one = build({ figures: [fig('f1', ['box'])] }, { tests: 4 })
    const two = build({ figures: [fig('f1', ['box']), fig('f2', ['hist'])] }, { tests: 4 })
    expect(two.tests).toEqual(one.tests)
    const rows = testRows(two.figures)
    expect(rows).toHaveLength(1 + two.tests.reported)
    expect(rows.slice(1).every((r) => r[0] === 'Figure 1 and Figure 2')).toBe(true)
    expect(rows.map((r) => r[1])).toEqual(expect.arrayContaining(['Shapiro–Wilk', "Welch's t"]))
    expect(two.methods.join(' ')).toContain(`4 p-values were computed in the project; the ${two.tests.reported} from the analyses reported here, including checks of assumptions, are listed in the supplementary table of tests.`)
  })

  it('keeps Table 1 on the participants of a figure in the paper', () => {
    const table = { viewId: 'plain', visitId: 'v0', groupKey: 'arm', variableKeys: ['crp'], style: 'mean' as const }
    expect(ids(build({ figures: [fig('f1', ['plain'])], table }))).not.toContain('table-source')
    expect(ids(build({ figures: [fig('f1', ['box'])], table }))).toContain('table-source')
    expect(ids(build({ figures: [fig('f1', ['box'])], table: { ...table, viewId: 'deleted' } }))).toContain('table-view')
    // The figure was changed to Month 6 after the table was set to Baseline: the table follows the figure.
    const later = build({ figures: [fig('f1', ['later'])], table: { ...table, viewId: 'later' } })
    expect(later.table!.summary.columns.at(-1)).toEqual({ label: 'All', n: 2 })
    // A table from another dataset version is named in the check.
    const mixed = build({ figures: [fig('f1', ['plain'])], table: { ...table, viewId: 'old' } })
    expect(mixed.checks.find((c) => c.id === 'versions')!.detail).toBe('Version 3: Figure 1. Version 2: Table 1. Remake them from one version.')
  })

  it('names a possible identifier that only the filter uses', () => {
    const s = small()
    s.variables[1].quasiIdentifier = true
    const t = buildPaper({ draft: { ...emptyPaper(), figures: [fig('f1', ['filtered'])] }, viewOf: (id) => views.find((v) => v.id === id) ?? null, snapshotOf: () => s, currentMetadataVersion: 5, register: { analyses: 0, tests: 0 }, app: 'App 1' })
    expect(t.figures[0].legend).toContain('Included: Arm')
    expect(t.quasiIdentifiers).toEqual([{ key: 'arm', label: 'Arm' }])
    expect(ids(t)).toContain('quasi')
  })

  it('repairs an old or damaged draft', () => {
    expect(normalizePaper(null)).toEqual(emptyPaper())
    expect(normalizePaper({ look: 'neon', figures: [{ id: 'a', panels: [] }, { id: 'b', panels: ['x'], width: 'huge' }] })).toEqual({ ...emptyPaper(), figures: [{ id: 'b', title: null, width: 'single', panels: ['x'] }] })
  })
})

describe('figure geometry', () => {
  const svg = (w: number, h: number, body = '<rect x="1" y="1" width="5" height="5" class="k" clip-path="url(#c0)"/>') => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><clipPath id="c0"><rect width="1" height="1"/></clipPath></defs>${body}</svg>`
  it('prints 12 px text at 7 pt whatever the width', () => {
    expect((12 / mmToPx(1)) * (72 / 25.4)).toBeCloseTo(7, 10)
    expect(layoutFigure('single', [null]).widthMm).toBeCloseTo(89, 9)
    const two = layoutFigure('double', [null, null, null])
    expect(two.widthMm).toBeCloseTo(183, 9)
    expect(two.panels.map((p) => p.letter)).toEqual(['A', 'B', 'C'])
    expect(two.panels[1].x).toBeGreaterThan(two.panels[0].w)
    expect(two.panels[2].x).toBe(0)
    expect(Math.round(mmToPx(89) * pngScale(600))).toBe(Math.round((89 / 25.4) * 600))
  })
  it('composes panels with their own ids and a physical size', () => {
    const l = layoutFigure('single', [null, null])
    const out = composeFigure(l, l.panels.map((p) => svg(p.w, p.h)))
    expect(XMLValidator.validate(out)).toBe(true)
    expect(figureSizeMm(out).width).toBeCloseTo(89, 1)
    expect(out).toContain('id="f0-c0"')
    expect(out).toContain('url(#f1-c0)')
    expect(() => assertPlainSvg(out)).not.toThrow()
  })
  it('refuses anything a chart never draws, but allows any label', () => {
    for (const bad of ['<script>1</script>', '<foreignObject/>', '<rect onload="x()"/>', '<image href="http://a.b/c.png"/>', '<rect fill="url(http://a.b)"/>', '<style>@import "x"</style>', '<a href="x"/>']) expect(() => assertPlainSvg(svg(9, 9, bad)), bad).toThrow()
    expect(() => assertPlainSvg('<!DOCTYPE svg><svg></svg>')).toThrow()
    expect(() => assertPlainSvg(svg(9, 9, '<text>onset = 3, url(x), href="y"</text>'))).not.toThrow()
  })
  it('records the resolution in a PNG and leaves the picture alone', () => {
    const png = solidPng(20, 10)
    const out = withPngDpi(withPngDpi(png, 300), 600)
    expect(pngSize(out)).toEqual({ width: 20, height: 10 })
    expect(out.length).toBe(png.length + 21) // one pHYs chunk, not two
    const at = Buffer.from(out).indexOf('pHYs')
    expect(Buffer.from(out).readUInt32BE(at + 4)).toBe(23622) // 600 dpi in pixels per metre
    expect(Buffer.from(out).readUInt32BE(at + 13)).toBe(crc32(Buffer.from(out).subarray(at, at + 13)))
  })
})

describe('Word file', () => {
  it('is well-formed, complete and points at nothing outside itself', () => {
    const t = build({ title: 'CRP & <arms>', figures: [fig('f1', ['box']), fig('f2', ['plain'])], table: { viewId: 'box', visitId: 'v0', groupKey: 'arm', variableKeys: ['crp', 'smoker'], style: 'mean' } })
    const images = new Map(t.figures.map((f) => [f.id, { png: solidPng(20, 10), widthMm: 89, heightMm: 44.5 }]))
    const parts = buildDocx({ title: 'CRP & <arms>', createdAt: '2026-12-24T00:00:00.000Z', app: 'App 1', blocks: paperBlocks('CRP & <arms>', t, images) })
    for (const [name, p] of Object.entries(parts)) if (typeof p === 'string') expect(XMLValidator.validate(p), name).toBe(true)
    const rels = parts['word/_rels/document.xml.rels'] as string
    expect(rels).not.toMatch(/TargetMode|https?:\/\/(?!schemas\.openxmlformats\.org)/)
    for (const m of rels.matchAll(/Target="([^"]+)"/g)) expect(Object.keys(parts)).toContain(`word/${m[1]}`)
    const doc = parts['word/document.xml'] as string
    expect(doc).toContain(`cx="${89 * 36000}"`)
    const words = JSON.stringify(new XMLParser({ ignoreAttributes: true }).parse(doc))
    for (const s of ['Table 1. Participant characteristics by Arm.', 'Figure 2. ', 'Statistical analysis', 'Before you submit (delete this page)', '2.0 (1.0)']) expect(words).toContain(s)
    expect(doc).not.toMatch(/SECRET|SYN-\d/)
  })
  it('drops characters XML cannot hold', () => {
    expect(xmlText('a\u0000b\u000c<&>"\ud800')).toBe('ab&lt;&amp;&gt;&quot;\ufffd')
  })
  it('draws figures for print on white without a title inside', () => {
    for (const look of ['publication', 'colorblind'] as const) expect(printStyle(look)).toMatchObject({ background: 'white', showTitle: false, showSubtitle: false, showGrid: false, fontSize: 12 })
  })
})
