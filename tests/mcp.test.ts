// MCP server over an in-memory transport, against synthetic data only. Checks that tools agree with the app's
// own selection engine and statistics, that the server is read-only, and that no identifiers or individual values leak.
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Project } from '../src/main/project'
import { commitImport, parseSource, previewMapping, validate } from '../src/main/importService'
import { buildSnapshot } from '../src/main/snapshot'
import { saveView } from '../src/main/views'
import { setQuasiIdentifier } from '../src/main/curation'
import { computeSelection, observationsFor, isUsable } from '@core/selection'
import { describe as describeStats, welchT } from '@core/analysis'
import { emptyFilter } from '@core/types'
import { createServer } from '../src/mcp/server'
import { Workspace } from '../src/mcp/workspace'
import { changeBetweenVisits, cohortCounts, correlate, correlationMatrix, describeVariable, principalComponents, qcOverview, savedViews, searchVariables, studyOverview, summarize } from '../src/mcp/tools'

let root: string
let writer: Project
let ws: Workspace
let client: Client
const outputs: string[] = []

function importBytes(p: Project, bytes: Uint8Array, name: string) {
  const src = parseSource(bytes, name)
  const sheet = src.wb.sheets[0].name
  const mp = previewMapping(p, src, sheet)
  const model = validate(src, { sheetName: sheet, headerRow: 1, participantColumn: mp.suggestion.participantColumn!, eventColumn: mp.suggestion.eventColumn })
  return commitImport(p, src, model, { authorLabel: 'Test RA', carryOverFrom: null })
}

/** Synthetic two-visit study: Sex recorded at baseline only; Marker rises by about 2 at Month 6. */
function longitudinalCsv(): Uint8Array {
  const lines = ['Subject_ID,Event Name,Sex,Marker,Score']
  for (let i = 1; i <= 12; i++) {
    const id = `SYN-${String(i).padStart(2, '0')}`
    const base = 10 + i * 0.5
    lines.push(`${id},Baseline,${i % 2 ? 'Female' : 'Male'},${base},${i}`)
    if (i !== 12) lines.push(`${id},Month 6,,${base + 2 + (i % 3) * 0.1},${i + 1}`)
  }
  return new TextEncoder().encode(lines.join('\n') + '\n')
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean }
  const text = res.content[0].text
  outputs.push(text)
  return { isError: !!res.isError, text, json: res.isError ? null : JSON.parse(text) }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'bari-mcp-'))
  writer = Project.create(root, 'MCP Test')
  importBytes(writer, new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'demo_workbook.xlsx'))), 'demo_workbook.xlsx')
  // The app keeps the project open (and locked) while the server reads it.
  ws = Workspace.open(writer.dir)
  const server = createServer(ws, { accessLog: join(writer.dir, 'mcp-access.jsonl') })
  const [a, b] = InMemoryTransport.createLinkedPair()
  client = new Client({ name: 'test', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
})

afterAll(async () => {
  await client.close()
  ws.close()
  writer.close()
  rmSync(root, { recursive: true, force: true })
})

const isExactCount = (c: unknown) => typeof c === 'number'

describe('MCP server', () => {
  it('lists tools, resources and the analysis prompt, and sends instructions', async () => {
    const tools = (await client.listTools()).tools.map((t) => t.name)
    expect(tools).toEqual(
      expect.arrayContaining(['get_study_overview', 'search_variables', 'describe_variable', 'cohort_counts', 'summarize', 'compare_groups', 'correlate', 'correlation_matrix', 'principal_components', 'change_between_visits', 'qc_overview', 'list_saved_views'])
    )
    expect((await client.listTools()).tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true)
    const resources = (await client.listResources()).resources.map((r) => r.uri)
    expect(resources).toEqual(expect.arrayContaining(['bari://guide', 'bari://data-dictionary']))
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toContain('exploratory_analysis')
    expect(client.getInstructions()).toMatch(/Missing is never zero/)
  })

  it('opens read-only while the app holds the lock, and refuses writes', () => {
    expect(existsSync(join(writer.dir, '.lock'))).toBe(true)
    expect(() => ws.project.db.run("INSERT INTO meta(key, value) VALUES ('x', 'y')")).toThrow()
  })

  it('gives an overview with visits, groups and the privacy policy', async () => {
    const { json } = await call('get_study_overview')
    expect(json.latest.participants).toBe(24)
    expect(json.latest.visits).toEqual([{ name: 'Baseline', order: expect.any(Number), participants: 24 }])
    expect(json.privacy).toEqual({ mode: 'aggregate', minCellSize: 5 })
    expect(json.latest.measures).toBeGreaterThan(15)
    expect(json.datasetVersions[0].sourceSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(json.datasetVersions[0]).not.toHaveProperty('sourceFile')
    expect(JSON.stringify(json)).not.toMatch(/\.(xlsx|csv)/i)
  })

  it('finds variables by fuzzy search and resolves headers to keys', async () => {
    const { json } = await call('search_variables', { query: 'csf glucose' })
    expect(json.variables[0].header).toMatch(/Glucose, CSF/)
    const err = await call('describe_variable', { variable: 'IL-6x' })
    expect(err.isError).toBe(true)
    expect(err.text).toMatch(/Closest/)
  })

  it('describes a variable with censored values and text codes', async () => {
    const { json } = await call('describe_variable', { variable: 'TNF' })
    const b = json.byVisit[0]
    // One censored value: counted but not shown exactly ("<5", or "suppressed" when another part had to be hidden
    // with it), and its text is not named, because fewer than 5 participants hold it.
    expect(['<5', 'suppressed']).toContain(b.counts.censored)
    expect(b.censoredValues).toBeUndefined()
    // The numeric count is hidden with the censored one, so the summary is the fixed text, whatever the values.
    if (b.counts.numeric === 'suppressed') expect(b.summary).toMatch(/^suppressed \(its count is hidden/)
    else expect(b.summary.n).toBe(b.counts.numeric)
    const cx = (await call('describe_variable', { variable: 'CXCL10' })).json
    expect(cx.byVisit[0].textCodes).toBeUndefined()
    expect(JSON.stringify(cx)).not.toContain('QNS')
    const score = (await call('describe_variable', { variable: 'Score' })).json
    expect(score.headerComments[0]).toMatch(/undocumented/)
  })

  it('summarizes exactly as the app selection engine and R-validated statistics do', async () => {
    const snap = buildSnapshot(writer, ws.version().id)
    const il6 = snap.variables.find((v) => v.header === 'IL6')!
    const sel = computeSelection(snap, { datasetVersionId: snap.datasetVersionId, visitIds: 'all', participantIds: null, qc: { exclude: ['sample_warning'] }, filter: emptyFilter() })
    const xs = observationsFor(sel, il6.index).filter(isUsable).flatMap((o) => (o.value.k === 'number' ? [o.value.v] : []))
    const expected = describeStats(xs)
    const { json } = await call('summarize', { variable: 'IL6', qcExclude: ['sample_warning'] })
    expect(['<5', 'suppressed']).toContain(json.groups[0].notAnalysed.qcExcluded)
    // The summary is given only when its count is shown; otherwise it is the fixed text, which tells nothing about it.
    const g = json.groups[0]
    if (g.analysed === 'suppressed') expect(g.summary).toMatch(/^suppressed \(its count is hidden/)
    else {
      expect(g.summary.n).toBe(expected.n)
      expect(g.summary.mean).toBeCloseTo(expected.mean!, 3)
    }
    // With nothing excluded there is no small part to protect, so the summary is compared with the app's.
    const all = computeSelection(snap, { datasetVersionId: snap.datasetVersionId, visitIds: 'all', participantIds: null, qc: { exclude: [] }, filter: emptyFilter() })
    const ys = observationsFor(all, il6.index).filter(isUsable).flatMap((o) => (o.value.k === 'number' ? [o.value.v] : []))
    const full = (await call('summarize', { variable: 'IL6', qcExclude: [] })).json.groups[0]
    expect(full.summary.n).toBe(ys.length)
    expect(full.summary.mean).toBeCloseTo(describeStats(ys).mean!, 3)
  })

  it('compares groups with the validated Welch test', async () => {
    const snap = buildSnapshot(writer, ws.version().id)
    const sex = snap.variables.find((v) => v.header === 'Biological_Sex')!
    const age = snap.variables.find((v) => v.header === 'Age')!
    const by = (label: string) => snap.rows.filter((r) => snap.values[sex.index][r.index].k !== 'missing' && (snap.values[sex.index][r.index] as { raw: string }).raw === label).map((r) => (snap.values[age.index][r.index] as { v: number }).v)
    const t = welchT(by('Female'), by('Male'))!
    const { json } = await call('compare_groups', { variable: 'Age', groupBy: 'Biological_Sex', visits: ['Baseline'] })
    expect(json.tests.welchT.p).toBeCloseTo(t.p, 2)
    expect(json.groups.map((g: { group: string }) => g.group)).toEqual(['Female', 'Male'])
    expect(json.exploratory).toMatch(/Exploratory/)
  })

  it('suppresses small groups and selections', async () => {
    const tiny = await call('summarize', { variable: 'IL6', where: [{ variable: 'Age', min: 69 }] })
    expect(tiny.isError).toBe(true)
    expect(tiny.text).toMatch(/fewer than 5 participants/)
    const { json } = await call('summarize', { variable: 'IL6', groupBy: 'Dominant hand' })
    for (const g of json.groups) if (g.participants === '<5') expect(g.summary).toMatch(/suppressed/)
  })

  it('withholds extremes by default, always for quasi-identifiers, and picks up curation made in the app', async () => {
    expect((await call('summarize', { variable: 'Age' })).json.groups[0].summary.min).toMatch(/withheld \(quasi-identifier\)/)
    const before = (await call('summarize', { variable: 'HVLT T-score' })).json
    expect(before.groups[0].summary.min).toMatch(/withheld \(minimum and maximum are individual values/)
    expect(before.groups[0].summary.max).toMatch(/withheld/)
    // Only a server started with --show-extremes returns them, and never for quasi-identifiers.
    const open = new Workspace(ws.project, { mode: 'aggregate', minCellSize: 5, showExtremes: true })
    expect(typeof (summarize(open, { variable: 'HVLT T-score' }).groups[0].summary as { min: unknown }).min).toBe('number')
    expect((summarize(open, { variable: 'Age' }).groups[0].summary as { min: unknown }).min).toMatch(/quasi-identifier/)
    const snap = buildSnapshot(writer, ws.version().id)
    const hvlt = snap.variables.find((v) => v.header === 'HVLT T-score')!
    setQuasiIdentifier(writer, { datasetVersionId: snap.datasetVersionId, varKey: hvlt.key, value: true, author: 'Test RA', reason: null })
    const after = (await call('summarize', { variable: 'HVLT T-score' })).json
    expect(after.groups[0].summary.min).toMatch(/quasi-identifier/)
    expect(after.selection.metadataVersion).toBe(before.selection.metadataVersion + 1)
  })

  it('reports correlation, matrix and PCA without individual data', async () => {
    const c = await call('correlate', { x: 'IL6', y: 'TNF' })
    expect(c.json.correlation.method).toMatch(/Spearman/)
    expect(c.json.pairs.censoredOrText).not.toBe(0)
    const m = await call('correlation_matrix', { variables: ['IL6', 'TNF', 'IFNG', 'CCL2'] })
    expect(m.json.r[0][0]).toBe(1)
    const p = await call('principal_components', { variables: ['IL6', 'TNF', 'CXCL10', 'IFNG', 'CCL2', 'IL10'], groupBy: 'Biological_Sex' })
    expect(p.json.components[0].varianceExplained).toBeGreaterThan(0)
    expect(JSON.stringify(p.json)).not.toMatch(/scores"/)
  })

  it('reuses saved views and reports QC', async () => {
    const snap = buildSnapshot(writer, ws.version().id)
    const il6 = snap.variables.find((v) => v.header === 'IL6')!
    const spec = { datasetVersionId: snap.datasetVersionId, visitIds: 'all' as const, participantIds: null, qc: { exclude: ['sample_warning' as const] }, filter: emptyFilter() }
    saveView(writer, { name: 'IL6 clean', description: null, metadataVersion: writer.metadataVersion(), author: 'Test RA', spec: { schema: 1, selection: spec, chart: { type: 'distribution', measureKey: il6.key, compareKey: null, groupKey: null, xScale: 'linear', yScale: 'linear', tableColumns: [] }, transformations: [], missingDataPolicy: 'exclude-missing' } })
    const v = await call('list_saved_views')
    expect(v.json.views[0]).toMatchObject({ name: 'IL6 clean', measure: 'IL6' })
    expect(JSON.stringify(v.json)).not.toMatch(/Test RA/)
    const s = await call('summarize', { variable: 'IL6', savedView: 'IL6 clean' })
    expect(s.json.selection.qcExcluded).toEqual(['NULISA sample QC warning'])
    const q = await call('qc_overview')
    // Observations of a category span variables, so they are shown only when at least 5 participants contribute.
    const cat = q.json.byCategory['NULISA sample QC warning']
    expect(isExactCount(cat.participants) ? cat.observations : 'suppressed').toEqual(cat.observations)
  })

  it('handles visits: change between visits, baseline-only covariates and repeated-measure warnings', async () => {
    importBytes(writer, longitudinalCsv(), 'synthetic_longitudinal.csv')
    const overview = (await call('get_study_overview')).json
    expect(overview.latest.visits.map((v: { name: string }) => v.name)).toEqual(['Baseline', 'Month 6'])
    const ch = await call('change_between_visits', { variable: 'Marker', from: 'Baseline', to: 'Month 6', groupBy: 'Sex' })
    // One participant was seen only at Baseline: an attendance pattern below 5, so every pattern count is suppressed,
    // here and in cohort_counts for the same selection.
    expect(ch.json.participantsWithOnlyFrom).toBe('suppressed')
    const cc = (await call('cohort_counts', { visits: ['Baseline', 'Month 6'] })).json
    expect(cc.selection).toEqual(ch.json.selection)
    expect(cc.byVisit.map((b: { participants: unknown }) => b.participants)).toEqual(['suppressed', 'suppressed'])
    const female = ch.json.groups.find((g: { group: string }) => g.group === 'Female')
    expect(female.participants).toBe(6)
    // Six pairs are fewer than the minimum summary n (10), so the change is not summarised; with that minimum
    // lowered, the statistics are as computed by the core.
    expect(female.change).toMatch(/^suppressed \(fewer than 10 participants/)
    const low = new Workspace(ws.project, { ...ws.policy, minSummaryN: 1 })
    const lowFemale = changeBetweenVisits(low, { variable: 'Marker', from: 'Baseline', to: 'Month 6', groupBy: 'Sex' }).groups.find((g) => g.group === 'Female') as { change: { meanChange: number } }
    expect(lowFemale.change.meanChange).toBeCloseTo(2.1, 1)
    const pooled = await call('summarize', { variable: 'Marker', groupBy: 'Sex' })
    expect(pooled.json.warnings.join(' ')).toMatch(/groupFrom/)
    expect(pooled.json.warnings.join(' ')).toMatch(/contribute more than one visit/)
    const carried = await call('summarize', { variable: 'Marker', groupBy: 'Sex', groupFrom: 'participant', visits: ['Month 6'] })
    expect(carried.json.groups.map((g: { group: string }) => g.group)).toEqual(['Female', 'Male'])
    const badVisit = await call('summarize', { variable: 'Marker', visits: ['Month 12'] })
    expect(badVisit.text).toMatch(/Baseline, Month 6/)
  })

  it('serves the guide and data dictionary', async () => {
    const g = await client.readResource({ uri: 'bari://guide' })
    expect((g.contents[0] as { text: string }).text).toMatch(/Censored/i)
    const d = await client.readResource({ uri: 'bari://data-dictionary' })
    expect((d.contents[0] as { text: string }).text.split('\n')[0]).toMatch(/^key,header/)
  })

  it('returns no count below the minimum cell size, whatever it counts', async () => {
    // Exercise the tools that used to return raw small counts (exclusion reasons, not-analysed counts, pair counts).
    // Dataset version 1 is the demo workbook; a later test imported a second, longitudinal version.
    for (const r of [await call('cohort_counts', { datasetVersion: 1, where: [{ variable: 'Age', min: 30 }] }), await call('qc_overview', { datasetVersion: 1 }), await call('correlate', { datasetVersion: 1, x: 'IL6', y: 'TNF' })]) expect(r.isError).toBe(false)
    const COUNT_KEYS = new Set(['participants', 'observations', 'rows', 'missing', 'censored', 'text', 'qcExcluded', 'included', 'numeric', 'flaggedIncluded', 'missingX', 'missingY', 'missingBoth', 'censoredOrText', 'complete', 'flagged', 'droppedRows', 'completeRows', 'increased', 'decreased', 'unchanged', 'participantsWithOnlyFrom', 'participantsWithOnlyTo', 'participantsNotUsable', 'participantsNoTransform', 'analysed', 'noTransform', 'influentialPoints', 'cellComments', 'flagsNeedingCuratorReview', 'count'])
    const COUNT_RECORDS = new Set(['excludedRowsByReason', 'censoredValues', 'textCodes', 'qcFlagsInSelection', 'flagStatus', 'qcFlaggedObservations', 'visitsPerParticipant', 'notAnalysed', 'counts', 'pairs'])
    const bad: string[] = []
    // Zero is suppressed too, except a structural zero (none anywhere in the dataset version), which is public.
    const ok = (v: unknown) => typeof v !== 'number' || v >= 5 || v === 0
    const walk = (node: unknown, path: string, tool: string) => {
      if (Array.isArray(node)) return node.forEach((x, i) => walk(x, `${path}[${i}]`, tool))
      if (!node || typeof node !== 'object') return
      for (const [k, v] of Object.entries(node)) {
        if (k === 'measuresByKind') continue // counts of columns, not of people or observations
        if (COUNT_KEYS.has(k) && !ok(v)) bad.push(`${path}.${k} = ${v}`)
        if (COUNT_RECORDS.has(k) && v && typeof v === 'object') for (const [kk, vv] of Object.entries(v)) if (!ok(vv)) bad.push(`${path}.${k}.${kk} = ${vv}`)
        // The pair-count matrix of correlation_matrix.
        if (k === 'n' && Array.isArray(v)) for (const row of v as unknown[][]) for (const x of row) if (!ok(x)) bad.push(`${path}.n has ${x}`)
        walk(v, `${path}.${k}`, tool)
      }
    }
    for (const text of outputs) {
      try {
        walk(JSON.parse(text), '', '')
      } catch {
        /* an error message, not JSON */
      }
    }
    expect(bad).toEqual([])
    // Warnings carry counts too.
    // Warnings quote no count, and whether one is given is decided on the dataset version, not the selection, so its
    // presence says nothing about 0 versus a few.
    const tnf = summarize(ws, { datasetVersion: 1, variable: 'TNF' })
    expect(['<5', 'suppressed']).toContain(tnf.groups[0].notAnalysed.censored)
    expect(tnf.warnings.join(' ')).toMatch(/has censored values in this dataset version/)
    expect(tnf.warnings.join(' ')).not.toMatch(/\b1\b censored/)
    // The same functions with a cell size of 1 return the plain numbers, so the check above is not vacuous.
    const open = new Workspace(ws.project, { mode: 'aggregate', minCellSize: 1, showExtremes: false })
    expect(summarize(open, { datasetVersion: 1, variable: 'TNF' }).groups[0].notAnalysed.censored).toBe(1)
    expect(Object.values(cohortCounts(open, { datasetVersion: 1, where: [{ variable: 'Age', min: 30 }] }).excludedRowsByReason).every((n) => typeof n === 'number')).toBe(true)
    expect(typeof correlate(open, { datasetVersion: 1, x: 'IL6', y: 'TNF' }).pairs.censoredOrText).toBe('number')
    expect(qcOverview(open, { datasetVersion: 1 }).variablesMostAffected.length).toBeGreaterThan(0)
  })

  it('withholds text that people typed when asked to', () => {
    const open = savedViews(ws)
    expect(open.views[0].name).toBe('IL6 clean')
    expect(typeof studyOverview(ws).project).toBe('string')
    expect(studyOverview(ws).project).toBe('MCP Test')
    const closed = new Workspace(ws.project, { mode: 'aggregate', minCellSize: 5, showExtremes: false, withholdFreeText: true })
    const overview = studyOverview(closed)
    expect(overview.project).toMatch(/withheld/)
    const views = savedViews(closed).views
    expect(views[0].name).toMatch(/withheld/)
    expect(views[0].id).toBeTruthy() // still usable as `savedView`
    expect(summarize(closed, { variable: 'IL6', savedView: views[0].id }).groups[0].summary).toBeTruthy()
    const score = describeVariable(closed, { datasetVersion: 1, variable: 'Score' })
    expect(score.headerComments).toEqual({ withheld: '<5' })
    const all = JSON.stringify([overview, views, score])
    expect(all).not.toContain('MCP Test')
    expect(all).not.toContain('IL6 clean')
    expect(all).not.toMatch(/undocumented/) // the header comment text on Score
  })

  it('never returns participant identifiers, and logs calls without results', () => {
    const all = outputs.join('\n')
    expect(all).not.toMatch(/DEMO-\d+/)
    expect(all).not.toMatch(/SYN-\d+/)
    const log = readFileSync(join(writer.dir, 'mcp-access.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(log.length).toBe(outputs.length)
    expect(log.every((e) => !('result' in e))).toBe(true)
  })
})

/**
 * Seven participants at three visits. C is recorded only for SYN-01 and SYN-02 (six rows, two people); group "Rare" is
 * those two people. Notes is free text, one sentence per row; Site is a genuine category with one rare value.
 */
function pooledCsv(): Uint8Array {
  const lines = ['Subject_ID,Event Name,A,B,C,G,Site,Notes']
  for (let i = 1; i <= 7; i++)
    for (const [k, visit] of ['Baseline', 'Month 6', 'Month 12'].entries()) {
      const id = `SYN-${String(i).padStart(2, '0')}`
      const a = i * 3 + k * 1.7 + (i % 2) * 0.4
      const c = i <= 2 ? String(a * 0.5 + k) : ''
      lines.push(`${id},${visit},${a},${a * 0.8 + ((i + k) % 3)},${c},${i <= 2 ? 'Rare' : 'Common'},${i === 6 ? 'Annex' : 'North'},Synthetic remark number ${i * 10 + k} written at the visit desk`)
    }
  return new TextEncoder().encode(lines.join('\n') + '\n')
}

describe('MCP privacy guards', () => {
  let dir: string
  let p: Project
  let w: Workspace
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'bari-mcp-guards-'))
    p = Project.create(dir, 'MCP Guards')
    importBytes(p, pooledCsv(), 'synthetic_pooled.csv')
    w = Workspace.open(p.dir)
  })
  afterAll(() => {
    w.close()
    p.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('refuses to describe the participant identifier and visit columns', async () => {
    const snap = buildSnapshot(writer, ws.version(1).id)
    const idCol = snap.variables.find((v) => v.role === 'participant_id')!
    const visitCol = snap.variables.find((v) => v.role === 'event')!
    const r = await call('describe_variable', { datasetVersion: 1, variable: idCol.key })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/participant identifier/)
    expect(r.text).not.toMatch(/DEMO-\d+/)
    expect(() => describeVariable(w, { variable: 'Subject_ID' })).toThrow(/participant identifier/)
    expect(() => describeVariable(ws, { datasetVersion: 1, variable: visitCol.key })).toThrow(/visit/)
  })

  it('counts free text instead of echoing it, and reports only common category labels', () => {
    const notes = describeVariable(w, { variable: 'Notes' })
    const text = JSON.stringify(notes)
    expect(text).not.toMatch(/Synthetic remark/)
    expect(notes.byVisit.every((b) => b && b.categories === undefined && b.textCodes === undefined)).toBe(true)
    expect(notes.warnings.join(' ')).toMatch(/free text/)
    const site = describeVariable(w, { variable: 'Site' })
    const cats = site.byVisit[0]!.categories as Record<string, unknown>
    expect(Object.keys(cats)).toContain('North')
    expect(JSON.stringify(site)).not.toContain('Annex') // held by one participant
    expect(Object.keys(cats)).toContain('(other values, counted only)')
    // A short code in a numeric column is named only when at least 5 participants hold it; CXCL10 has one QNS.
    expect(describeVariable(ws, { datasetVersion: 1, variable: 'CXCL10' }).byVisit[0]!.textCodes).toBeUndefined()
  })

  it('passes every per-column count in search_variables through the minimum cell size', () => {
    const valuesOf = (wk: Workspace, key: string, datasetVersion?: number) => (searchVariables(wk, { query: key, datasetVersion }).variables.find((v) => v.header === key) as { values: Record<string, number | string> }).values
    // CXCL10 in the demo workbook has a single text code (QNS): 1 is suppressed (with another count hidden beside it,
    // since the kinds of value CXCL10 never has are structural zeros, shown as 0).
    expect(typeof valuesOf(ws, 'CXCL10', 1).text).toBe('string')
    // C has six numeric values; with a cell size of 7 that count is suppressed too, and so is zero.
    const strict = new Workspace(w.project, { mode: 'aggregate', minCellSize: 7, showExtremes: false })
    // C has no censored or text values anywhere: those are structural zeros, shown as 0. Beside them the six would
    // equal the rows minus the missing, so the missing count is hidden with it.
    expect(valuesOf(strict, 'C')).toMatchObject({ number: 'suppressed', missing: 'suppressed', censored: 0, text: 0 })
    const open = new Workspace(w.project, { mode: 'aggregate', minCellSize: 1, showExtremes: false })
    expect(valuesOf(open, 'C').number).toBe(6)
  })

  it('suppresses matrix coefficients and PCA group means on distinct participants, not rows', () => {
    const m = correlationMatrix(w, { variables: ['A', 'B', 'C'] })
    // A–C has six complete pairs from two people: suppressed.
    expect(m.r[0][2]).toBeNull()
    expect(m.r[0][1]).not.toBeNull()
    expect(m.strongestPairs.every((s) => s.a !== 'C' && s.b !== 'C')).toBe(true)
    expect(m.warnings.join(' ')).toMatch(/distinct participants/)
    const open = new Workspace(w.project, { mode: 'aggregate', minCellSize: 1, showExtremes: false, minSummaryN: 1 })
    expect(correlationMatrix(open, { variables: ['A', 'B', 'C'] }).r[0][2]).not.toBeNull()
    // Two visits are pooled, so the pair counts are rows that could come from a few people: none is returned.
    expect(m.strongestPairs[0].n).toBe('suppressed')
    const p2 = principalComponents(w, { variables: ['A', 'B'], groupBy: 'G', components: 1 })
    const groups = (p2 as { groupMeanScores?: unknown }).groupMeanScores as { group: string; n: number | string; meanScores: unknown }[]
    // "Rare" is held by two participants, so its label is not named: it is the merged group of rare labels.
    expect(JSON.stringify(p2)).not.toContain('Rare')
    const rare = groups.find((g) => g.group === '(other groups, counted only)')!
    expect(rare.meanScores).toBe('suppressed')
    expect(rare.n).toBe("suppressed") // six rows, but two people: shown as an empty group would be
    // Scores are centred, so with only one other group its means would give the merged group's: withheld as well.
    expect(groups.find((g) => g.group === 'Common')!.meanScores).toBe('suppressed')
    expect(groups.find((g) => g.group === 'Common')!.n).toBe(15)
  })
})

