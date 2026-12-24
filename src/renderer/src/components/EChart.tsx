import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import * as echarts from 'echarts/core'
import { ScatterChart, BoxplotChart, LineChart, CustomChart, BarChart, HeatmapChart } from 'echarts/charts'
import { GridComponent, TooltipComponent, TitleComponent, BrushComponent, ToolboxComponent, LegendComponent, VisualMapComponent } from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'
import type { EChartsCoreOption } from 'echarts/core'

echarts.use([ScatterChart, BoxplotChart, LineChart, CustomChart, BarChart, HeatmapChart, VisualMapComponent, GridComponent, TooltipComponent, TitleComponent, BrushComponent, ToolboxComponent, LegendComponent, SVGRenderer])

export interface EChartHandle {
  svg: () => string
  png: (scale?: number) => Promise<string>
  /** SVG at an explicit size (null = as shown), rendered offscreen so the on-screen chart is untouched. */
  svgAt: (width: number | null, height: number | null) => string
  /** Rasterise any SVG string (e.g. one with a footer) at the given scale. */
  pngFromSvg: (svg: string, width: number, height: number, scale: number) => Promise<string>
  setBrush: (on: boolean) => void
}

interface Props {
  option: EChartsCoreOption
  onPointClick?: (data: any) => void
  onBrush?: (dataIndexes: number[]) => void
  ariaLabel: string
  height?: number | string
  minWidth?: number
  /** Keep "select area" mode on across option updates (the chart is rebuilt with notMerge, which resets the brush). */
  brush?: boolean
  /**
   * Identifies what the drawn area refers to (measures, scales, transforms, selection). The area is stored in data
   * units, so when this changes it no longer means anything: it is dropped instead of being re-applied to new axes.
   */
  brushKey?: string
}

/** ECharts with the SVG renderer: crisp, inspectable output and lossless SVG export. */
export const EChart = forwardRef<EChartHandle, Props>(function EChart({ option, onPointClick, onBrush, ariaLabel, height, minWidth, brush, brushKey }, ref) {
  const host = useRef<HTMLDivElement>(null)
  const chart = useRef<echarts.ECharts | null>(null)
  const handlers = useRef({ onPointClick, onBrush })
  handlers.current = { onPointClick, onBrush }
  const latest = useRef(option)
  latest.current = option
  // Brush state survives setOption: whether the mode is on, the last drawn areas, and the last selection reported.
  const brushOn = useRef(false)
  const brushAreas = useRef<unknown[]>([])
  const lastSelected = useRef<string>('')
  const restoring = useRef(false)
  // Reporting a selection redraws the chart, which would cancel a drag in progress: a selection seen while the button is
  // down (ECharts reports one whenever the pointer pauses) waits here until it is released.
  const dragging = useRef(false)
  const waiting = useRef<number[] | null>(null)

  const applyBrush = (on: boolean, restoreAreas: boolean) => {
    const c = chart.current
    if (!c) return
    brushOn.current = on
    if (restoreAreas) restoring.current = true
    c.dispatchAction({ type: 'takeGlobalCursor', key: 'brush', brushOption: on ? { brushType: 'rect', brushMode: 'single' } : { brushType: false } })
    if (!on) {
      brushAreas.current = []
      c.dispatchAction({ type: 'brush', areas: [] })
    } else if (restoreAreas && brushAreas.current.length) {
      c.dispatchAction({ type: 'brush', areas: brushAreas.current })
    }
  }

  useEffect(() => {
    const el = host.current!
    const c = echarts.init(el, undefined, { renderer: 'svg' })
    chart.current = c
    c.on('click', (p: any) => handlers.current.onPointClick?.(p.data))
    c.on('brush', (p: any) => {
      if (brushOn.current && Array.isArray(p.areas)) brushAreas.current = p.areas
      // The area has changed since the selection that is waiting: ECharts reports the new one shortly.
      waiting.current = null
    })
    c.on('brushEnd', (p: any) => {
      // The rectangle as released can be a last movement ahead of the one the points were taken from: use what is drawn.
      if (brushOn.current && Array.isArray(p.areas) && JSON.stringify(p.areas) !== JSON.stringify(brushAreas.current)) c.dispatchAction({ type: 'brush', areas: p.areas })
    })
    c.on('brushSelected', (p: any) => {
      const idx: number[] = p.batch?.[0]?.selected?.flatMap((s: any) => s.dataIndex.map((i: number) => s.seriesIndex * 1e6 + i)) ?? []
      if (dragging.current) waiting.current = idx
      else report(idx)
    })
    const report = (idx: number[]) => {
      // Restoring the brush after an option update re-reports the same selection; skip it so updates cannot loop.
      const key = idx.join(',')
      const skip = restoring.current && key === lastSelected.current
      restoring.current = false
      lastSelected.current = key
      if (skip) return
      handlers.current.onBrush?.(idx)
    }
    const press = () => {
      if (brushOn.current) dragging.current = true
    }
    let release: ReturnType<typeof setTimeout> | undefined
    const up = () => {
      if (!dragging.current) return
      // After ECharts has handled the same release.
      release = setTimeout(() => {
        dragging.current = false
        const idx = waiting.current
        waiting.current = null
        if (idx) report(idx)
      })
    }
    el.addEventListener('pointerdown', press, true)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('pointercancel', up, true)
    const ro = new ResizeObserver(() => c.resize())
    ro.observe(el)
    return () => {
      clearTimeout(release)
      el.removeEventListener('pointerdown', press, true)
      window.removeEventListener('pointerup', up, true)
      window.removeEventListener('pointercancel', up, true)
      ro.disconnect()
      c.dispose()
    }
  }, [])

  // Declared before the option effect so that, when both change together, the old area is gone before restoring.
  const firstKey = useRef(true)
  useEffect(() => {
    if (firstKey.current) {
      firstKey.current = false
      return
    }
    brushAreas.current = []
    lastSelected.current = ''
    restoring.current = false
    if (brushOn.current) chart.current?.dispatchAction({ type: 'brush', areas: [] })
  }, [brushKey])

  useEffect(() => {
    chart.current?.setOption(option, { notMerge: true, lazyUpdate: false })
    // notMerge rebuilds the brush model empty: put the mode and the drawn area back.
    if (brushOn.current) applyBrush(true, true)
  }, [option])

  useEffect(() => {
    if (brush === undefined) return
    if (brush !== brushOn.current) applyBrush(brush, false)
  }, [brush])

  const rasterise = async (svg: string, w: number, h: number, scale: number) => {
    const img = new Image()
    const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
    await new Promise<void>((res, rej) => {
      img.onload = () => res()
      img.onerror = () => rej(new Error('Could not rasterise chart'))
      img.src = url
    })
    const canvas = document.createElement('canvas')
    canvas.width = w * scale
    canvas.height = h * scale
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--paper-solid').trim() || '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/png')
  }

  useImperativeHandle(ref, () => ({
    pngFromSvg: rasterise,
    svgAt: (width, height) => {
      if (width === null || height === null) return (chart.current as any).renderToSVGString() as string
      const el = document.createElement('div')
      const c = echarts.init(el, undefined, { renderer: 'svg', width, height, ssr: false })
      try {
        c.setOption({ ...(latest.current as object), animation: false }, { notMerge: true })
        return (c as any).renderToSVGString() as string
      } finally {
        c.dispose()
      }
    },
    svg: () => (chart.current as any).renderToSVGString() as string,
    png: async (scale = 2) => {
      const svg = (chart.current as any).renderToSVGString() as string
      const w = host.current!.clientWidth
      const h = host.current!.clientHeight
      const img = new Image()
      const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
      await new Promise<void>((res, rej) => {
        img.onload = () => res()
        img.onerror = () => rej(new Error('Could not rasterise chart'))
        img.src = url
      })
      const canvas = document.createElement('canvas')
      canvas.width = w * scale
      canvas.height = h * scale
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--paper-solid').trim() || '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      return canvas.toDataURL('image/png')
    },
    setBrush: (on: boolean) => applyBrush(on, false)
  }))

  return <div ref={host} className="chart-host" role="img" aria-label={ariaLabel} style={{ height: height ?? undefined, minWidth: minWidth || undefined }} />
})

/** Draws an option offscreen at a given size and returns the SVG; nothing on screen changes. */
export function renderOptionSvg(option: EChartsCoreOption, width: number, height: number): string {
  const el = document.createElement('div')
  const c = echarts.init(el, undefined, { renderer: 'svg', width, height, ssr: false })
  try {
    c.setOption({ ...(option as object), animation: false }, { notMerge: true })
    return (c as any).renderToSVGString() as string
  } finally {
    c.dispose()
  }
}

/** Rasterises an SVG to a PNG data URL on a solid background. */
export async function svgToPng(svg: string, width: number, height: number, scale: number, background: string): Promise<string> {
  const img = new Image()
  await new Promise<void>((res, rej) => {
    img.onload = () => res()
    img.onerror = () => rej(new Error('Could not rasterise the chart'))
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
  })
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(width * scale)
  canvas.height = Math.round(height * scale)
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = background
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/png')
}

export function cssVar(name: string, fallback = '#000') {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
}

/** Deterministic jitter in [-1, 1] so point positions are stable between renders and exports. */
export function jitter(seed: number) {
  let x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453
  x = x - Math.floor(x)
  return x * 2 - 1
}
