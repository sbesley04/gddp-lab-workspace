// What a chart draws, read back from the rendered SVG: an interval must sit where its numbers say, and the legend must
// describe the same marks.
import * as echarts from 'echarts/core'
import { BoxplotChart, CustomChart, LineChart, ScatterChart } from 'echarts/charts'
import { BrushComponent, GridComponent, LegendComponent, TitleComponent, ToolboxComponent, TooltipComponent } from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'
import { describe, expect, it, vi } from 'vitest'
import { linearFit } from '@core/analysis'
import { normalizeChart } from '@core/chartStyle'
import { distributionData, scatterData } from '@core/chartData'
import { panelContent } from '@core/figureText'
import { printStyle } from '@core/paper'
import { computeSelection } from '@core/selection'
import { emptyFilter, type ChartConfig, type DatasetSnapshot, type SelectionSpec } from '@core/types'
import { classifyValue } from '@core/values'
import { distributionOption, scatterOption } from '../src/renderer/src/components/chartOptions'
import { variable } from './synthetic'

vi.mock('../src/renderer/src/components/EChart', () => ({ cssVar: (_: string, fallback = '#000') => fallback, jitter: () => 0 }))
echarts.use([BoxplotChart, CustomChart, LineChart, ScatterChart, BrushComponent, GridComponent, LegendComponent, TitleComponent, ToolboxComponent, TooltipComponent, SVGRenderer])

const X = [1, 2, 3, 4, 5, 6, 7, 8]
const Y = [-5, -2, -3, 0, 1, -1, 3, 4]
function snapshot(y: (number | null)[]): DatasetSnapshot {
  return {
    datasetVersionId: 'd', versionNumber: 1, sourceFileName: 's', sourceSha256: 'a'.repeat(64), sheetName: 's', importedAt: '', sourceKind: 'csv', metadataVersion: 1,
    visits: [{ id: 'v0', name: 'Baseline', order: 1, actualDate: null }],
    rows: y.map((_, i) => ({ index: i, rowNumber: i + 2, participantId: `SYN-${i}`, visitId: 'v0' })),
    variables: [variable(0, 'y', 'numeric'), variable(1, 'x', 'numeric')], values: [y.map((v) => classifyValue(v)), y.map((_, i) => classifyValue(X[i]))], flags: [], annotations: []
  }
}
const spec: SelectionSpec = { datasetVersionId: 'd', visitIds: 'all', participantIds: null, qc: { exclude: [] }, filter: emptyFilter() }
const chart = (c: Partial<ChartConfig>) =>
  normalizeChart({ type: 'distribution', measureKey: 'y', compareKey: null, groupKey: null, xScale: 'linear', yScale: 'linear', tableColumns: [], style: printStyle('publication'), analysis: { requested: true, fitLine: true, confidenceBand: true, predictionBand: false, meanCi: true }, ...c })
const ctx = { dark: false, highlight: new Set<number>(), subtitle: '' }
function render(option: echarts.EChartsCoreOption) {
  const c = echarts.init(null, undefined, { renderer: 'svg', ssr: true, width: 500, height: 400 })
  c.setOption({ ...option, animation: false })
  return { svg: c.renderToSVGString(), at: (p: [number, number]) => c.convertToPixel({ gridIndex: 0 }, p) as [number, number] }
}

describe('confidence band', () => {
  it('spans its lower and upper bounds, also when they are below zero', () => {
    const sel = computeSelection(snapshot(Y), spec)
    const { option } = scatterOption(scatterData(sel, 1, 0, 'linear', 'linear'), sel.ctx.snapshot.variables[1], sel.ctx.snapshot.variables[0], chart({ type: 'scatter', compareKey: 'x' }), ctx)
    const { svg, at } = render(option)
    // The band is the only filled outline with this many corners: 61 along the top and 61 back along the bottom.
    const area = [...svg.matchAll(/<path d="([^"]+Z)"/g)].map((m) => [...m[1].matchAll(/(-?[\d.]+)[ ,](-?[\d.]+)/g)].map((p) => [Number(p[1]), Number(p[2])])).filter((p) => p.length > 100)
    expect(area).toHaveLength(1)
    const band = linearFit(X, Y)!.band
    for (const x of [1, 8]) {
      const b = band(x)
      for (const y of [b.lower, b.upper]) {
        const [px, py] = at([x, y])
        expect(Math.min(...area[0].map(([ax, ay]) => Math.hypot(ax - px, ay - py))), `${x}, ${y}`).toBeLessThan(1)
      }
    }
    expect(band(1).upper).toBeLessThan(0) // the whole interval is below zero at the left edge
  })
})

describe('mean marker and box limits', () => {
  const marker = (y: (number | null)[], c: Partial<ChartConfig>) => {
    const s = snapshot(y)
    const sel = computeSelection(s, spec)
    const full = chart(c)
    const built = distributionOption(distributionData(sel, 0, null, full.yScale), s.variables[0], null, full, ctx)
    const custom = (built.option.series as { type: string; data: number[][]; clip?: boolean }[]).find((x) => x.type === 'custom')
    return { custom, notices: built.notices.join(' '), legend: panelContent(s, spec, full).legend.join(' ') }
  }
  it('uses every value, as the results text does', () => {
    const { custom, legend } = marker([1, 2, 3, 4, 5, 6, 7, 12], {})
    expect(custom!.data[0][1]).toBe(5)
    expect(legend).toContain('show the mean and its 95% confidence interval')
    expect(legend).not.toContain('cut at the axis limits')
  })
  it('is left out, and said to be, when a log axis cannot show it', () => {
    // A zero among the values: no box and no mean. The mean of the positive values only would contradict the results text.
    const zero = marker([0, 2, 3, 4, 5, 6, 7, 12], { yScale: 'log' })
    expect(zero.custom!.data).toEqual([])
    expect(zero.notices).toContain('log axis cannot show it')
    expect(zero.legend).not.toContain('show the mean')
    // All positive, but skewed enough for the interval to reach below zero.
    const skewed = marker([1, 1, 1, 1, 1, 1, 1, 400], { yScale: 'log' })
    expect(skewed.custom!.data).toEqual([])
    expect(skewed.legend).toContain('No mean is drawn because its 95% confidence interval reaches zero or below.')
  })
  it('says when boxes, whiskers and means are cut at the axis limits', () => {
    const { custom, legend } = marker([1, 2, 3, 4, 5, 6, 7, 12], { yMax: 4 })
    expect(custom!.clip).toBe(true)
    expect(legend).toContain('Boxes, whiskers and means are cut at the axis limits.')
    expect(legend).toContain('4 beyond the axis limits')
  })
})
