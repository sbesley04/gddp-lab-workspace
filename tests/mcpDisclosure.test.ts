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
import { setCellExclusion } from '../src/main/curation'
import { changeBetweenVisits, cohortCounts, compareGroups, correlate, correlationMatrix, describeVariable, principalComponents, qcOverview, studyOverview, summarize } from '../src/mcp/tools'
import { feasibleRanges, isExact, protectList, protectNested, protectPartition, ruleAwareValues, show, smallCombination, SUPPRESSED, type Cell } from '../src/mcp/disclosure'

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
  open = new Workspace(ws.project, { mode: 'aggregate', minCellSize: 1, showExtremes: false, minSummaryN: 1 })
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
        // The analysed count is protected like the others now (n leaves the summary when it is hidden).
        const fixed = [false, false, false, false, false]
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
    // The case from the review: a group with five values analysed and one not. Its "not analysed" counts are "<5"
    // (QC-excluded is 0: Marker has no QC-excluded value anywhere, a structural zero), and its observations are not
    // shown, because with them the one value not analysed could be placed.
    const a = summarize(ws, { datasetVersion: 1, variable: 'Marker', groupBy: 'Grp' }).groups.find((g) => g.group === 'C')!
    expect(a.analysed).toBe(5)
    expect(Object.values(a.notAnalysed)).toEqual(['<5', 0, '<5', '<5'])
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
      expectUnpinned(shown, b.participants, [t.counts.missing, t.counts.qcExcluded, t.counts.numeric, t.counts.censored, ...textTruth], [false, false, false, false, ...textCells.map(() => false)])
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

  it('never leaves a hidden part with only one possible value, even to a reader who knows the rule', () => {
    let bruteForced = 0
    for (let trial = 0; trial < 3000; trial++) {
      const k = [2, 3, 5, 10][int(4)]
      const n = 1 + int(6)
      const values = Array.from({ length: n }, () => (rand() < 0.5 ? int(k + 1) : int(4 * k)))
      const fixed = Array.from({ length: n }, (_, i) => rand() < 0.2 && values[i] >= k)
      const total = values.reduce((a, b) => a + b, 0)
      const { status, safe } = protectPartition(values, k, { fixed })
      const shown = values.map((v, i) => show(v, status[i], k))
      // Primary suppression: nothing below k (zero included) is shown, and fixed parts always are.
      values.forEach((v, i) => {
        if (fixed[i]) expect(status[i]).toBe('exact')
        else if (v < k) expect(isExact(shown[i])).toBe(false)
      })
      // One marker per partition, so "<k" against "suppressed" says nothing about which part is which.
      expect(new Set(shown.filter((c) => !isExact(c))).size).toBeLessThanOrEqual(1)
      if (total < k) {
        expect(shown.every((c, i) => fixed[i] || c === `<${k}`)).toBe(true)
        continue
      }
      const free = values.flatMap((v, i) => (fixed[i] ? [] : [v]))
      const hiddenIx = status.flatMap((x, i) => (x === 'exact' ? [] : [i]))
      const hiddenSum = hiddenIx.reduce((a, i) => a + values[i], 0)
      if (!safe) {
        // Unsafe only when there is too little left to hide: every free part is hidden, and they are one part or
        // all equal.
        values.forEach((_, i) => fixed[i] || expect(status[i]).not.toBe('exact'))
        expect(free.length <= 1 || new Set(free).size === 1).toBe(true)
      }
      // Pinned values are possible only next to fixed parts: one hidden part, or hidden parts that are all 0 (an n
      // equal to its total shows that the rest is 0). That residual is documented.
      const mayPin = !safe && (hiddenIx.length === 1 || hiddenSum === 0)
      if (mayPin) expect(fixed.some(Boolean)).toBe(true)
      else
        for (const [i, [lo, hi]] of feasibleRanges(shown, total, k, fixed)) {
          expect(lo, `part ${i} of ${values} pinned`).toBeLessThan(hi)
          expect(values[i]).toBeGreaterThanOrEqual(lo)
          expect(values[i]).toBeLessThanOrEqual(hi)
        }
      // The reader who knows the rule: every vector with the same visible parts and total that the rule would show
      // the same way. Brute force, so only for small hidden sums.
      if (!mayPin && hiddenIx.length <= 4 && hiddenSum <= 40) {
        bruteForced++
        for (const [i, vals] of ruleAwareValues(values, k, { fixed })) {
          expect(vals.has(values[i])).toBe(true)
          expect(vals.size, `part ${i} of ${values} (k ${k}) pinned for a rule-aware reader`).toBeGreaterThanOrEqual(2)
        }
      }
      // A hidden total: the parts must not all be shown.
      const h = protectPartition(values, k, { totalHidden: true })
      expect(h.status.some((x) => x !== 'exact')).toBe(true)
    }
    expect(bruteForced).toBeGreaterThan(500)
  })

  it('hides the next smallest values when the hidden ones would be pinned', () => {
    // One small part: hiding the next smallest is not enough if they could be told apart by the marker.
    expect(protectList([1, 7, 30], 5)).toEqual([SUPPRESSED, SUPPRESSED, 30])
    expect(protectList([12, 0, 40], 5)).toEqual([SUPPRESSED, SUPPRESSED, 40])
    // Two small parts that differ are safe as "<k".
    expect(protectList([1, 2, 30], 5)).toEqual(['<5', '<5', 30])
    // Two zeros would be pinned at 0: the next smallest value is hidden with them.
    expect(protectList([0, 0, 30, 9], 5)).toEqual([SUPPRESSED, SUPPRESSED, 30, SUPPRESSED])
    // The review's cases. [1, 5, 5] with total 11: the two fives are tied, so both are hidden with the one.
    expect(protectList([1, 5, 5], 5)).toEqual([SUPPRESSED, SUPPRESSED, SUPPRESSED])
    // The smallest value shown is exactly k.
    expect(protectList([1, 5, 9], 5)).toEqual([SUPPRESSED, SUPPRESSED, 9])
    expect(protectList([0, 0, 5, 5], 5)).toEqual([SUPPRESSED, SUPPRESSED, SUPPRESSED, SUPPRESSED])
    for (const [values, k] of [[[1, 5, 5], 5], [[1, 5, 9], 5], [[0, 0, 5, 5], 5], [[1, 7, 30], 5], [[0, 0, 30, 9], 5], [[2, 2, 2, 20], 5]] as [number[], number][])
      for (const [i, vals] of ruleAwareValues(values, k)) expect(vals.size, `${values}: part ${i}`).toBeGreaterThanOrEqual(2)
    // The old rule shown on [1, 5, 5]: "<5", "suppressed", 5 pins the pair to {1, 5}. A reader who knows the rule
    // can tell which is which only if the markers differ; they no longer do.
    expect(new Set(protectList([1, 5, 5], 5)).size).toBe(1)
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

// ------------------------------------------------------------------ the same filter on twin projects

/**
 * Twin projects that differ in a few values only, so the same filter (with the same description) selects different
 * people. Version 1 has one visit, 30 participants; version 2 has two visits (participants 1..26 at Baseline, 1..20
 * and 27 at Month 6). Age is per participant, the same at both visits.
 */
interface Twin {
  ageOf?: (i: number) => number
  censoredMarker?: number[]
  positiveNeg?: number[]
  /** Participants whose Marker is missing at every visit (default 2, 14 and 26). */
  missingMarker?: number[]
  /** Participants whose Cat is "East" instead of North or South. */
  east?: number[]
}
function twinCsv(t: Twin, twoVisits: boolean): string {
  const lines = ['Subject_ID,Event Name,Age,Grp,Marker,Marker2,Code,Cat,Neg']
  const row = (i: number, visit: string, shift: number) => {
    const age = t.ageOf ? t.ageOf(i) : 20 + i
    const grp = i <= 12 ? 'A' : i <= 24 ? 'B' : 'C'
    const marker = (t.missingMarker ?? [2, 14, 26]).includes(i) ? '' : i === 5 || t.censoredMarker?.includes(i) ? '<0.5' : i === 9 ? 'QNS' : String(5 + i * 0.37 + (i % 4) + shift)
    const marker2 = i === 3 ? '' : String(2 + i * 0.2 + ((i * 7) % 5) * 0.3 + shift / 2)
    const code = [10, 13, 16, 19, 22].includes(i) ? 'QNS' : String(1 + i * 0.1 + (i % 3))
    const cat = t.east?.includes(i) ? 'East' : i % 2 ? 'North' : 'South'
    const neg = t.positiveNeg?.includes(i) ? String(1 + i / 10) : String(-1 - i / 10)
    lines.push(`${id(i)},${visit},${age},${grp},${marker},${marker2},${code},${cat},${neg}`)
  }
  if (!twoVisits) for (let i = 1; i <= 30; i++) row(i, 'Baseline', 0)
  else
    for (let i = 1; i <= 27; i++) {
      if (i <= 26) row(i, 'Baseline', 0)
      if (i <= 20 || i === 27) row(i, 'Month 6', i <= 6 ? -1 : 2)
    }
  return lines.join('\n') + '\n'
}

function openTwin(t: Twin): { ws: Workspace; open: Workspace; done: () => void } {
  const d = mkdtempSync(join(tmpdir(), 'bari-mcp-twin-'))
  const proj = Project.create(d, 'Twin')
  importCsv(proj, twinCsv(t, false), 'twin_single.csv')
  importCsv(proj, twinCsv(t, true), 'twin_two_visits.csv')
  const w = Workspace.open(proj.dir)
  return {
    ws: w,
    open: new Workspace(w.project, { mode: 'aggregate', minCellSize: 1, showExtremes: false, minSummaryN: 1 }),
    done: () => {
      w.close()
      proj.close()
      rmSync(d, { recursive: true, force: true })
    }
  }
}

/** Every selection tool, as raw JSON text (errors included), for one selection. Nothing is normalised. */
function everyTool(w: Workspace, sel: { datasetVersion: number; where?: { variable: string; min?: number }[] }): string[] {
  const raw = (f: () => unknown) => {
    try {
      return JSON.stringify(f())
    } catch (e) {
      return `error: ${(e as Error).message}`
    }
  }
  const out = [
    raw(() => cohortCounts(w, sel)),
    ...['Marker', 'Code', 'Cat', 'Age', 'Neg'].map((variable) => raw(() => describeVariable(w, { ...sel, variable }))),
    raw(() => qcOverview(w, sel)),
    raw(() => summarize(w, { ...sel, variable: 'Marker', groupBy: 'Grp' })),
    raw(() => summarize(w, { ...sel, variable: 'Neg', transform: 'boxcox' })),
    raw(() => compareGroups(w, { ...sel, variable: 'Marker', groupBy: 'Grp' })),
    raw(() => correlate(w, { ...sel, x: 'Marker', y: 'Marker2' })),
    raw(() => correlationMatrix(w, { ...sel, variables: ['Marker', 'Marker2', 'Neg'] })),
    raw(() => principalComponents(w, { ...sel, variables: ['Marker', 'Marker2'], groupBy: 'Grp' }))
  ]
  if (sel.datasetVersion === 2) out.push(raw(() => changeBetweenVisits(w, { ...sel, variable: 'Marker', from: 'Baseline', to: 'Month 6', groupBy: 'Grp' })))
  return out
}

describe('MCP disclosure: the same filter selecting 0 or 1..4 participants', () => {
  // A: nobody is 60 or over. B: participants 18, 19 and 20 are (present at both visits in version 2, so with two
  // visits they give 6 rows from 3 people: rows of k or more from fewer than k participants).
  const a = () => openTwin({})
  const b = () => openTwin({ ageOf: (i) => ([18, 19, 20].includes(i) ? 43 + i : 20 + i) })
  let A: ReturnType<typeof openTwin>
  let B: ReturnType<typeof openTwin>
  beforeAll(() => {
    A = a()
    B = b()
  })
  afterAll(() => {
    A.done()
    B.done()
  })

  it('gives byte-identical answers in every tool, with one visit and with two', () => {
    for (const datasetVersion of [1, 2]) {
      const sel = { datasetVersion, where: [{ variable: 'Age', min: 60 }] }
      const ta = everyTool(A.ws, sel)
      const tb = everyTool(B.ws, sel)
      ta.forEach((x, i) => expect(tb[i], `tool ${i}, version ${datasetVersion}`).toBe(x))
      // Not vacuous: the selections really differ.
      expect(cohortCounts(A.open, sel).selection.participants).toBe(0)
      expect(cohortCounts(B.open, sel).selection.participants).toBe(3)
      if (datasetVersion === 2) expect(cohortCounts(B.open, sel).selection.rows).toBe(6)
    }
  })

  it('shows rows and per-visit counts of a small selection as "<k", never as "suppressed" (review finding 1)', () => {
    const sel = { datasetVersion: 2, where: [{ variable: 'Age', min: 60 }] }
    const c = cohortCounts(B.ws, sel)
    expect(c.selection.participants).toBe('<5')
    expect(c.selection.rows).toBe('<5')
    expect(c.byVisit.map((x) => x.participants)).toEqual(['<5', '<5'])
    const d = describeVariable(B.ws, { ...sel, variable: 'Marker' })
    expect(d.byVisit.map((x) => x.participants)).toEqual(['<5', '<5'])
  })
})

describe('MCP disclosure: warnings and notes do not depend on 0 versus 1..k−1 (review findings 2 and 7)', () => {
  // A: one censored Marker value (participant 5) and no positive Neg. C: two more censored values and two positive
  // Neg values. Both are below k, so every warning must read the same. D: participants 7 and 8 censored at both
  // visits, so version 2 has six censored rows (k or more) from three participants.
  let A: ReturnType<typeof openTwin>
  let C: ReturnType<typeof openTwin>
  let D: ReturnType<typeof openTwin>
  beforeAll(() => {
    A = openTwin({})
    C = openTwin({ censoredMarker: [25, 26], positiveNeg: [1, 2] })
    D = openTwin({ censoredMarker: [7, 8] })
  })
  afterAll(() => {
    A.done()
    C.done()
    D.done()
  })

  it('gives the same warnings in every tool', () => {
    const warnings = (w: Workspace, sel: { datasetVersion: number }) =>
      everyTool(w, sel).map((x) => {
        if (x.startsWith('error')) return x
        const j = JSON.parse(x) as { warnings?: unknown; error?: unknown }
        return JSON.stringify([j.warnings, j.error])
      })
    for (const datasetVersion of [1, 2]) expect(warnings(C.ws, { datasetVersion })).toEqual(warnings(A.ws, { datasetVersion }))
    // Box-Cox: with fewer than k positive values (none, or two), λ is not estimable in both, with the same note.
    const note = (w: Workspace) => summarize(w, { datasetVersion: 1, variable: 'Neg', transform: 'boxcox' }).warnings.find((x) => x.includes('Box-Cox'))
    expect(note(C.ws)).toBe(note(A.ws))
    expect(note(A.ws)).toMatch(/fewer than 5 positive values, possibly none/)
    // Six censored observations from three participants: the warnings about censored values read as with one.
    const w = (x: Workspace, f: (x: Workspace) => { warnings: string[] }) => f(x).warnings.filter((m) => /censored/.test(m))
    for (const f of [(x: Workspace) => summarize(x, { datasetVersion: 2, variable: 'Marker' }), (x: Workspace) => compareGroups(x, { datasetVersion: 2, variable: 'Marker', groupBy: 'Grp' })])
      expect(w(D.ws, f)).toEqual(w(A.ws, f))
    expect(summarize(D.open, { datasetVersion: 2, variable: 'Marker' }).groups[0].notAnalysed.censored).toBe(6)
  })
})

describe('MCP disclosure: one answer for the same selection in every tool (review finding 4)', () => {
  it('reports the same participants, rows and visit counts in cohort_counts, change_between_visits and the rest', () => {
    // Version 2: 6 participants only at Baseline, 1 only at Month 6, 20 at both. One pattern is below k.
    const sel = { datasetVersion: 2, visits: ['Baseline', 'Month 6'] }
    const cc = cohortCounts(ws, sel)
    const ch = changeBetweenVisits(ws, { datasetVersion: 2, variable: 'Marker', from: 'Baseline', to: 'Month 6' })
    const d = describeVariable(ws, { ...sel, variable: 'Marker' })
    const s = summarize(ws, { ...sel, variable: 'Marker' })
    for (const r of [ch, d, s]) expect(r.selection).toEqual(cc.selection)
    expect(d.byVisit.map((b) => b.participants)).toEqual(cc.byVisit.map((b) => b.participants))
    // Rows, the per-visit counts and the visit pattern would give the one participant seen only at Month 6 back.
    expect(cc.selection.rows).toBe(SUPPRESSED)
    expect(cc.byVisit.map((b) => b.participants)).toEqual([SUPPRESSED, SUPPRESSED])
    expect(Object.values(cc.visitsPerParticipant)).toEqual([SUPPRESSED, SUPPRESSED])
    expect([ch.participantsWithOnlyFrom, ch.participantsWithOnlyTo]).toEqual([SUPPRESSED, SUPPRESSED])
    // Not vacuous: the true counts.
    const t = changeBetweenVisits(open, { datasetVersion: 2, variable: 'Marker', from: 'Baseline', to: 'Month 6' })
    expect([t.participantsWithOnlyFrom, t.participantsWithOnlyTo]).toEqual([6, 1])
  })

  it('shows them, consistently, when every attendance pattern holds at least k participants', () => {
    // Participants 1..20 at both visits, 21..26 only at Baseline, 27..31 only at Month 6.
    const lines = ['Subject_ID,Event Name,Marker']
    for (let i = 1; i <= 31; i++) {
      if (i <= 26) lines.push(`${id(i)},Baseline,${10 + i}`)
      if (i <= 20 || i >= 27) lines.push(`${id(i)},Month 6,${12 + i}`)
    }
    const d = mkdtempSync(join(tmpdir(), 'bari-mcp-clean-'))
    const proj = Project.create(d, 'Clean')
    importCsv(proj, lines.join('\n') + '\n', 'clean.csv')
    const w = Workspace.open(proj.dir)
    try {
      const cc = cohortCounts(w, { visits: ['Baseline', 'Month 6'] })
      const ch = changeBetweenVisits(w, { variable: 'Marker', from: 'Baseline', to: 'Month 6' })
      expect(ch.selection).toEqual(cc.selection)
      expect(cc.selection).toMatchObject({ participants: 31, rows: 51 })
      expect(cc.byVisit.map((b) => b.participants)).toEqual([26, 25])
      expect(cc.visitsPerParticipant).toEqual({ '1 visit': 11, '2 visits': 20 })
      // The two tools agree on the patterns: only "from" = Baseline − both, only "to" = Month 6 − both.
      expect(ch.participantsWithOnlyFrom).toBe(26 - 20)
      expect(ch.participantsWithOnlyTo).toBe(25 - 20)
    } finally {
      w.close()
      proj.close()
      rmSync(d, { recursive: true, force: true })
    }
  })
})

describe('MCP disclosure: observations from fewer than k participants (review finding 3)', () => {
  it('shows a QC category\'s observations only when at least k participants contribute, as for none otherwise', () => {
    const build = (excludeFor: string[]) => {
      const d = mkdtempSync(join(tmpdir(), 'bari-mcp-qc-'))
      const proj = Project.create(d, 'QC')
      importCsv(proj, twinCsv({}, false), 'qc.csv')
      const snap = Workspace.open(proj.dir)
      const version = snap.version()
      const s = snap.snapshot(version.id)
      // One participant, six excluded observations (one per variable): a category total of k or more from one person.
      for (const pid of excludeFor)
        for (const key of ['Marker', 'Marker2', 'Code', 'Neg', 'Age', 'Cat']) {
          const v = s.variables.find((x) => x.header === key)!
          const row = s.rows.find((r) => r.participantId === pid)!
          setCellExclusion(proj, { datasetVersionId: version.id, varKey: v.key, participantId: pid, visitId: row.visitId, excluded: true, author: 'Test RA', reason: 'synthetic' })
        }
      snap.close()
      const w = Workspace.open(proj.dir)
      return {
        w,
        done: () => {
          w.close()
          proj.close()
          rmSync(d, { recursive: true, force: true })
        }
      }
    }
    const one = build([id(4)])
    try {
      // The same dataset, two selections: with participant 4 (six excluded observations from one person) and without
      // (Age 25 and over, so none). Both must read the same.
      const cat = (w: Workspace, sel: object) => (qcOverview(w, sel).byCategory as Record<string, { observations: Cell; participants: Cell }>)['Curator exclusion']
      expect(cat(one.w, {})).toEqual(cat(one.w, { where: [{ variable: 'Age', min: 25 }] }))
      expect(cat(one.w, {}).observations).toBe(SUPPRESSED)
      expect(cat(one.w, {}).participants).toBe('<5')
      // A category with no flags anywhere in the dataset version is a structural zero, shown as 0.
      expect((qcOverview(one.w, {}).byCategory as Record<string, { observations: Cell }>)['Unresolved formatting'].observations).toBe(0)
      // Not vacuous: six observations were excluded.
      const open = new Workspace(one.w.project, { mode: 'aggregate', minCellSize: 1, showExtremes: false })
      expect((qcOverview(open, {}).byCategory as Record<string, { observations: Cell }>)['Curator exclusion'].observations).toBe(6)
    } finally {
      one.done()
    }
  })
})

describe('MCP disclosure: PCA group means (review finding 6)', () => {
  it('never withholds the means of exactly one group while showing the others', () => {
    // Scores are centred: sum over groups of n × mean = 0, so one withheld group's means would follow from the rest.
    for (const min of [21, 30, 33, 36, 40]) {
      const res = principalComponents(ws, { datasetVersion: 1, variables: ['Marker', 'Marker2'], groupBy: 'Grp', where: [{ variable: 'Age', min }] }) as Record<string, any>
      if (!res.groupMeanScores) continue
      const hidden = (res.groupMeanScores as { meanScores: unknown }[]).filter((g) => g.meanScores === 'suppressed').length
      const shown = res.groupMeanScores.length - hidden
      expect(hidden === 1 && shown > 0, `Age ≥ ${min}`).toBe(false)
    }
    // With every group large enough (here with the minimum summary n lowered to k), every group's means are shown.
    const low = new Workspace(ws.project, { ...ws.policy, minSummaryN: 5 })
    const res = principalComponents(low, { datasetVersion: 1, variables: ['Marker', 'Marker2'], groupBy: 'Grp' }) as Record<string, any>
    expect(res.groupMeanScores.map((g: { meanScores: unknown }) => g.meanScores === 'suppressed')).toEqual([false, false, false])
  })
})

describe('MCP disclosure: rows from fewer than k participants in pooled visits', () => {
  // Version 2 pools two visits. Participants 18..22 are "East" (5 people, so the label is named). In P, East's Marker
  // is missing for all five; in Q only for 21 and 22, so East has 6 complete rows from 3 people (18..20, both visits).
  // M has Marker missing for 2, 14 and 26 (5 rows from 3 people); N for 26 only (1 row). Both have some missing values,
  // so in both the missing count is not a structural zero.
  let P: ReturnType<typeof openTwin>
  let Q: ReturnType<typeof openTwin>
  let M: ReturnType<typeof openTwin>
  let N: ReturnType<typeof openTwin>
  beforeAll(() => {
    const east = [18, 19, 20, 21, 22]
    P = openTwin({ east, missingMarker: [2, 14, 26, ...east] })
    Q = openTwin({ east, missingMarker: [2, 14, 26, 21, 22] })
    M = openTwin({})
    N = openTwin({ missingMarker: [26] })
  })
  afterAll(() => {
    for (const t of [P, Q, M, N]) t.done()
  })
  const sel = { datasetVersion: 2 }

  it('principal_components: a group of 6 rows from 3 people looks like an empty group', () => {
    const east = (w: Workspace) => ((principalComponents(w, { ...sel, variables: ['Marker', 'Marker2'], groupBy: 'Cat' }) as Record<string, any>).groupMeanScores as { group: string }[]).find((g) => g.group === 'East')
    expect(east(Q.ws)).toEqual(east(P.ws))
    expect(east(Q.ws)).toEqual({ group: 'East', n: SUPPRESSED, meanScores: SUPPRESSED })
    // Not vacuous: six complete rows in Q, none in P.
    expect(east(Q.open)).toMatchObject({ n: 6 })
    expect(east(P.open)).toMatchObject({ n: 0 })
  })

  it('compare_groups and summarize: refused or withheld as for an empty group', () => {
    const cmp = (w: Workspace) => outcome(() => compareGroups(w, { ...sel, variable: 'Marker', groupBy: 'Cat', groups: ['North', 'East'] }))
    expect(cmp(Q.ws)).toEqual(cmp(P.ws))
    expect(cmp(Q.ws)).toMatch(/^error: Group\(s\) "East"/)
    const grp = (w: Workspace) => summarize(w, { ...sel, variable: 'Marker', groupBy: 'Cat' }).groups.find((g) => g.group === 'East')!
    expect(grp(Q.ws).summary).toEqual(grp(P.ws).summary)
    expect(grp(Q.ws).analysed).toEqual(grp(P.ws).analysed)
    expect(grp(Q.open).analysed).toBe(6)
  })

  it('summarize and correlate: a count of 5 rows from 3 people looks like a count of none', () => {
    // Missing Marker: 5 rows from 3 people in M, one row in N. Everything except the analysed / complete count (the n
    // behind the statistics, which differs by those 5 rows) must read the same.
    const na = (w: Workspace) => summarize(w, { ...sel, variable: 'Marker', groupBy: 'Grp' }).groups.map((g) => [g.group, g.notAnalysed, g.observations])
    expect(na(M.ws)).toEqual(na(N.ws))
    const pairs = (w: Workspace) => {
      const { complete: _c, ...rest } = correlate(w, { ...sel, x: 'Marker', y: 'Marker2' }).pairs as Record<string, Cell>
      return rest
    }
    expect(pairs(M.ws)).toEqual(pairs(N.ws))
    expect(pairs(M.ws).missingX).toBe(SUPPRESSED)
    // Not vacuous.
    expect(summarize(M.open, { ...sel, variable: 'Marker' }).groups[0].notAnalysed.missing).toBe(5)
    expect(correlate(M.open, { ...sel, x: 'Marker', y: 'Marker2' }).pairs.missingX).toBe(5)
    // The pair counts of correlation_matrix too: with pooled visits none is returned, and the diagonal is left out.
    const n = (w: Workspace) => correlationMatrix(w, { ...sel, variables: ['Marker', 'Marker2'] }).n
    expect(n(M.ws)).toEqual(n(N.ws))
    expect(n(M.ws)).toEqual([[null, SUPPRESSED], [SUPPRESSED, null]])
  })
})

/**
 * Version 1, one visit, 60 participants: Age 21..80 (one per year), Grp A/B/C of 20, Z with distinct values, X missing
 * for 2 participants and Y for 3 (one in common), D equal to 4 for everyone in group A. Version 2 is the clean case:
 * the same 60 participants and groups, every value present, nothing flagged.
 */
const zOf = (i: number) => Number((1 + ((i * 13) % 19) * 0.3 + i * 0.001).toFixed(3))
function smallNCsv(): string {
  const lines = ['Subject_ID,Event Name,Age,Grp,Z,X,Y,D']
  for (let i = 1; i <= 60; i++) {
    const grp = i <= 20 ? 'A' : i <= 40 ? 'B' : 'C'
    const x = [3, 4].includes(i) ? '' : (10 + ((i * 37) % 23) * 0.7).toFixed(2)
    const y = [4, 7, 8].includes(i) ? '' : (5 + ((i * 11) % 17) * 0.4).toFixed(2)
    const dv = grp === 'A' ? '4' : (3 + (i % 7) * 0.5).toFixed(1)
    lines.push(`${id(i)},Baseline,${20 + i},${grp},${zOf(i)},${x},${y},${dv}`)
  }
  return lines.join('\n') + '\n'
}
function cleanCsv(): string {
  const lines = ['Subject_ID,Event Name,Grp,Z,W']
  for (let i = 1; i <= 60; i++) lines.push(`${id(i)},Baseline,${i <= 20 ? 'A' : i <= 40 ? 'B' : 'C'},${zOf(i)},${(2 + ((i * 7) % 29) * 0.2).toFixed(2)}`)
  return lines.join('\n') + '\n'
}

/** Every whole number ≥ 0 in a result, except identifiers of versions and settings. */
function countsIn(x: unknown, skip = new Set(['datasetVersion', 'metadataVersion', 'version', 'components', 'summary', 'r', 'loadings', 'groupMeanScores'])): number[] {
  if (typeof x === 'number') return Number.isInteger(x) && x >= 0 ? [x] : []
  if (Array.isArray(x)) return x.flatMap((y) => countsIn(y, skip))
  if (x && typeof x === 'object') return Object.entries(x).flatMap(([key, y]) => (skip.has(key) ? [] : countsIn(y, skip)))
  return []
}

describe('MCP disclosure: values worked out from small summaries (review round 3)', () => {
  let root: string
  let w: Workspace
  let low: Workspace
  let proj: Project
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'bari-mcp-small-'))
    proj = Project.create(root, 'SmallN')
    importCsv(proj, smallNCsv(), 'small.csv')
    importCsv(proj, cleanCsv(), 'clean.csv')
    w = Workspace.open(proj.dir)
    // The behaviour before the minimum summary n, to show each attack is real.
    low = new Workspace(w.project, { ...w.policy, minSummaryN: 1 })
  })
  afterAll(() => {
    w.close()
    proj.close()
    rmSync(root, { recursive: true, force: true })
  })
  const truthZ = (minAge: number) => Array.from({ length: 80 - minAge + 1 }, (_, j) => zOf(minAge - 20 + j)).sort((a, b) => a - b)
  type Summary = Record<string, unknown>
  const summaryOf = (wk: Workspace, minAge: number, variable = 'Z') => summarize(wk, { datasetVersion: 1, variable, where: [{ variable: 'Age', min: minAge }] }).groups[0].summary as Summary

  it('n = 5: the quartiles are three values, and the mean and SD give the other two; now withheld', () => {
    const t = truthZ(76)
    expect(t).toHaveLength(5)
    // The attack on the old output: x2..x4 from the quartiles, then x1 + x5 and x1² + x5² from the mean and SD.
    const s = summaryOf(low, 76) as Record<string, number>
    const [x2, x3, x4] = [s.q1, s.median, s.q3]
    const sum = 5 * s.mean - x2 - x3 - x4
    const sq = 4 * s.sd ** 2 + 5 * s.mean ** 2 - x2 ** 2 - x3 ** 2 - x4 ** 2
    const disc = Math.sqrt(Math.max(0, 2 * sq - sum ** 2))
    const rebuilt = [(sum - disc) / 2, x2, x3, x4, (sum + disc) / 2]
    rebuilt.forEach((v, i) => expect(v).toBeCloseTo(t[i], 1))
    // With the default policy only n comes back.
    const now = summaryOf(w, 76)
    expect(Object.keys(now)).toEqual(['n', 'summary'])
    expect(now.summary).toMatch(/fewer than 10 values/)
  })

  it('n = 6 and 7: the median interval ran from the lowest to the highest value; now withheld', () => {
    for (const minAge of [75, 74]) {
      const t = truthZ(minAge)
      const old = summaryOf(low, minAge)
      // The old interval [x(1), x(n)] gave the withheld minimum and maximum. Now the interval itself is withheld
      // whenever an end is one of the two lowest or highest values, even with the minimum summary n lowered.
      expect(typeof old.medianCi95).toBe('string')
      expect(JSON.stringify(old)).not.toContain(String(t[0]))
      expect(JSON.stringify(old)).not.toContain(String(t[t.length - 1]))
      expect(Object.keys(summaryOf(w, minAge))).toEqual(['n', 'summary'])
    }
    // Where an interval is shown, both ends lie strictly inside the second-lowest and second-highest values.
    for (const minAge of [21, 41, 61]) {
      const s = summaryOf(w, minAge) as { medianCi95: unknown }
      const t = truthZ(minAge)
      if (Array.isArray(s.medianCi95)) {
        expect(s.medianCi95[0]).toBeGreaterThan(t[1])
        expect(s.medianCi95[1]).toBeLessThan(t[t.length - 2])
      }
    }
  })

  it('applies the same minimum to describe_variable, compare_groups and change summaries', () => {
    const d = describeVariable(w, { datasetVersion: 1, variable: 'Z', where: [{ variable: 'Age', min: 75 }] }).byVisit[0] as { summary?: Summary }
    expect(d.summary === undefined || Object.keys(d.summary).every((key) => key === 'n' || key === 'summary')).toBe(true)
    expect(() => compareGroups(w, { datasetVersion: 1, variable: 'Z', groupBy: 'Grp', where: [{ variable: 'Age', min: 55 }] })).toThrow(/fewer than 10 usable values/)
  })

  it('withholds a summary whose values are all equal, which would be every value', () => {
    const groups = summarize(w, { datasetVersion: 1, variable: 'D', groupBy: 'Grp' }).groups
    const a = groups.find((g) => g.group === 'A')!.summary as Summary
    expect(a.summary).toMatch(/all values are equal; the value is withheld/)
    expect(JSON.stringify(a)).not.toMatch(/"mean"|"median"/)
  })

  it('leaves no count from 1 to k − 1 derivable by inclusion and exclusion in correlation_matrix, PCA and describe_variable', () => {
    const sel = { datasetVersion: 1 }
    // Not vacuous: the true pair counts and diagonal give 60 − 58 = 2 participants missing X.
    const truth = correlationMatrix(new Workspace(w.project, { ...w.policy, minCellSize: 1 }), { ...sel, variables: ['X', 'Y', 'Z'] })
    const trueN = [...truth.n.flat().filter((c): c is number => typeof c === 'number'), 58, 57, 60, 60]
    expect(smallCombination(trueN, K).found).toBe(true)
    const m = correlationMatrix(w, { ...sel, variables: ['X', 'Y', 'Z'] })
    expect(m.n.every((row, i) => row[i] === null)).toBe(true)
    expect(m.r[0][1]).not.toBeNull() // the coefficients are still shown
    const rows = cohortCounts(w, sel).selection.rows
    for (const res of [m, principalComponents(w, { ...sel, variables: ['X', 'Y', 'Z'] }), describeVariable(w, { ...sel, variable: 'X' }), describeVariable(w, { ...sel, variable: 'Y' })]) {
      const found = smallCombination([...countsIn(res), ...(isExact(rows) ? [rows] : [])], K)
      expect(found.found, found.example).toBe(false)
    }
  })

  it('usability: one visit, 60 participants, groups of 20, nothing missing, flagged, censored or text', () => {
    const sel = { datasetVersion: 2 }
    const s = summarize(w, { ...sel, variable: 'Z', groupBy: 'Grp' })
    for (const g of s.groups) {
      expect(g.participants).toBe(20)
      expect(g.observations).toBe(20)
      expect(g.analysed).toBe(20)
      expect(Object.values(g.notAnalysed)).toEqual([0, 0, 0, 0])
      expect((g.summary as Summary).n).toBe(20)
    }
    const d = describeVariable(w, { ...sel, variable: 'Z' }).byVisit[0]
    expect(d.participants).toBe(60)
    expect((d.counts as Record<string, Cell>).included).toBe(60)
    expect(compareGroups(w, { ...sel, variable: 'Z', groupBy: 'Grp' }).groups.map((g) => (g as { n: Cell }).n)).toEqual([20, 20, 20])
  })

  it('usability: one curator exclusion hides only what it touches; categories without flags anywhere show 0', () => {
    const snap = w.snapshot(w.version(2).id)
    const wVar = snap.variables.find((v) => v.header === 'W')!
    setCellExclusion(proj, { datasetVersionId: w.version(2).id, varKey: wVar.key, participantId: id(7), visitId: snap.rows[0].visitId, excluded: true, author: 'Test RA', reason: 'synthetic' })
    const w2 = Workspace.open(proj.dir)
    try {
      const qc = studyOverview(w2).latest!.qcFlaggedObservations as Record<string, Cell>
      expect(qc['Curator exclusion']).toBe(SUPPRESSED)
      for (const [cat, c] of Object.entries(qc)) if (cat !== 'Curator exclusion') expect(c).toBe(0)
      // Z is untouched: still exact, group by group.
      expect(summarize(w2, { datasetVersion: 2, variable: 'Z', groupBy: 'Grp' }).groups.map((g) => g.observations)).toEqual([20, 20, 20])
    } finally {
      w2.close()
    }
  })
})

describe('MCP disclosure: a summary whose count is hidden', () => {
  let root: string
  let w: Workspace
  let proj: Project
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'bari-mcp-hidden-n-'))
    proj = Project.create(root, 'HiddenN')
    // Marker is missing for participants 1..5 (ages 21..25) and numeric for the rest.
    const lines = ['Subject_ID,Event Name,Age,Marker']
    for (let i = 1; i <= 30; i++) lines.push(`${id(i)},Baseline,${20 + i},${i <= 5 ? '' : String(5 + i * 0.37 + (i % 4))}`)
    importCsv(proj, lines.join('\n') + '\n', 'hidden.csv')
    w = Workspace.open(proj.dir)
  })
  afterAll(() => {
    w.close()
    proj.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('does not tell "all analysed" from "none analysed" when both counts are hidden', () => {
    const allNumeric = { variable: 'Marker', where: [{ variable: 'Age', min: 31, max: 35 }] }
    const allMissing = { variable: 'Marker', where: [{ variable: 'Age', min: 21, max: 25 }] }
    expect(JSON.stringify(summarize(w, allNumeric).groups)).toBe(JSON.stringify(summarize(w, allMissing).groups))
    expect(JSON.stringify(describeVariable(w, allNumeric).byVisit)).toBe(JSON.stringify(describeVariable(w, allMissing).byVisit))
  })

  it('gives no total of cell comments in the overview, which would give back a variable\'s protected count', () => {
    const latest = studyOverview(w).latest as Record<string, unknown>
    expect(latest).not.toHaveProperty('comments')
    expect(latest.headerComments).toBe(0)
  })
})
