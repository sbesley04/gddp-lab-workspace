// Adversarial checks of the MCP server's small-cell suppression, on synthetic data only:
// (i) bisecting a filter must not reveal where a boundary lies (0 and 1..k−1 look the same everywhere, errors included);
// (ii) no suppressed count can be worked out by subtraction from the other numbers in the same result;
// (iii) the complementary-suppression helper, over random partitions.
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Project } from '../src/main/project'
import { commitImport, parseSource, previewMapping, validate } from '../src/main/importService'
import { Workspace } from '../src/mcp/workspace'
import { changeBetweenVisits, cohortCounts, compareGroups, correlate, correlationMatrix, describeVariable, principalComponents, qcOverview, summarize } from '../src/mcp/tools'
import { feasibleRanges, isExact, protectNested, protectPartition, show, SUPPRESSED, type Cell } from '../src/mcp/disclosure'

const K = 5

function importCsv(p: Project, text: string, name: string) {
  const src = parseSource(new TextEncoder().encode(text), name)
  const sheet = src.wb.sheets[0].name
  const mp = previewMapping(p, src, sheet)
  const model = validate(src, { sheetName: sheet, headerRow: 1, participantColumn: mp.suggestion.participantColumn!, eventColumn: mp.suggestion.eventColumn })
  return commitImport(p, src, model, { authorLabel: 'Test RA', carryOverFrom: null })
}

const id = (i: number) => `SYN-${String(i).padStart(2, '0')}`

/**
 * Version 1, one visit, 30 participants. Age 21..50 (one person per year, so "Age ≥ m" selects 0..4 people near the
 * top). Marker has one missing value in each group, one censored value and one text code. Code has "QNS" for five
 * participants and a rare short code "XYZ" for one. Cat has two common labels and a rare one ("Annex").
 */
function singleVisitCsv(): string {
  const lines = ['Subject_ID,Event Name,Age,Grp,Marker,Marker2,Code,Cat']
  for (let i = 1; i <= 30; i++) {
    const grp = i <= 12 ? 'A' : i <= 24 ? 'B' : 'C'
    const marker = [2, 14, 26].includes(i) ? '' : i === 5 ? '<0.5' : i === 9 ? 'QNS' : String(5 + i * 0.37 + (i % 4))
    const marker2 = i === 3 ? '' : String(2 + i * 0.2 + ((i * 7) % 5) * 0.3)
    const code = [10, 13, 16, 19, 22].includes(i) ? 'QNS' : i === 25 ? 'XYZ' : String(1 + i * 0.1 + (i % 3))
    const cat = i === 30 ? 'Annex' : i % 2 ? 'North' : 'South'
    lines.push(`${id(i)},Baseline,${20 + i},${grp},${marker},${marker2},${code},${cat}`)
  }
  return lines.join('\n') + '\n'
}

/**
 * Version 2, two visits. Participants 1..26 at Baseline, 1..20 at Month 6, 27 at Month 6 only. Marker falls for
 * participants 1..6 and rises for 7..19; participant 20 has "QNS" at Month 6.
 */
function twoVisitCsv(): string {
  const lines = ['Subject_ID,Event Name,Grp,Marker']
  for (let i = 1; i <= 27; i++) {
    const base = 10 + i * 0.5
    const grp = i % 2 ? 'A' : 'B'
    if (i <= 26) lines.push(`${id(i)},Baseline,${grp},${base}`)
    if (i <= 20 || i === 27) lines.push(`${id(i)},Month 6,${grp},${i === 20 ? 'QNS' : i <= 6 ? base - 1 : base + 2 + (i % 3) * 0.1}`)
  }
  return lines.join('\n') + '\n'
}

let dir: string
let p: Project
let ws: Workspace
let open: Workspace // no suppression: the true counts, to check the ranges contain them

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'bari-mcp-disclosure-'))
  p = Project.create(dir, 'Disclosure')
  importCsv(p, singleVisitCsv(), 'synthetic_single.csv')
  importCsv(p, twoVisitCsv(), 'synthetic_two_visits.csv')
  ws = Workspace.open(p.dir)
  open = new Workspace(ws.project, { mode: 'aggregate', minCellSize: 1, showExtremes: false })
})
afterAll(() => {
  ws.close()
  p.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A tool's answer as text, with the filter description (which names the threshold) left out. */
function outcome(f: () => unknown): string {
  try {
    return JSON.stringify(f(), (key, value) => (key === 'filter' ? undefined : value))
  } catch (e) {
    return `error: ${(e as Error).message}`
  }
}

/**
 * Checks one partition as a reader would attack it: given the total and the parts shown, every part not shown
 * exactly must still have at least two possible values, and the true value must be one of them.
 */
function expectUnpinned(shown: Cell[], total: Cell, truth: number[], fixed: boolean[] = []) {
  expect(shown.length).toBe(truth.length)
  shown.forEach((c, i) => {
    if (isExact(c)) expect(c).toBe(truth[i])
    else expect(truth[i] < K || c === SUPPRESSED).toBe(true)
  })
  if (!isExact(total)) {
    // A hidden total must not be recoverable by adding the parts up.
    expect(shown.every(isExact)).toBe(false)
    return
  }
  expect(truth.reduce((a, b) => a + b, 0)).toBe(total)
  for (const [i, [lo, hi]] of feasibleRanges(shown, total, K, fixed)) {
    expect(lo, `part ${i} pinned at ${lo}`).toBeLessThan(hi)
    expect(truth[i]).toBeGreaterThanOrEqual(lo)
    expect(truth[i]).toBeLessThanOrEqual(hi)
  }
}

describe('MCP disclosure: bisection', () => {
  it('gives the same answer for 0 and for 1..4 selected participants, in every tool and every error', () => {
    const tools = (m: number) => {
      const where = [{ variable: 'Age', min: m }]
      const sel = { datasetVersion: 1, where }
      return [
        outcome(() => cohortCounts(ws, sel)),
        outcome(() => describeVariable(ws, { ...sel, variable: 'Marker' })),
        outcome(() => describeVariable(ws, { ...sel, variable: 'Code' })),
        outcome(() => describeVariable(ws, { ...sel, variable: 'Cat' })),
        outcome(() => qcOverview(ws, sel)),
        outcome(() => summarize(ws, { ...sel, variable: 'Marker', groupBy: 'Grp' })),
        outcome(() => compareGroups(ws, { ...sel, variable: 'Marker', groupBy: 'Grp' })),
        outcome(() => correlate(ws, { ...sel, x: 'Marker', y: 'Marker2' })),
        outcome(() => correlationMatrix(ws, { ...sel, variables: ['Marker', 'Marker2'] })),
        outcome(() => principalComponents(ws, { ...sel, variables: ['Marker', 'Marker2'], groupBy: 'Grp' }))
      ]
    }
    // Age ≥ 47, 48, 49, 50 select 4, 3, 2, 1 participants; ≥ 50.5 and above select none.
    const thresholds = [47, 48, 49, 50, 50.5, 51, 80]
    const answers = thresholds.map(tools)
    for (const a of answers.slice(1)) expect(a).toEqual(answers[0])
    // Not vacuous: five participants give a different answer, and the true counts differ between thresholds.
    expect(tools(46)).not.toEqual(answers[0])
    expect(cohortCounts(open, { datasetVersion: 1, where: [{ variable: 'Age', min: 50 }] }).selection.participants).toBe(1)
    expect(cohortCounts(open, { datasetVersion: 1, where: [{ variable: 'Age', min: 51 }] }).selection.participants).toBe(0)
    // Zero itself is "<5".
    expect(cohortCounts(ws, { datasetVersion: 1, where: [{ variable: 'Age', min: 80 }] }).selection.participants).toBe('<5')
  })

  it('does the same across two visits', () => {
    // Marker at Baseline is 10.5..23 in steps of 0.5: "Marker ≥ m" selects 0..4 participants near the top.
    const tools = (m: number) => {
      const sel = { datasetVersion: 2, where: [{ variable: 'Marker', min: m }] }
      return [outcome(() => cohortCounts(ws, sel)), outcome(() => describeVariable(ws, { ...sel, variable: 'Marker' })), outcome(() => changeBetweenVisits(ws, { ...sel, variable: 'Marker', from: 'Baseline', to: 'Month 6' }))]
    }
    const answers = [24.6, 25, 25.4, 30, 100].map(tools)
    for (const a of answers.slice(1)) expect(a).toEqual(answers[0])
  })
})

describe('MCP disclosure: subtraction within one result', () => {
  it('summarize: parts of each group and groups of the selection', () => {
    for (const groupBy of [undefined, 'Grp']) {
      const res = summarize(ws, { datasetVersion: 1, variable: 'Marker', groupBy })
      const truth = summarize(open, { datasetVersion: 1, variable: 'Marker', groupBy })
      const parts = (g: (typeof res.groups)[number]) => [g.analysed, g.notAnalysed.missing, g.notAnalysed.qcExcluded, g.notAnalysed.censored, g.notAnalysed.text]
      const flatShown: Cell[] = []
      const flatTruth: number[] = []
      const flatFixed: boolean[] = []
      res.groups.forEach((g, i) => {
        const t = parts(truth.groups[i]) as number[]
        const fixed = [typeof g.summary !== 'string', false, false, false, false]
        expectUnpinned(parts(g), g.observations, t, fixed)
        flatShown.push(...parts(g))
        flatTruth.push(...t)
        flatFixed.push(...fixed)
      })
      // All groups' parts together against the selection's rows.
      expectUnpinned(flatShown, res.selection.rows, flatTruth, flatFixed)
      // The groups' observations against the rows.
      expectUnpinned(res.groups.map((g) => g.observations), res.selection.rows, truth.groups.map((g) => g.observations as number))
    }
    // The case from the review: a group with five values analysed and one not. Its four "not analysed" counts are
    // all "<5", and its observations are not shown, because with them the one value not analysed could be placed.
    const a = summarize(ws, { datasetVersion: 1, variable: 'Marker', groupBy: 'Grp' }).groups.find((g) => g.group === 'C')!
    expect(a.analysed).toBe(5)
    expect(Object.values(a.notAnalysed)).toEqual(['<5', '<5', '<5', '<5'])
    expect(a.observations).toBe(SUPPRESSED)
    expect(a.participants).toBe(SUPPRESSED)
    // With one group, its observations are the selection's rows, shown anyway.
    const one = summarize(ws, { datasetVersion: 1, variable: 'Marker' }).groups[0]
    expect(one.observations).toBe(30)
    expect(one.analysed).toBe(25)
  })

  it('correlate: pair counts against the selection', () => {
    const res = correlate(ws, { datasetVersion: 1, x: 'Marker', y: 'Marker2' })
    const truth = correlate(open, { datasetVersion: 1, x: 'Marker', y: 'Marker2' })
    const keys = Object.keys(res.pairs)
    expect(res.correlation!.df).toBe(res.pairs.complete as number - 2) // df shows the complete count, so it is shown
    expectUnpinned(
      keys.map((k) => res.pairs[k as keyof typeof res.pairs]),
      res.selection.rows,
      keys.map((k) => truth.pairs[k as keyof typeof truth.pairs] as number),
      keys.map((k) => k === 'complete')
    )
  })

  it('change_between_visits: participants by visit pattern, and direction of change', () => {
    const res = changeBetweenVisits(ws, { datasetVersion: 2, variable: 'Marker', from: 'Baseline', to: 'Month 6' })
    const truth = changeBetweenVisits(open, { datasetVersion: 2, variable: 'Marker', from: 'Baseline', to: 'Month 6' })
    const all = (x: typeof res) => [x.participantsWithOnlyFrom, x.participantsWithOnlyTo, x.participantsNotUsable, ...x.groups.map((g) => g.participants)]
    // Without the rows, the participants are the only known total.
    expect(res.selection.rows).toBe(SUPPRESSED)
    expectUnpinned(all(res), res.selection.participants, all(truth) as number[], [false, false, false, ...res.groups.map((g) => 'meanChange' in (g.change as object))])
    // Up, down and unchanged add up to the group's participants. One part is 0, so another is hidden with it.
    for (const [i, g] of res.groups.entries()) {
      if (!('increased' in g)) continue
      const t = truth.groups[i] as { increased: number; decreased: number; unchanged: number }
      const shown = [g.increased, g.decreased, g.unchanged] as Cell[]
      expect(shown.filter((c) => c === SUPPRESSED).length).toBe(2)
      expectUnpinned(shown, g.participants, [t.increased, t.decreased, t.unchanged])
    }
  })

  it('describe_variable: counts, codes and categories of each visit', () => {
    for (const variable of ['Marker', 'Code']) {
      const res = describeVariable(ws, { datasetVersion: 1, variable })
      const truth = describeVariable(open, { datasetVersion: 1, variable })
      const b = res.byVisit[0] as Record<string, any>
      const t = truth.byVisit[0] as Record<string, any>
      const textCells = b.textCodes ? Object.values(b.textCodes as Record<string, Cell>) : [b.counts.text]
      // The true count behind each named code, and everything else in the "other" bucket.
      const named = Object.keys(b.textCodes ?? {}).filter((k) => !k.startsWith('('))
      const textTruth = b.textCodes ? [...named.map((k) => t.textCodes[k] as number), t.counts.text - named.reduce((a, k) => a + t.textCodes[k], 0)] : [t.counts.text]
      const shown = [b.counts.missing, b.counts.qcExcluded, b.counts.numeric, b.counts.censored, ...textCells]
      expectUnpinned(shown, b.participants, [t.counts.missing, t.counts.qcExcluded, t.counts.numeric, t.counts.censored, ...textTruth], [false, false, !!b.summary, false, ...textCells.map(() => false)])
    }
    const code = describeVariable(ws, { datasetVersion: 1, variable: 'Code' })
    // "QNS" is held by five participants and named; "XYZ" by one and only counted.
    expect(Object.keys(code.byVisit[0].textCodes!)).toEqual(['QNS', '(other text, counted only)'])
    expect(JSON.stringify(code)).not.toContain('XYZ')
    const cat = describeVariable(ws, { datasetVersion: 1, variable: 'Cat' })
    expect(Object.keys(cat.byVisit[0].categories!)).toEqual(['North', 'South', '(other values, counted only)'])
    expect(JSON.stringify(cat)).not.toContain('Annex')
    const b = cat.byVisit[0]
    expectUnpinned([b.counts.missing, b.counts.qcExcluded, ...Object.values(b.categories!)], b.participants, [0, 0, 15, 14, 1])
  })

  it('principal_components: dropped rows and group sizes against the selection', () => {
    const args = { datasetVersion: 1, variables: ['Marker', 'Marker2', 'Code'], groupBy: 'Grp' }
    const res = principalComponents(ws, args) as Record<string, any>
    const truth = principalComponents(open, args) as Record<string, any>
    const groups = res.groupMeanScores as { n: Cell; meanScores: unknown }[]
    expectUnpinned([res.droppedRows, ...groups.map((g) => g.n)], res.selection.rows, [truth.droppedRows, ...(truth.groupMeanScores as { n: number }[]).map((g) => g.n)])
    // A group whose size is not shown does not show its mean scores either (they would give its size).
    for (const g of groups) if (!isExact(g.n)) expect(g.meanScores).toBe('suppressed')
  })
})

describe('MCP disclosure: rare group labels', () => {
  const OTHER = '(other groups, counted only)'
  it('merges groupBy labels held by fewer than k participants, in every tool that groups', () => {
    // Cat: North 15, South 14, Annex 1 (participant 30).
    const s = summarize(ws, { datasetVersion: 1, variable: 'Marker', groupBy: 'Cat' })
    expect(s.groups.map((g) => g.group)).toEqual(['North', 'South', OTHER])
    const pca = principalComponents(ws, { datasetVersion: 1, variables: ['Marker', 'Marker2'], groupBy: 'Cat' }) as Record<string, any>
    expect(pca.groupMeanScores.map((g: { group: string }) => g.group)).toEqual(['North', 'South', OTHER])
    const c = compareGroups(ws, { datasetVersion: 1, variable: 'Marker', groupBy: 'Cat' })
    // The merged group holds one participant, so it is withheld from the comparison, not compared.
    expect(c.groups.map((g) => g.group)).toEqual(['North', 'South'])
    expect(c.withheldGroups![0]).toMatch(/withheld/)
    const d = describeVariable(ws, { datasetVersion: 1, variable: 'Cat' })
    for (const r of [s, pca, c, d]) expect(JSON.stringify(r)).not.toContain('Annex')
    // With a cell size of 1 the label is named, so the check is not vacuous.
    expect(summarize(open, { datasetVersion: 1, variable: 'Marker', groupBy: 'Cat' }).groups.map((g) => g.group)).toContain('Annex')
  })

  it('refuses a rare label by name with the same text as a label that does not exist', () => {
    const err = (label: string) => outcome(() => compareGroups(ws, { datasetVersion: 1, variable: 'Marker', groupBy: 'Cat', groups: ['North', label] })).replace(label, 'X')
    expect(err('Annex')).toMatch(/^error: No group "X"/)
    expect(err('Annex')).toEqual(err('Nowhere'))
    expect(err('Annex')).not.toContain('Annex')
    // The withheld merged group cannot be asked for either.
    expect(err(OTHER)).toEqual(err('Nowhere'))
  })
})

describe('MCP disclosure: complementary suppression helper', () => {
  // A small deterministic generator, so a failure can be reproduced.
  let seed = 12345
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)
  const int = (n: number) => Math.floor(rand() * n)

  it('never leaves a hidden part with only one possible value', () => {
    for (let trial = 0; trial < 5000; trial++) {
      const k = [2, 3, 5, 10][int(4)]
      const n = 1 + int(7)
      const values = Array.from({ length: n }, () => (rand() < 0.5 ? int(k + 1) : int(6 * k)))
      const fixed = Array.from({ length: n }, (_, i) => rand() < 0.2 && values[i] >= k)
      const total = values.reduce((a, b) => a + b, 0)
      const { status, safe } = protectPartition(values, k, { fixed })
      const shown = values.map((v, i) => show(v, status[i], k))
      // Primary suppression: nothing below k (zero included) is shown, and fixed parts always are.
      values.forEach((v, i) => {
        if (fixed[i]) expect(status[i]).toBe('exact')
        else if (v < k) expect(isExact(shown[i])).toBe(false)
      })
      if (total < k) {
        expect(shown.every((c, i) => fixed[i] || c === `<${k}`)).toBe(true)
        continue
      }
      const ranges = feasibleRanges(shown, total, k, fixed)
      const pinned = [...ranges.values()].filter(([lo, hi]) => lo === hi)
      if (safe) expect(pinned).toEqual([])
      else {
        // Unsafe only when fixed parts leave nothing else to hide: every non-fixed part is hidden.
        expect(fixed.some(Boolean)).toBe(true)
        values.forEach((_, i) => fixed[i] || expect(status[i]).not.toBe('exact'))
      }
      for (const [i, [lo, hi]] of ranges) {
        expect(values[i]).toBeGreaterThanOrEqual(lo)
        expect(values[i]).toBeLessThanOrEqual(hi)
      }
      // A hidden total: the parts must not all be shown.
      const h = protectPartition(values, k, { totalHidden: true })
      expect(h.status.some((s) => s !== 'exact')).toBe(true)
    }
  })

  it('hides the next smallest part when only one is small', () => {
    expect(protectPartition([1, 7, 30], 5).status).toEqual(['hidden', 'hidden', 'exact'])
    expect(protectPartition([12, 0, 40], 5).status).toEqual(['hidden', 'hidden', 'exact'])
    // Two small parts that add up to something other than 0 or 2·(k − 1) are safe as "<k".
    expect(protectPartition([1, 2, 30], 5).status).toEqual(['small', 'small', 'exact'])
    // Two zeros would be pinned at 0: another part is hidden with them.
    expect(protectPartition([0, 0, 30, 9], 5).status).toEqual(['hidden', 'hidden', 'exact', 'hidden'])
  })

  it('protects a two-level table as one partition', () => {
    const { cells, subtotals } = protectNested([[20, 1, 0], [12, 3, 2]], 5)
    for (const c of cells.flat()) if (!isExact(c)) expect(c === '<5' || c === SUPPRESSED).toBe(true)
    // Neither group's subtotal can be shown with a hidden part unless it can be worked out anyway.
    expect(subtotals.every((s) => s === SUPPRESSED || isExact(s))).toBe(true)
    expectUnpinnedNested(cells.flat(), 38, [20, 1, 0, 12, 3, 2])
  })
})

function expectUnpinnedNested(shown: Cell[], total: number, truth: number[]) {
  for (const [i, [lo, hi]] of feasibleRanges(shown, total, K)) {
    expect(lo).toBeLessThan(hi)
    expect(truth[i]).toBeGreaterThanOrEqual(lo)
    expect(truth[i]).toBeLessThanOrEqual(hi)
  }
}
