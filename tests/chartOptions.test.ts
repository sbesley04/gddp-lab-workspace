// The mean ± CI bars drawn on a distribution chart are the statistics panel's numbers.
import { beforeAll, describe, expect, it } from 'vitest'
import type { DistributionData, DistributionGroup, PlotPoint } from '@core/chartData'
import { MISSING_GROUP } from '@core/chartData'
import { summarize } from '@core/stats'
import { censoringOf } from '@core/censoring'
import { analyseDistribution } from '@core/analysisRun'
import { normalizeChart } from '@core/chartStyle'
import type { CellValue, VariableInfo } from '@core/types'

let distributionOption: typeof import('../src/renderer/src/components/chartOptions').distributionOption

beforeAll(async () => {
  // The option builder reads CSS variables for its palette; the defaults are enough here.
  const g = globalThis as Record<string, unknown>
  g.document ??= { documentElement: {}, body: {} }
  g.getComputedStyle ??= () => ({ getPropertyValue: () => '', fontFamily: 'sans-serif' })
  ;({ distributionOption } = await import('../src/renderer/src/components/chartOptions'))
})

const pt = (row: number, pid: string, value: number): PlotPoint => ({ row, participantId: pid, value, flagged: false, unresolved: false })
const cell = (p: PlotPoint): CellValue => ({ k: 'number', v: p.value, raw: String(p.value) })
const group = (label: string, pts: PlotPoint[], hidden: PlotPoint[] = []): DistributionGroup => ({
  label,
  points: pts,
  nonPositiveHidden: hidden,
  summary: summarize([...pts, ...hidden].map(cell)),
  censoring: censoringOf([...pts, ...hidden].map(cell))
})
const data = (groups: DistributionGroup[]): DistributionData => ({
  groups,
  totals: { rows: 0, participants: 0, usableNumeric: 0, missing: 0, censored: 0, nonNumeric: 0, qcExcluded: 0 },
  transformDropped: 0,
  transformNotes: [],
  categories: [],
  logValid: true,
  logReason: null
})
const measure = { key: 'k0', header: 'IL6', meta: { displayLabel: { value: null }, unit: { value: null } } } as unknown as VariableInfo
const chart = (yScale: 'linear' | 'log') =>
  normalizeChart({ type: 'distribution', measureKey: 'k0', compareKey: null, groupKey: null, xScale: 'linear', yScale, tableColumns: [], analysis: { requested: true, meanCi: true } } as never)
const ctx = { dark: false, highlight: new Set<number>(), subtitle: '' }
const bars = (built: ReturnType<typeof distributionOption>) =>
  ((built.option.series as { type: string; data: number[][] }[]).find((s) => s.type === 'custom')?.data ?? []) as number[][]

describe('distribution chart: mean ± 95% CI', () => {
  it('includes the values a log axis hides, as the statistics panel does', () => {
    const a = group('A', [pt(0, 'p1', 2), pt(1, 'p2', 4), pt(2, 'p3', 6), pt(3, 'p4', 8)], [pt(4, 'p5', 0)])
    const d = data([a])
    const panel = analyseDistribution(d).groups[0].d
    const built = distributionOption(d, measure, null, chart('linear'), ctx)
    expect(bars(built)[0][1]).toBeCloseTo(panel.mean!, 12)
    expect(bars(built)[0][2]).toBeCloseTo(panel.meanCi!.lower, 12)
  })

  it('is not blocked by repeated participants in the missing-group group, which the panel leaves out', () => {
    const a = group('A', [pt(0, 'p1', 2), pt(1, 'p2', 4), pt(2, 'p3', 5)])
    const b = group('B', [pt(3, 'p4', 3), pt(4, 'p5', 6), pt(5, 'p6', 7)])
    const missing = group(MISSING_GROUP, [pt(6, 'p1', 2.5), pt(7, 'p4', 3.5)])
    const d = data([a, b, missing])
    expect(analyseDistribution(d).blocked).toBe(false)
    const built = distributionOption(d, measure, null, chart('linear'), ctx)
    expect(built.notices.some((n) => n.includes('more than one visit'))).toBe(false)
    expect(bars(built).map((b) => b[0])).toEqual([0, 1])
  })
})
