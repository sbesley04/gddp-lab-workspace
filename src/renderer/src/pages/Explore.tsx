import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Grid3x3, Rows3, Orbit, Palette, BarChart3, BookmarkPlus, Download, ScrollText, Copy, FlaskConical, GitCompareArrows, Layers, ScatterChart as ScatterIcon, Table2, Upload, FilePlus2, MousePointerSquareDashed, AlertTriangle, Info, X, Columns3, Calculator, Sparkles, ChevronDown, Loader2 } from 'lucide-react'
import type { VariableInfo } from '@core/types'
import { normalizeChart } from '@core/chartStyle'
import { SIZE_PRESETS, stampSvg, type SizePresetId } from '@core/chartStamp'
import { suggestViewName } from '@core/naming'
import { distributionData, scatterData } from '@core/chartData'
import { transformedVariable } from '@core/transforms'
import { QUARTILE_CONVENTION, type Summary } from '@core/stats'
import { describeFilter, countsFor, observationsFor } from '@core/selection'
import { formatNumber } from '@core/values'
import { decimalsFor, num } from '@core/reportFormat'
import { call } from '../api'
import { useStore, errorText, navigate } from '../store'
import { useSelection, useVar, useSpec } from '../lib/selection'
import { useProvenance } from '../lib/provenance'
import { addToPaper, viewSpec } from '../lib/paperActions'
import { shortFingerprint } from '@core/provenance'
import { APP_VERSION } from '../lib/version'
import { label, plural, qcPolicyText, rowsText, participantsIn, STATUS_TEXT, INTERP_TEXT } from '../lib/format'
import { useSubmit } from '../lib/useSubmit'
import { EChart, type EChartHandle } from '../components/EChart'
import { correlationOption, distributionOption, heatmapOption, histogramOption, pcaOption, scatterOption, screeOption, type FullChart } from '../components/chartOptions'
import { correlationFromSelection, heatmapData } from '@core/matrix'
import { gapSuggestion, pcaPlot } from '@core/pca'
import type { SelectionResult } from '@core/selection'
import { AxisBoundsEditor, StyleEditor } from '../components/ChartControls'
import { DistributionStats, PooledVisitsNotice, ScatterStats } from '../components/StatsPanel'
import { FilterBar, MeasurePicker, QcPolicyPicker, TransformSelect, VisitPicker, VariableList } from '../components/Pickers'
import { DataTable } from '../components/DataTable'
import * as Popover from '@radix-ui/react-popover'

export function useScheme() {
  const [dark, setDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches)
  useEffect(() => {
    const m = matchMedia('(prefers-color-scheme: dark)')
    const on = () => setDark(m.matches)
    m.addEventListener('change', on)
    return () => m.removeEventListener('change', on)
  }, [])
  return dark
}

export function Explore() {
  const snapshot = useStore((s) => s.snapshot)!
  const chart = useStore((s) => s.chart)
  const setChart = useStore((s) => s.setChart)
  const sel = useSelection()!
  const measures = useMemo(() => snapshot.variables.filter((v) => v.role === 'measure'), [snapshot])
  const numeric = useMemo(() => measures.filter((v) => v.kind === 'numeric' || v.kind === 'mixed'), [measures])
  const categorical = useMemo(() => measures.filter((v) => v.kind === 'categorical' || (v.categories.length > 0 && v.categories.length <= 12 && v.counts.number === 0)), [measures])
  const measure = useVar(chart.measureKey)
  const compare = useVar(chart.compareKey)
  const group = useVar(chart.groupKey)
  const multi = chart.type === 'pca' || chart.type === 'correlation' || chart.type === 'heatmap'
  const colorable = useMemo(() => [...categorical].sort((a, b) => Number(b.covariate) - Number(a.covariate)), [categorical])
  const [saveOpen, setSaveOpen] = useState(false)
  const baselineOnly = snapshot.visits.length === 1 && /baseline/i.test(snapshot.visits[0].name)

  return (
    <>
      <header className="topbar drag">
        <div>
          <h2>Explore data</h2>
          <div className="subtitle">
            {sel.rows.length === sel.participantIds.length ? plural(sel.participantIds.length, 'participant') : rowsText(sel.rows.length, sel.participantIds.length)} selected · {baselineOnly ? 'Baseline only' : `${snapshot.visits.length} visits`}
          </div>
        </div>
        <span className="spacer" />
        <div className="row no-drag">
          <div className="seg" role="group" aria-label="View">
            <button aria-pressed={chart.type === 'distribution'} onClick={() => setChart({ type: 'distribution' })}><BarChart3 size={14} /> Distribution</button>
            <button aria-pressed={chart.type === 'scatter'} onClick={() => setChart({ type: 'scatter' })}><ScatterIcon size={14} /> Two measures</button>
            <button aria-pressed={multi} onClick={() => !multi && setChart({ type: 'correlation' })} data-testid="type-many" title="PCA, correlation matrix and heatmap over a set of measures"><Grid3x3 size={14} /> Many measures</button>
            <button aria-pressed={chart.type === 'table'} onClick={() => setChart({ type: 'table' })}><Table2 size={14} /> Table</button>
          </div>
          <div className="row" data-tour="save">
            <button className="btn" onClick={() => setSaveOpen(true)} data-testid="save-view">
              <BookmarkPlus size={15} /> Save view
            </button>
            {chart.type === 'table'
              ? <button className="btn primary" onClick={() => useStore.getState().setPage('export')}><Upload size={15} /> Export selection</button>
              : <AddToPaper />}
          </div>
        </div>
      </header>
      <div className="content page-fade">
        <PaperEditNotice />
        <div className="picker-row" data-tour="pickers">
          <VisitPicker />
          {!multi && <MeasurePicker icon={<FlaskConical size={16} />} k="Measure" value={chart.measureKey} vars={numeric} onChange={(k) => setChart({ measureKey: k })} testId="measure-picker" />}
          {chart.type !== 'table' && !multi && <TransformSelect value={chart.transformMeasure ?? 'none'} onChange={(t) => setChart({ transformMeasure: t })} label="Measure transform" testId="transform-measure" />}
          {chart.type === 'scatter' && (
            <MeasurePicker icon={<GitCompareArrows size={16} />} k="Compare with" value={chart.compareKey} vars={numeric} onChange={(k) => setChart({ compareKey: k })} testId="compare-picker" />
          )}
          {chart.type === 'scatter' && <TransformSelect value={chart.transformCompare ?? 'none'} onChange={(t) => setChart({ transformCompare: t })} label="Compare transform" testId="transform-compare" />}
          {chart.type === 'distribution' && (
            <MeasurePicker icon={<Layers size={16} />} k="Group by" value={chart.groupKey} vars={categorical} onChange={(k) => setChart({ groupKey: k })} none="No grouping" testId="group-picker" />
          )}
          {chart.type !== 'table' && chart.type !== 'correlation' && !(chart.type === 'distribution' && chart.distStyle === 'histogram') && (
            <MeasurePicker icon={<Palette size={16} />} k="Colour by" value={chart.colorKey ?? null} vars={colorable} onChange={(k) => setChart({ colorKey: k })} none="No colouring" testId="color-picker" />
          )}
          <QcPolicyPicker />
        </div>
        <FilterBar />
        {chart.type === 'distribution' && (measure ? <DistributionView measure={measure} group={group} /> : <NoMeasure />)}
        {chart.type === 'scatter' && (measure && compare ? <ScatterView x={compare} y={measure} /> : <NoMeasure two />)}
        {multi && (
          <div className="seg" role="group" aria-label="Many-measure view" style={{ alignSelf: 'flex-start' }}>
            <button aria-pressed={chart.type === 'correlation'} onClick={() => setChart({ type: 'correlation' })} data-testid="type-correlation"><Grid3x3 size={14} /> Correlations</button>
            <button aria-pressed={chart.type === 'heatmap'} onClick={() => setChart({ type: 'heatmap' })} data-testid="type-heatmap"><Rows3 size={14} /> Heatmap</button>
            <button aria-pressed={chart.type === 'pca'} onClick={() => setChart({ type: 'pca' })} data-testid="type-pca"><Orbit size={14} /> PCA</button>
          </div>
        )}
        {multi && <PooledVisitsNotice snapshot={snapshot} rows={sel.rows} />}
        {chart.type === 'pca' && <PcaView />}
        {chart.type === 'correlation' && <CorrelationView />}
        {chart.type === 'heatmap' && <HeatmapView />}
        {chart.type === 'table' && <TableView />}
      </div>
      <SaveViewDialog open={saveOpen} onOpenChange={setSaveOpen} />
    </>
  )
}

/** The way from a chart to a paper: saves the view and adds it as a figure, or puts it in place of the one being edited. */
function AddToPaper() {
  const toast = useStore((s) => s.toast)
  const chart = useStore((s) => s.chart)
  const edit = useStore((s) => s.paperEdit)
  const spec = useSpec()
  const [busy, run] = useSubmit()
  const many = chart.type === 'pca' || chart.type === 'correlation' || chart.type === 'heatmap'
  const ready = !!spec && (many ? (chart.variableSet ?? []).length > 1 : !!chart.measureKey && (chart.type !== 'scatter' || !!chart.compareKey))
  const add = () =>
    run(async () => {
      try {
        toast('success', await addToPaper(spec!, edit?.viewId ?? null))
        if (!edit) return
        await useStore.getState().useCurrentMetadata() // leave the pinned state the figure was opened in
        useStore.setState({ paperEdit: null })
        useStore.getState().setPage('paper')
      } catch (e) {
        toast('error', errorText(e))
      }
    })
  return (
    <button className="btn primary" onClick={add} disabled={!ready || busy} data-testid="add-to-paper" title="Saves this view and adds it to your paper as a figure, with its legend, methods and results">
      <FilePlus2 size={15} /> {edit ? `Update ${edit.label}` : 'Add to paper'}
    </button>
  )
}

function PaperEditNotice() {
  const edit = useStore((s) => s.paperEdit)
  if (!edit) return null
  return (
    <div className="callout info" style={{ marginBottom: 12 }}>
      <Info size={16} />
      <p className="small" style={{ flex: 1 }}>You are editing <strong>{edit.label}</strong> of your paper. Change the chart, then press Update {edit.label}. The earlier version stays in Saved views.</p>
      <button className="btn sm" onClick={() => useStore.setState({ paperEdit: null })}>Stop editing</button>
    </div>
  )
}

/** "N highlighted · Clear" beside a chart whenever points are highlighted (area selection, influential points). */
function HighlightChip() {
  const n = useStore((s) => s.highlight.length)
  const setHighlight = useStore((s) => s.setHighlight)
  if (n === 0) return null
  return (
    <div className="row" style={{ marginTop: 6 }}>
      <span className="badge accent" data-testid="highlight-chip" style={{ padding: '2px 4px 2px 10px', fontSize: 12.5 }}>
        <span role="status">{plural(n, 'point')} highlighted</span>
        <button className="btn ghost sm" style={{ height: 22, padding: '0 6px', color: 'inherit' }} onClick={() => setHighlight([])} aria-label="Clear highlighted points" data-testid="highlight-clear">
          <X size={12} /> Clear
        </button>
      </span>
    </div>
  )
}

function NoMeasure({ two }: { two?: boolean }) {
  return (
    <div className="paper empty">
      <div className="ic"><FlaskConical /></div>
      <h3>Choose {two ? 'two measures' : 'a measure'}</h3>
      <p>Use the pickers above, or press <span className="kbd">⌘K</span> / <span className="kbd">Ctrl K</span> to search all measurements.</p>
    </div>
  )
}

function contextLine(sel: ReturnType<typeof useSelection>, qc: string[]) {
  const s = sel!
  const f = describeFilter(s.ctx, (useStore.getState().filter))
  // Rows and participants differ as soon as a participant has more than one visit in the selection: say both.
  const n = s.rows.length === s.participantIds.length ? `n = ${plural(s.participantIds.length, 'participant')}` : `n = ${rowsText(s.rows.length, s.participantIds.length)}`
  return `${n} · ${f === 'All rows' ? 'no cohort filter' : f} · QC: ${qcPolicyText(qc as any)}`
}

export function useFullChart(): FullChart {
  const chart = useStore((s) => s.chart)
  return useMemo(() => normalizeChart(chart), [chart])
}

interface RegisterList {
  totals: { analyses: number; tests: number }
  entries: { id: number; fingerprint: string; kind: string; title: string; rows: number; tests: number; metadataVersion: number; author: string | null; at: string }[]
}

interface ScaleState {
  value: 'linear' | 'log'
  disabled: string | null
}

function ChartToolbar({ chartRef, name, brush, setBrush, showX, scales, minimal }: { chartRef: React.RefObject<EChartHandle | null>; name: string; brush?: boolean; setBrush?: (b: boolean) => void; showX: boolean; scales: { x?: ScaleState; y: ScaleState }; minimal?: boolean }) {
  const toast = useStore((s) => s.toast)
  const chart = useFullChart()
  const setChart = useStore((s) => s.setChart)
  const statsOpen = useStore((s) => s.statsOpen)
  const setStatsOpen = useStore((s) => s.setStatsOpen)
  const snapshot = useStore((s) => s.snapshot)!
  const spec = useSpec()
  const prov = useProvenance()
  const [size, setSize] = useState<SizePresetId>('shown')
  const [pxScale, setPxScale] = useState(2)
  const [stamp, setStamp] = useState(true)
  const [sidecars, setSidecars] = useState(true)
  const short = prov ? shortFingerprint(prov.fingerprint) : ''
  const stampText = prov ? `analysis ${short} · dataset v${snapshot.versionNumber} rev ${snapshot.metadataVersion} · app ${APP_VERSION}` : ''
  // The main process rebuilds the analysis log, the settings file and the fingerprint from this; only the image is sent.
  const context = () => ({ spec: spec!, chart: useStore.getState().chart, metadataVersion: snapshot.metadataVersion })
  // One file write at a time: a second click while the save dialog or the write is pending is ignored.
  const [saving, runSave] = useSubmit()
  const save = (format: 'svg' | 'png') => runSave(async () => {
    if (!prov || !spec) return
    try {
      const preset = SIZE_PRESETS.find((p) => p.id === size)!
      let svg = chartRef.current!.svgAt(preset.width, preset.height)
      let w = parseFloat(/\swidth="([\d.]+)"/.exec(svg)?.[1] ?? '0')
      let h = parseFloat(/\sheight="([\d.]+)"/.exec(svg)?.[1] ?? '0')
      if (stamp) {
        const bg = chart.style.background
        const r = stampSvg(svg, stampText, { background: bg === 'black' ? '#000000' : bg === 'white' ? '#ffffff' : null, color: bg === 'black' ? '#9ca3af' : chart.style.textColor ?? undefined })
        svg = r.svg
        w = r.width
        h = r.height
      }
      const data = format === 'svg' ? svg : await chartRef.current!.pngFromSvg(svg, w, h, pxScale)
      const r = await call<{ fileName: string; files: string[] } | null>('export:chart', { format, data, suggestedName: name, sidecars, stamped: stamp ? short : null, context: context() })
      if (r) toast('success', r.files.length > 1 ? `Saved ${r.files.join(', ')}` : `Chart saved as ${r.fileName}`)
    } catch (e) {
      toast('error', errorText(e))
    }
  })
  const saveLog = () => runSave(async () => {
    if (!prov || !spec) return
    try {
      const r = await call<{ fileName: string } | null>('export:chart', { format: 'r', data: '', suggestedName: `${name} analysis log`, context: context() })
      if (r) toast('success', `Analysis log saved as ${r.fileName}`)
    } catch (e) {
      toast('error', errorText(e))
    }
  })
  const [register, setRegister] = useState<RegisterList | null>(null)
  const loadRegister = () => {
    call<RegisterList>('analysis:list', { datasetVersionId: null, limit: 50 }).then(setRegister).catch(() => setRegister(null))
  }
  const copyLog = async () => {
    if (!prov) return
    try {
      await navigator.clipboard.writeText(prov.text)
      toast('success', 'Analysis log copied.')
    } catch (e) {
      toast('error', errorText(e))
    }
  }
  return (
    <div className="row wrap chart-toolbar" data-tour="toolbar">
      {setBrush && (
        <button className="btn sm" aria-pressed={brush} onClick={() => setBrush(!brush)} title="Drag a rectangle to highlight participants in the table" style={brush ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}>
          <MousePointerSquareDashed size={14} /> Select area
        </button>
      )}
      {!minimal && <AxisBoundsEditor
        showX={showX}
        value={{ xMin: chart.xMin, xMax: chart.xMax, yMin: chart.yMin, yMax: chart.yMax }}
        onChange={(b) => setChart(b)}
        scales={scales}
        onScale={(axis, v) => setChart(axis === 'x' ? { xScale: v } : { yScale: v })}
      />}
      <StyleEditor value={chart.style} onChange={(style) => setChart({ style })} />
      {!minimal && <button
        className="btn sm"
        onClick={() => setStatsOpen(!statsOpen)}
        aria-pressed={statsOpen}
        style={statsOpen ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
        data-testid="analyze"
        title="Best-fit lines, confidence intervals and tests — computed only when you ask"
      >
        <Calculator size={14} /> Analyse
      </button>}
      <Popover.Root onOpenChange={(open) => { if (open) loadRegister() }}>
        <Popover.Trigger asChild>
          <button className="btn sm" aria-label="Analysis history" data-testid="history" title="Every step behind this chart, in R syntax, with fingerprints"><ScrollText size={14} /> History</button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content className="popover" align="end" sideOffset={8} style={{ width: 460, maxHeight: 520, overflow: 'auto' }}>
            {prov && (
              <div className="stack" style={{ gap: 10 }}>
                <div className="row">
                  <strong style={{ flex: 1 }}>Analysis log</strong>
                  <span className="kbd" title={`Fingerprint ${prov.fingerprint}. It changes whenever any step, the data version, metadata or app version changes. It identifies the inputs; it is not a signature.`} data-testid="chain-fingerprint">{short}</span>
                </div>
                <div className="muted" style={{ fontSize: 12 }}>A readable record of what the app did, in R syntax. It is not guaranteed to run as a script. Participant identifiers are never written.</div>
                <ol style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 8 }}>
                  {prov.steps.map((st) => (
                    <li key={st.n}>
                      <div className="row"><span style={{ flex: 1 }}>{st.title}</span><span className="kbd" title={st.fingerprint}>{shortFingerprint(st.fingerprint)}</span></div>
                      <pre style={{ margin: '4px 0 0', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{st.code.join('\n')}</pre>
                    </li>
                  ))}
                </ol>
                <div className="row">
                  <button className="btn sm" onClick={copyLog}><Copy size={13} /> Copy</button>
                  <button className="btn sm" onClick={saveLog} disabled={saving}><Download size={13} /> Save as .R</button>
                </div>
              </div>
            )}
            <div className="stack" style={{ gap: 8, marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--hairline-strong)" }} data-testid="analysis-register">
              <div className="row">
                <strong style={{ flex: 1 }}>Analysis register</strong>
                {register && <span className="badge outline" data-testid="register-totals">{register.totals.analyses} analys{register.totals.analyses === 1 ? 'is' : 'es'} · {register.totals.tests} p-value{register.totals.tests === 1 ? '' : 's'}</span>}
              </div>
              <div className="muted" style={{ fontSize: 12 }}>Every distinct analysis computed in the statistics panel of this project, recorded by the app and never edited. p-values are not adjusted for this count. Analyses blocked by the independence guard are not recorded.</div>
              {register && register.entries.length === 0 && <div className="muted small">No analysis has been computed yet.</div>}
              {register && register.entries.length > 0 && (
                <ol style={{ margin: 0, paddingLeft: 0, listStyle: 'none', display: 'grid', gap: 6 }}>
                  {register.entries.map((e) => (
                    <li key={e.id} className="small">
                      <div className="row"><span style={{ flex: 1 }}>{e.title}</span><span className="kbd" title={`Fingerprint ${e.fingerprint}`}>{e.fingerprint.slice(0, 12)}</span></div>
                      <div className="muted" style={{ fontSize: 11 }}>{e.at.slice(0, 16).replace('T', ' ')} · {e.kind === 'scatter' ? 'two measures' : 'distribution'} · {e.rows} observation{e.rows === 1 ? '' : 's'} · {e.tests} p-value{e.tests === 1 ? '' : 's'} · metadata rev {e.metadataVersion}{e.author ? ` · ${e.author}` : ''}</div>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      <Popover.Root>
        <Popover.Trigger asChild>
          <button className="btn sm" aria-label="Download chart" disabled={saving}>{saving ? <Loader2 size={14} className="spin" /> : <Download size={14} />} Download</button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content className="popover" align="end" sideOffset={8} style={{ width: 300 }}>
            <div className="stack" style={{ gap: 10 }}>
              <label className="field">
                <span>Size</span>
                <select value={size} onChange={(e) => setSize(e.target.value as SizePresetId)} aria-label="Export size">
                  {SIZE_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                </select>
              </label>
              <label className="field">
                <span>PNG resolution</span>
                <select value={pxScale} onChange={(e) => setPxScale(Number(e.target.value))} aria-label="PNG resolution">
                  <option value={1}>1×</option><option value={2}>2×</option><option value={4}>4×</option>
                </select>
              </label>
              <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={stamp} onChange={(e) => setStamp(e.target.checked)} /> Add analysis fingerprint footer</label>
              <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={sidecars} onChange={(e) => setSidecars(e.target.checked)} /> Also save settings (.chart.json) and log (.analysis-log.R)</label>
              <p className="small muted" style={{ margin: 0 }}>For a journal, use <strong>Add to paper</strong>: it sets the printed width, the text size and 600 dpi.</p>
              <div className="list">
                <Popover.Close asChild>
                  <button className="list-item" onClick={() => save('svg')} data-testid="download-svg">
                    <div><div className="t">SVG (vector)</div><div className="s">For slides, or to edit in Illustrator or Inkscape</div></div>
                  </button>
                </Popover.Close>
                <Popover.Close asChild>
                  <button className="list-item" onClick={() => save('png')} data-testid="download-png">
                    <div><div className="t">PNG ({pxScale}× resolution)</div><div className="s">For documents, email and posters</div></div>
                  </button>
                </Popover.Close>
              </div>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  )
}

function ScaleToggle({ value, onChange, axis, disabled }: { value: 'linear' | 'log'; onChange: (v: 'linear' | 'log') => void; axis: string; disabled?: string | null }) {
  return (
    <div className="seg" role="group" aria-label={`${axis} axis scale`} title={disabled ?? undefined}>
      <button aria-pressed={value === 'linear'} onClick={() => onChange('linear')}>{axis} linear</button>
      <button aria-pressed={value === 'log'} onClick={() => !disabled && onChange('log')} disabled={!!disabled}>log</button>
    </div>
  )
}

const CHART_HEIGHT = 460

function DistributionView({ measure, group }: { measure: VariableInfo; group: VariableInfo | null }) {
  const sel = useSelection()!
  const snapshot = useStore((s) => s.snapshot)!
  const chart = useFullChart()
  const setChart = useStore((s) => s.setChart)
  const highlight = useStore((s) => s.highlight)
  const hover = useStore((s) => s.hover)
  const qc = useStore((s) => s.qcExclude)
  const inspect = useStore((s) => s.inspect)
  const statsOpen = useStore((s) => s.statsOpen)
  const dark = useScheme()
  const ref = useRef<EChartHandle>(null)
  const hist = chart.distStyle === 'histogram'
  // A histogram has no log axis; it bins the (optionally transformed) values directly.
  const scale = hist ? 'linear' : chart.yScale
  const colorVar = useVar(chart.colorKey)
  const tf = chart.transformMeasure
  const shown = useMemo(() => transformedVariable(measure, tf), [measure, tf])
  const data = useMemo(() => distributionData(sel, measure.index, group?.index ?? null, scale, { transform: tf, colorVar: hist ? null : colorVar?.index ?? null }), [sel, measure, group, scale, tf, colorVar, hist])
  const hl = useMemo(() => new Set(highlight), [highlight])
  const built = useMemo(() => (hist ? histogramOption : distributionOption)(data, shown, group, chart, { dark, highlight: hl, hover, subtitle: contextLine(sel, qc), colorTitle: colorVar ? label(colorVar) : null }), [data, shown, group, chart, dark, hl, hover, sel, qc, colorVar, hist])

  return (
    <div className="stack">
      <div className="explore-grid">
        <div className="paper chart-card">
          <div className="row" style={{ gap: 8, justifyContent: 'space-between' }}>
            <div className="seg" role="group" aria-label="Distribution style">
              <button aria-pressed={!hist} onClick={() => setChart({ distStyle: 'box' })} data-testid="dist-box">Box and points</button>
              <button aria-pressed={hist} onClick={() => setChart({ distStyle: 'histogram' })} data-testid="dist-histogram">Histogram</button>
            </div>
            <ChartToolbar chartRef={ref} name={`${label(shown)} ${hist ? 'histogram' : 'distribution'}`} showX={false} scales={{ y: { value: scale, disabled: data.logValid ? null : data.logReason } }} minimal={hist} />
          </div>
          <HighlightChip />
          {data.groups.length === 0 ? (
            <div className="empty" style={{ height: CHART_HEIGHT }}><h3>No matching data</h3><p>No rows match the current cohort filters.</p></div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <EChart ref={ref} option={built.option} height={CHART_HEIGHT} minWidth={hist ? 0 : built.minWidth} ariaLabel={`${hist ? 'Histogram' : 'Distribution'} of ${label(measure)}`} onPointClick={(d) => d?.row !== undefined && inspect({ row: d.row, variable: measure.index })} />
            </div>
          )}
          <ChartNotices
            items={[
              data.totals.missing ? `${data.totals.missing} row(s) have no value (missing — not zero).` : null,
              data.totals.censored ? `${data.totals.censored} censored value(s) (e.g. “<x”) are not plotted and not substituted.` : null,
              data.totals.nonNumeric ? `${data.totals.nonNumeric} non-numeric entr${data.totals.nonNumeric === 1 ? 'y is' : 'ies are'} not plotted.` : null,
              data.totals.qcExcluded ? `${data.totals.qcExcluded} observation(s) excluded by the QC policy.` : null,
              ...data.groups.filter((g) => g.nonPositiveHidden.length).map((g) => `Log axis: ${g.nonPositiveHidden.length} non-positive value(s) in “${g.label}” hidden from the plot (${g.nonPositiveHidden.map((p) => `${p.participantId}=${formatNumber(p.value)}`).join(', ')}); its box is hidden but its summary uses all values.`),
              ...built.notices
            ]}
          />
          {!hist && <Legend />}
        </div>
        <SidePanel
          id="distribution"
          tabs={[
            { id: 'summary', label: 'Summary', content: <SummaryCard bare groups={data.groups.map((g) => ({ label: g.label, s: g.summary }))} /> },
            { id: 'measure', label: 'Measure', content: <MeasureContext bare v={measure} /> }
          ]}
        />
      </div>
      {statsOpen && (
        <DistributionStats data={data} measure={shown} group={group} chart={chart} snapshot={snapshot} onChange={(a) => { setChart({ analysis: { ...chart.analysis, ...a } }); if (a.requested === false) useStore.getState().setStatsOpen(false) }} />
      )}
      <Collapsible id="observations" title="Selected observations" meta={`${rowsText(sel.rows.length, sel.participantIds.length)} · same rows as the chart and summary`}>
        <DataTable sel={sel} columns={[measure, ...(group ? [group] : [])]} testId="observations-table" />
      </Collapsible>
    </div>
  )
}

function ScatterView({ x, y }: { x: VariableInfo; y: VariableInfo }) {
  const sel = useSelection()!
  const snapshot = useStore((s) => s.snapshot)!
  const chart = useFullChart()
  const setChart = useStore((s) => s.setChart)
  const highlight = useStore((s) => s.highlight)
  const hover = useStore((s) => s.hover)
  const setHighlight = useStore((s) => s.setHighlight)
  const qc = useStore((s) => s.qcExclude)
  const inspect = useStore((s) => s.inspect)
  const statsOpen = useStore((s) => s.statsOpen)
  const dark = useScheme()
  const ref = useRef<EChartHandle>(null)
  const [brush, setBrushState] = useState(false)
  const colorVar = useVar(chart.colorKey)
  const tx = chart.transformCompare
  const ty = chart.transformMeasure
  const xs = useMemo(() => transformedVariable(x, tx), [x, tx])
  const ys = useMemo(() => transformedVariable(y, ty), [y, ty])
  const data = useMemo(() => scatterData(sel, x.index, y.index, chart.xScale, chart.yScale, { transformX: tx, transformY: ty, colorVar: colorVar?.index ?? null }), [sel, x, y, chart.xScale, chart.yScale, tx, ty, colorVar])
  const hl = useMemo(() => new Set(highlight), [highlight])
  const built = useMemo(() => scatterOption(data, xs, ys, chart, { dark, highlight: hl, hover, subtitle: contextLine(sel, qc), colorTitle: colorVar ? label(colorVar) : null }), [data, xs, ys, chart, dark, hl, hover, sel, qc, colorVar])
  const drawn = useMemo(() => (built.option as any).series[0].data as { row: number }[], [built])

  const pairedRows = data.points.map((p) => p.row)
  const pairParticipants = participantsIn(snapshot, pairedRows)
  // What a drawn area (in data units) refers to. When any of it changes, the old area and its highlight are dropped,
  // so the paired table never narrows to rows picked on different axes or from a different selection.
  const filter = useStore((s) => s.filter)
  const visitIds = useStore((s) => s.visitIds)
  // A highlight cleared from outside the chart (the chip's Clear, a filter) also removes the drawn area, so the chart
  // never shows a rectangle with nothing highlighted.
  const [clearSeq, setClearSeq] = useState(0)
  const hadHighlight = useRef(highlight.length > 0)
  useEffect(() => {
    if (hadHighlight.current && highlight.length === 0) setClearSeq((n) => n + 1)
    hadHighlight.current = highlight.length > 0
  }, [highlight.length])
  const brushKey = JSON.stringify([x.key, y.key, chart.xScale, chart.yScale, tx ?? 'none', ty ?? 'none', filter, visitIds, qc, snapshot.datasetVersionId, clearSeq])
  const firstBrushKey = useRef(brushKey)
  useEffect(() => {
    if (firstBrushKey.current === brushKey) return
    firstBrushKey.current = brushKey
    setHighlight([])
  }, [brushKey, setHighlight])
  return (
    <div className="stack">
      <div className="explore-grid">
        <div className="paper chart-card">
          <ChartToolbar
            chartRef={ref}
            showX
            name={`${label(ys)} vs ${label(xs)}`}
            brush={brush}
            setBrush={(b) => { setBrushState(b); if (!b) setHighlight([]) }}
            scales={{ x: { value: chart.xScale, disabled: data.logValidX ? null : 'No positive values' }, y: { value: chart.yScale, disabled: data.logValidY ? null : 'No positive values' } }}
          />
          <HighlightChip />
          {data.points.length === 0 && data.hidden.length === 0 ? (
            <div className="empty" style={{ height: CHART_HEIGHT }}><h3>No complete pairs</h3><p>No selected row has numeric values for both measures.</p></div>
          ) : (
            <EChart
              ref={ref}
              option={built.option}
              brush={brush}
              brushKey={brushKey}
              height={CHART_HEIGHT}
              ariaLabel={`Scatterplot of ${label(y)} against ${label(x)}`}
              onPointClick={(d) => d?.row !== undefined && inspect({ row: d.row, variable: y.index })}
              onBrush={(idx) => setHighlight(idx.map((i) => drawn[i % 1e6]?.row).filter((r) => r !== undefined))}
            />
          )}
          <ChartNotices
            items={[
              data.missingX + data.missingY + data.missingBoth ? `${data.missingX + data.missingY + data.missingBoth} participant row(s) lack a value for one or both measures (x only: ${data.missingX}, y only: ${data.missingY}, both: ${data.missingBoth}).` : null,
              data.unevaluable ? `${data.unevaluable} pair(s) include a censored or non-numeric value and are not plotted.` : null,
              data.qcExcluded ? `${data.qcExcluded} pair(s) include an observation excluded by the QC policy.` : null,
              data.hidden.length ? `Log axis: ${data.hidden.length} pair(s) with non-positive values hidden (${data.hidden.map((h) => h.participantId).join(', ')}).` : null,
              ...built.notices
            ]}
          />
          <Legend />
        </div>
        <SidePanel
          id="scatter"
          tabs={[
            { id: 'pairs', label: 'Pairs', content: <PairsSummary data={data} /> },
            { id: 'y', label: 'Y measure', content: <MeasureContext bare v={y} /> },
            { id: 'x', label: 'X measure', content: <MeasureContext bare v={x} /> }
          ]}
        />
      </div>
      {statsOpen && (
        <ScatterStats data={data} x={xs} y={ys} chart={chart} snapshot={snapshot} onChange={(a) => { setChart({ analysis: { ...chart.analysis, ...a } }); if (a.requested === false) useStore.getState().setStatsOpen(false) }} onHighlight={setHighlight} />
      )}
      <Collapsible
        id="observations"
        title="Paired observations"
        meta={`${rowsText(data.points.length, pairParticipants, ['complete pair', 'complete pairs'])}${highlight.length > 0 ? ` · ${highlight.length} highlighted` : ''}`}
        actions={highlight.length > 0 ? <button className="btn sm" onClick={() => setHighlight([])}>Clear highlight</button> : null}
      >
        <DataTable sel={sel} columns={[x, y]} rows={highlight.length > 0 ? pairedRows.filter((r) => hl.has(r)) : sel.rows} testId="paired-table" />
      </Collapsible>
    </div>
  )
}

/** The variable set shared by PCA, the correlation matrix and the heatmap (numeric measures only). */
function useVariableSet() {
  const snapshot = useStore((s) => s.snapshot)!
  const chart = useFullChart()
  const keys = chart.variableSet
  const eligible = useMemo(() => snapshot.variables.filter((v) => v.role === 'measure' && (v.kind === 'numeric' || v.kind === 'mixed')), [snapshot])
  const vars = useMemo(() => keys.map((k) => eligible.find((v) => v.key === k)).filter((v): v is VariableInfo => !!v), [keys, eligible])
  return { keys, vars, eligible }
}

function VariableSetCard({ icon, title, prefix, description, actions, children }: { icon: React.ReactNode; title: string; prefix: string; description: string; actions?: React.ReactNode; children?: React.ReactNode }) {
  const setChart = useStore((s) => s.setChart)
  const { keys, vars, eligible } = useVariableSet()
  const [open, setOpen] = useState(false)
  const areas = useMemo(() => {
    const m = new Map<string, VariableInfo[]>()
    for (const v of eligible) m.set(v.meta.area.value ?? 'Unassigned', [...(m.get(v.meta.area.value ?? 'Unassigned') ?? []), v])
    return [...m.entries()]
  }, [eligible])
  const addKeys = (add: string[]) => setChart({ variableSet: [...keys, ...add.filter((k) => !keys.includes(k))] })
  return (
    <div className="paper card" data-testid={`${prefix}-setup`}>
      <div className="card-head">
        <h3>{icon} {title}</h3>
        <span className="badge outline">Exploratory</span>
        <span className="spacer" />
        <Popover.Root open={open} onOpenChange={setOpen}>
          <Popover.Trigger asChild><button className="btn sm" data-testid={`${prefix}-add`}><Columns3 size={14} /> Add variable</button></Popover.Trigger>
          <Popover.Portal>
            <Popover.Content className="popover" align="end" sideOffset={8}>
              <div className="group-label" style={{ paddingTop: 2 }}>Add a whole area</div>
              <div className="row wrap" style={{ padding: '0 8px 8px', gap: 6 }}>
                {areas.map(([area, vs]) => {
                  const missing = vs.filter((v) => !keys.includes(v.key))
                  return (
                    <button key={area} className="btn sm" disabled={missing.length === 0} onClick={() => { addKeys(missing.map((v) => v.key)); setOpen(false) }} data-testid={`${prefix}-add-area-${area}`}>
                      {area} <span className="muted">+{missing.length}</span>
                    </button>
                  )
                })}
              </div>
              <VariableList vars={eligible.filter((m) => !keys.includes(m.key))} value={null} onPick={(v) => { if (v) addKeys([v.key]); setOpen(false) }} />
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
        {keys.length > 0 && <button className="btn ghost sm" onClick={() => setChart({ variableSet: [] })}>Reset</button>}
        {actions}
      </div>
      <p className="small muted" style={{ margin: '0 0 8px' }}>{description} The variable set is shared by PCA, Correlations and Heatmap.</p>
      <div className="row wrap" style={{ maxHeight: 96, overflow: 'auto' }}>
        {vars.length === 0 && <span className="muted small">Choose two or more numeric variables, or add a whole area.</span>}
        {vars.map((c) => (
          <span key={c.key} className="badge outline">
            {label(c)}
            <button className="btn ghost sm icon" style={{ height: 18, width: 18 }} aria-label={`Remove ${label(c)}`} onClick={() => setChart({ variableSet: keys.filter((k) => k !== c.key) })}><X size={11} /></button>
          </span>
        ))}
      </div>
      {children}
    </div>
  )
}

function MatrixChartCard({ name, built, aria, onCell }: { name: string; built: ReturnType<typeof correlationOption>; aria: string; onCell?: (d: any) => void }) {
  const ref = useRef<EChartHandle>(null)
  return (
    <div className="paper chart-card">
      <ChartToolbar chartRef={ref} name={name} showX scales={{ y: { value: 'linear', disabled: null } }} minimal />
      <div style={{ overflow: 'auto', maxHeight: 900 }}>
        <EChart ref={ref} option={built.option} height={built.height ?? CHART_HEIGHT} minWidth={built.minWidth} ariaLabel={aria} onPointClick={onCell} />
      </div>
      <ChartNotices items={built.notices} />
    </div>
  )
}

function CorrelationView() {
  const chart = useFullChart()
  const setChart = useStore((s) => s.setChart)
  const qc = useStore((s) => s.qcExclude)
  const sel = useSelection()!
  const dark = useScheme()
  const { vars } = useVariableSet()
  const m = useMemo(() => (vars.length >= 2 ? correlationFromSelection(sel, vars, chart.corrMethod) : null), [sel, vars, chart.corrMethod])
  const built = useMemo(() => (m ? correlationOption(m, vars, chart, { dark, highlight: new Set(), subtitle: contextLine(sel, qc) }) : null), [m, vars, chart, dark, sel, qc])
  return (
    <div className="stack">
      <VariableSetCard
        icon={<Grid3x3 size={16} />}
        title="Correlation matrix"
        prefix="corr"
        description="Coefficients from pairwise complete observations (each pair uses every participant with usable values for both). Descriptive only: no p-values are computed, so the matrix cannot be used to screen for 'significant' pairs."
        actions={
          <div className="seg" role="group" aria-label="Correlation coefficient">
            <button aria-pressed={chart.corrMethod === 'spearman'} onClick={() => setChart({ corrMethod: 'spearman' })} title="Rank-based; robust to skew and outliers">Spearman</button>
            <button aria-pressed={chart.corrMethod === 'pearson'} onClick={() => setChart({ corrMethod: 'pearson' })} title="Linear association">Pearson</button>
          </div>
        }
      />
      {built && <div data-testid="corr-result"><MatrixChartCard name={`${chart.corrMethod} correlations of ${vars.length} variables`} built={built} aria="Correlation matrix" /></div>}
    </div>
  )
}

function HeatmapView() {
  const chart = useFullChart()
  const qc = useStore((s) => s.qcExclude)
  const inspect = useStore((s) => s.inspect)
  const sel = useSelection()!
  const dark = useScheme()
  const colorVar = useVar(chart.colorKey)
  const { vars } = useVariableSet()
  const h = useMemo(() => (vars.length >= 1 ? heatmapData(sel, vars, colorVar?.index ?? null) : null), [sel, vars, colorVar])
  const built = useMemo(() => (h ? heatmapOption(h, vars, chart, { dark, highlight: new Set(), subtitle: contextLine(sel, qc), colorTitle: colorVar ? label(colorVar) : null }) : null), [h, vars, chart, dark, sel, qc, colorVar])
  const off = h && h.categories.length > 0 ? 1 : 0
  return (
    <div className="stack">
      <VariableSetCard
        icon={<Rows3 size={16} />}
        title="Heatmap"
        prefix="heat"
        description="One row per selected observation (a participant at a visit), one column per variable. Each variable is shown as a z-score over its usable values in the selection, so variables in different units share one colour scale; grey means no usable value. Rows follow the Colour by variable, then participant ID."
      />
      {built && h && (
        <div data-testid="heat-result">
          <MatrixChartCard
            name={`Heatmap of ${vars.length} variables`}
            built={built}
            aria="Participant by measure heatmap"
            onCell={(d) => { const col = d?.value?.[0] - off; const row = h.rows[d?.value?.[1]]; if (row !== undefined && col >= 0 && vars[col]) inspect({ row, variable: vars[col].index }) }}
          />
        </div>
      )}
    </div>
  )
}

function PcaView() {
  const chart = useFullChart()
  const highlight = useStore((s) => s.highlight)
  const hover = useStore((s) => s.hover)
  const qc = useStore((s) => s.qcExclude)
  const inspect = useStore((s) => s.inspect)
  const sel = useSelection()!
  const colorVar = useVar(chart.colorKey)
  const dark = useScheme()
  const ref = useRef<EChartHandle>(null)
  const { keys, vars } = useVariableSet()
  const keyStr = keys.join('|')
  const [computedFor, setComputedFor] = useState<{ sel: SelectionResult; keys: string } | null>(null)
  const [xi, setXi] = useState(0)
  const [yi, setYi] = useState(1)
  const fresh = !!computedFor && computedFor.sel === sel && computedFor.keys === keyStr
  const plot = useMemo(() => (fresh ? pcaPlot(sel, vars, colorVar?.index ?? null) : null), [fresh, sel, vars, colorVar])
  const r = plot?.result ?? null
  const ax = r ? Math.min(xi, r.k - 1) : 0
  const ay = r ? Math.min(yi, r.k - 1) : 0
  const hl = useMemo(() => new Set(highlight), [highlight])
  const built = useMemo(() => (plot && r ? pcaOption(plot, ax, ay, chart, { dark, highlight: hl, hover, subtitle: contextLine(sel, qc), colorTitle: colorVar ? label(colorVar) : null }) : null), [plot, r, ax, ay, chart, dark, hl, hover, sel, qc, colorVar])
  const scree = useMemo(() => (r ? screeOption(r, chart, { dark }) : null), [r, chart, dark])
  const compute = () => setComputedFor({ sel, keys: keyStr })
  const setChart = useStore((s) => s.setChart)
  // Complete-case PCA over a wide panel can lose most participants. Offer to drop the variables with the most gaps.
  const GAP_LIMIT = 0.1
  const suggestion = useMemo(() => (plot ? gapSuggestion(sel, vars, plot.input, GAP_LIMIT) : null), [plot, vars, sel])
  const showCount = Math.min(3, r?.k ?? 0)
  return (
    <div className="stack">
      <VariableSetCard
        icon={<Orbit size={16} />}
        title="Principal component analysis"
        prefix="pca"
        description="Variables are centred and scaled to unit variance, so measures in different units are comparable. Only participants with a usable numeric value in every chosen variable are included; nothing is imputed. Runs only when you press Compute."
        actions={<button className="btn primary sm" onClick={compute} disabled={vars.length < 2} data-testid="compute-pca"><Calculator size={14} /> Compute PCA</button>}
      >
        {computedFor && !fresh && <div className="callout" style={{ marginTop: 10 }}><Info size={16} /><p>The variables or selection changed. Press <b>Compute PCA</b> to update the result.</p></div>}
      </VariableSetCard>
      {suggestion && (
        <div className="paper card">
          <div className="callout" data-testid="pca-suggestion">
            <Info size={16} />
            <p>
              {suggestion.removed} variable(s) have no usable value in more than {GAP_LIMIT * 100}% of selected rows. Without them, {suggestion.rows} of {sel.rows.length} rows would be complete (now {plot?.result?.n ?? plot?.input.matrix.length ?? 0}).{' '}
              <button className="btn sm" onClick={() => setChart({ variableSet: suggestion.keep.map((v) => v.key) })} data-testid="pca-drop-gappy">Remove those {suggestion.removed} variables</button>{' '}
              Then press <b>Compute PCA</b> again. Which variables to keep is a scientific choice; this only shows the trade-off.
            </p>
          </div>
        </div>
      )}
      {plot?.error && <div className="paper card"><div className="callout danger" data-testid="pca-error"><AlertTriangle size={16} /><p>{plot.error} {plot.input.matrix.length} complete observation(s) among {sel.rows.length} selected.</p></div></div>}
      {plot && r && built && scree && (
        <div className="explore-grid" data-testid="pca-result">
          <div className="paper chart-card">
            <ChartToolbar chartRef={ref} name={`PCA of ${vars.length} variables`} showX scales={{ y: { value: 'linear', disabled: null } }} minimal />
            <div className="row" style={{ gap: 10, marginBottom: 6 }}>
              <label className="row small" style={{ gap: 6 }}>x
                <select className="btn sm" value={ax} onChange={(e) => setXi(Number(e.target.value))} aria-label="X component">
                  {Array.from({ length: r.k }, (_, i) => <option key={i} value={i}>PC{i + 1}</option>)}
                </select>
              </label>
              <label className="row small" style={{ gap: 6 }}>y
                <select className="btn sm" value={ay} onChange={(e) => setYi(Number(e.target.value))} aria-label="Y component">
                  {Array.from({ length: r.k }, (_, i) => <option key={i} value={i}>PC{i + 1}</option>)}
                </select>
              </label>
              <label className="row small" style={{ gap: 6 }} title="Draw each variable's correlation with the two components as an arrow (the 10 longest).">
                <input type="checkbox" checked={chart.pcaVectors} onChange={(e) => setChart({ pcaVectors: e.target.checked })} data-testid="pca-vectors" /> Loading vectors (biplot)
              </label>
              <span className="muted small">Signs of components are arbitrary; each is set so its largest loading is positive.</span>
            </div>
            <EChart ref={ref} option={built.option} height={CHART_HEIGHT} ariaLabel="PCA scores plot" onPointClick={(d) => d?.row !== undefined && inspect({ row: d.row, variable: vars[0].index })} />
            <ChartNotices
              items={[
                `${r.n} participant(s) used; ${plot.input.dropped} of ${sel.rows.length} selected row(s) left out because a chosen variable had no usable numeric value (missing, censored, text or QC-excluded).`,
                ...plot.input.blockers.filter((b) => b.count > 0).slice(0, 4).map((b) => `${label(vars.find((v) => v.key === b.key)!)} has no usable value in ${b.count} selected row(s).`),
                r.k < r.p ? `Only ${r.k} component(s) exist with ${r.n} observations.` : null,
                ...built.notices
              ]}
            />
            <Legend />
          </div>
          <div className="paper card" style={{ overflow: 'auto' }}>
            <div className="card-head"><h3>Variance explained</h3></div>
            <EChart option={scree} height={180} ariaLabel="Scree plot" />
            <div className="card-head" style={{ marginTop: 10 }}><h3>Loadings</h3><span className="muted small">first {showCount} components</span></div>
            <div className="table-wrap" style={{ maxHeight: 280 }}>
              <table className="data" data-testid="pca-loadings">
                <thead><tr><th>Variable</th>{Array.from({ length: showCount }, (_, c) => <th key={c} className="num">PC{c + 1}</th>)}</tr></thead>
                <tbody>
                  {vars.map((v, j) => (
                    <tr key={v.key}>
                      <td>{label(v)}</td>
                      {Array.from({ length: showCount }, (_, c) => <td key={c} className="num">{r.loadings[j][c].toFixed(3)}</td>)}
                    </tr>
                  ))}
                  <tr><td><b>Variance</b></td>{Array.from({ length: showCount }, (_, c) => <td key={c} className="num"><b>{(r.varianceExplained[c] * 100).toFixed(1)}%</b></td>)}</tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function TableView() {
  const snapshot = useStore((s) => s.snapshot)!
  const chart = useStore((s) => s.chart)
  const setChart = useStore((s) => s.setChart)
  const sel = useSelection()!
  const measures = useMemo(() => snapshot.variables.filter((v) => v.role === 'measure'), [snapshot])
  const keys = chart.tableColumns.length ? chart.tableColumns : [chart.measureKey, chart.compareKey, chart.groupKey].filter((k): k is string => !!k)
  const cols = keys.map((k) => snapshot.variables.find((v) => v.key === k)).filter((v): v is VariableInfo => !!v)
  const [open, setOpen] = useState(false)
  const areas = useMemo(() => {
    const m = new Map<string, VariableInfo[]>()
    for (const v of measures) m.set(v.meta.area.value ?? 'Unassigned', [...(m.get(v.meta.area.value ?? 'Unassigned') ?? []), v])
    return [...m.entries()]
  }, [measures])
  return (
    <div className="paper card">
      <div className="card-head">
        <h3>Selected data</h3>
        <span className="muted small">{cols.length} column(s) · {rowsText(sel.rows.length, sel.participantIds.length)}</span>
        <span className="spacer" />
        <Popover.Root open={open} onOpenChange={setOpen}>
          <Popover.Trigger asChild>
            <button className="btn sm"><Columns3 size={14} /> Add column</button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content className="popover" align="end" sideOffset={8}>
              <div className="group-label" style={{ paddingTop: 2 }}>Add a whole area</div>
              <div className="row wrap" style={{ padding: '0 8px 8px', gap: 6 }}>
                {areas.map(([area, vs]) => {
                  const missing = vs.filter((v) => !keys.includes(v.key))
                  return (
                    <button key={area} className="btn sm" disabled={missing.length === 0} onClick={() => { setChart({ tableColumns: [...keys, ...missing.map((v) => v.key)] }); setOpen(false) }} data-testid={`add-area-${area}`}>
                      {area} <span className="muted">+{missing.length}</span>
                    </button>
                  )
                })}
              </div>
              <VariableList vars={measures.filter((m) => !keys.includes(m.key))} value={null} onPick={(v) => { if (v) setChart({ tableColumns: [...keys, v.key] }); setOpen(false) }} />
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
        {keys.length > 0 && <button className="btn ghost sm" onClick={() => setChart({ tableColumns: [] })}>Reset</button>}
      </div>
      <div className="row wrap" style={{ marginBottom: 10, maxHeight: 96, overflow: 'auto' }}>
        {cols.map((c) => (
          <span key={c.key} className="badge outline">
            {label(c)}
            <button className="btn ghost sm icon" style={{ height: 18, width: 18 }} aria-label={`Remove ${label(c)}`} onClick={() => setChart({ tableColumns: keys.filter((k) => k !== c.key) })}><X size={11} /></button>
          </span>
        ))}
      </div>
      <DataTable sel={sel} columns={cols} maxHeight={560} testId="selected-table" />
    </div>
  )
}

function ChartNotices({ items }: { items: (string | null)[] }) {
  const list = items.filter(Boolean) as string[]
  if (!list.length) return null
  return (
    <ul className="small muted" style={{ margin: '8px 0 0', paddingLeft: 18 }} aria-label="Chart notes">
      {list.map((t) => <li key={t}>{t}</li>)}
    </ul>
  )
}

function Legend() {
  return (
    <div className="legend-row" style={{ marginTop: 8 }}>
      <span className="sym"><span className="sym-circle" /> Observation</span>
      <span className="sym"><span className="sym-tri" /> QC-flagged (included)</span>
      <span className="sym"><span className="sym-dia" /> Unresolved formatting</span>
      <span className="muted">Shapes, not only colours, distinguish flags.</span>
    </div>
  )
}

/** Right-hand panel that matches the chart card's height; its tab is remembered per view type. */
function SidePanel({ id, tabs }: { id: string; tabs: { id: string; label: string; content: React.ReactNode }[] }) {
  const key = `bari.side.${id}`
  const [tab, setTab] = useState(() => {
    try {
      return sessionStorage.getItem(key) ?? tabs[0].id
    } catch {
      return tabs[0].id
    }
  })
  const active = tabs.find((t) => t.id === tab) ?? tabs[0]
  return (
    <aside className="side-panel paper" aria-label="Chart details" data-tour="side">
      <div className="side-panel-inner">
        <div className="seg side-tabs" role="tablist">
          {tabs.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={active.id === t.id}
              aria-pressed={active.id === t.id}
              onClick={() => {
                setTab(t.id)
                try {
                  sessionStorage.setItem(key, t.id)
                } catch {
                  /* convenience only */
                }
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="side-panel-body" role="tabpanel">{active.content}</div>
      </div>
    </aside>
  )
}

/** Collapsible card whose open/closed state is remembered on this computer. */
function Collapsible({ id, title, meta, actions, children }: { id: string; title: string; meta?: string; actions?: React.ReactNode; children: React.ReactNode }) {
  const key = `bari.collapse.${id}`
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(key) !== 'closed'
    } catch {
      return true
    }
  })
  const toggle = () => {
    setOpen(!open)
    try {
      localStorage.setItem(key, open ? 'closed' : 'open')
    } catch {
      /* convenience only */
    }
  }
  return (
    <section className="paper card">
      <div className="card-head" style={{ marginBottom: open ? 10 : 0 }}>
        <button className="btn ghost sm" onClick={toggle} aria-expanded={open} style={{ paddingLeft: 4 }}>
          <ChevronDown size={15} style={{ transform: open ? undefined : 'rotate(-90deg)', transition: 'transform .2s' }} />
          <strong style={{ fontSize: 15 }}>{title}</strong>
        </button>
        {meta && <span className="muted small">{meta}</span>}
        <span className="spacer" />
        {actions}
      </div>
      {open && children}
    </section>
  )
}

function PairsSummary({ data }: { data: ReturnType<typeof scatterData> }) {
  const missing = data.missingX + data.missingY + data.missingBoth
  const rows: [string, number, string?][] = [
    ['Complete pairs', data.points.length + data.hidden.length, 'Used for the chart and statistics'],
    ['Missing X only', data.missingX],
    ['Missing Y only', data.missingY],
    ['Missing both', data.missingBoth],
    ['Censored or non-numeric', data.unevaluable],
    ['QC-excluded', data.qcExcluded],
    ['Hidden on log axes', data.hidden.length]
  ]
  return (
    <div>
      <div className="kv small">
        {rows.map(([k, n, hint]) => (
          <Fragment key={k}>
            <div className="k" title={hint}>{k}</div>
            <div className="num"><strong>{n}</strong></div>
          </Fragment>
        ))}
      </div>
      <p className="small muted">{missing === 0 ? 'Every selected row has both values.' : 'Rows missing a value are never imputed; they are listed in the table below.'} Open Analyse for correlations and a fitted line.</p>
    </div>
  )
}

const fmt = (n: number | null) => (n === null || n === undefined ? '—' : formatNumber(n))

function SummaryCard({ groups, bare }: { groups: { label: string; s: Summary }[]; bare?: boolean }) {
  // One number of decimals for every group, from the smallest SD, so groups can be compared. The tooltip has more digits.
  const digits = Math.max(...groups.map((g) => decimalsFor(g.s.sd)), 0)
  return (
    <div className={bare ? '' : 'paper card'}>
      {!bare && <h3>Descriptive summary</h3>}
      {groups.length === 0 && <p className="muted small">No rows selected.</p>}
      {groups.map((g) => (
        <div key={g.label} style={{ marginBottom: 10 }}>
          {groups.length > 1 && <div className="group-label" style={{ padding: '4px 0' }}>{g.label}</div>}
          <div className="kv small" data-testid="summary">
            <div className="k">n (numeric)</div><div className="num"><strong>{g.s.n}</strong></div>
            <div className="k">Mean (SD)</div><div className="num" title={`${fmt(g.s.mean)} (${fmt(g.s.sd)})`}>{num(g.s.mean, digits)} ({g.s.sd === null ? 'SD n/a, n<2' : num(g.s.sd, digits)})</div>
            <div className="k">Median [Q1, Q3]</div><div className="num" title={`${fmt(g.s.median)} [${fmt(g.s.q1)}, ${fmt(g.s.q3)}]`}>{num(g.s.median, digits)} [{num(g.s.q1, digits)}, {num(g.s.q3, digits)}]</div>
            <div className="k">Min – max</div><div className="num">{fmt(g.s.min)} – {fmt(g.s.max)}</div>
            <div className="k">Not analysed</div><div>{g.s.missing} missing · {g.s.censored} censored · {g.s.nonNumeric} non-numeric</div>
          </div>
        </div>
      ))}
      <p className="small muted" style={{ margin: 0 }}>{QUARTILE_CONVENTION}</p>
    </div>
  )
}

function MeasureContext({ v, title, compact, bare }: { v: VariableInfo; title?: string; compact?: boolean; bare?: boolean }) {
  const sel = useSelection()!
  const counts = countsFor(sel, v.index)
  const flagged = observationsFor(sel, v.index).filter((o) => o.flags.some((f) => f.category)).length
  const rowsF = [
    ['Definition', v.meta.definition],
    ['Units', v.meta.unit],
    ['Specimen', v.meta.specimen],
    ['Score type', v.meta.scoreType],
    ...(compact ? [] : ([['Assay', v.meta.assay], ['Area', v.meta.area]] as const))
  ] as const
  return (
    <div className={bare ? '' : 'paper card'}>
      <div className="card-head">
        {bare ? <strong style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={v.header}>{label(v)}</strong> : <h3>{title ?? 'Measurement context'}</h3>}
        <span className="spacer" />
        <button className="btn ghost sm" onClick={() => void navigate(() => { sessionStorage.setItem('bari.focusVar', v.key); useStore.setState({ page: 'measurements' }) })}>Edit</button>
      </div>
      <div className="small muted" style={{ marginBottom: 8 }} title={v.header}>
        {bare ? `Column ${v.letter}` : `${v.header} · column ${v.letter}`}
      </div>
      <div className="kv small">
        {rowsF.map(([k, f]) => (
          <MetaRow key={k} k={k} f={f} />
        ))}
        <div className="k">Source</div>
        <div>{v.attribution ? <>{v.attribution.source ?? v.attribution.mode.replace(/_/g, ' ')} <span className="badge" title={v.attribution.note}>{INTERP_TEXT[v.attribution.status]}</span></> : <span className="muted">Not available</span>}</div>
      </div>
      {flagged > 0 && (
        <div className="callout" style={{ marginTop: 10 }}>
          <AlertTriangle size={16} />
          <p>{flagged} selected observation(s) carry QC or formatting flags{counts.qcExcluded ? `; ${counts.qcExcluded} excluded by policy` : '; all included and marked'}.</p>
        </div>
      )}
      {v.aliases.length > 1 && (
        <div className="small" style={{ marginTop: 10 }}>
          <span className="muted">Aliases: </span>
          {v.aliases.map((a) => `${a.text}${a.source ? ` (${a.source})` : ''}`).join(' · ')}
        </div>
      )}
    </div>
  )
}

function MetaRow({ k, f }: { k: string; f: VariableInfo['meta']['unit'] }) {
  return (
    <>
      <div className="k">{k}</div>
      <div title={f.provenance}>
        {f.value ? <span>{f.value} </span> : null}
        <span className={`badge ${f.status === 'confirmed' ? 'ok' : f.status === 'tentative' ? 'warn' : ''}`}>{f.value ? STATUS_TEXT[f.status] : f.status === 'unknown' ? 'Unknown' : STATUS_TEXT[f.status]}</span>
      </div>
    </>
  )
}

function SaveViewDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (b: boolean) => void }) {
  const spec = useSpec()
  const chart = useStore((s) => s.chart)
  const snapshot = useStore((s) => s.snapshot)!
  const asOf = useStore((s) => s.asOf)
  const toast = useStore((s) => s.toast)
  const sel = useSelection()!
  const filter = useStore((s) => s.filter)
  const qc = useStore((s) => s.qcExclude)
  const visitIds = useStore((s) => s.visitIds)
  const suggested = useMemo(() => suggestViewName(snapshot, chart, filter, qc, visitIds), [snapshot, chart, filter, qc, visitIds])
  const [name, setName] = useState('')
  const [desc, setDesc] = useState('')
  const [saving, run] = useSubmit()
  useEffect(() => {
    if (open) setName(suggested)
  }, [open, suggested])
  // Enter and the button share this; while a save is in flight a second one is ignored, so no duplicate view.
  const save = () => run(async () => {
    if (!name.trim()) return
    try {
      await call('views:save', {
        name,
        description: desc || null,
        metadataVersion: asOf ?? snapshot.metadataVersion,
        spec: viewSpec(spec!, chart)
      })
      toast('success', `Saved view “${name}”.`)
      onOpenChange(false)
      setName('')
      setDesc('')
    } catch (e) {
      toast('error', errorText(e))
    }
  })
  return (
    <Dialog.Root open={open} onOpenChange={(o) => { if (!saving) onOpenChange(o) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog narrow" aria-describedby={undefined}>
          <div className="dialog-head">
            <Dialog.Title asChild><h2 style={{ flex: 1 }}>Save view</h2></Dialog.Title>
            <Dialog.Close className="btn ghost icon" aria-label="Close"><X size={16} /></Dialog.Close>
          </div>
          <div className="dialog-body stack">
            <label className="field">
              Name
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.target.select()} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void save() } }} autoFocus maxLength={200} data-testid="view-name" />
            </label>
            <div className="row small muted" style={{ marginTop: -6 }}>
              <Sparkles size={13} /> Suggested from your selection — press Enter to save, or type your own.
              {name !== suggested && <button className="btn ghost sm" onClick={() => setName(suggested)}>Use suggestion</button>}
            </div>
            <label className="field">Notes (optional)<textarea className="input" rows={3} value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
            <div className="callout neutral">
              <Info size={16} />
              <p className="small">
                Pinned to dataset v{snapshot.versionNumber} and metadata rev. {asOf ?? snapshot.metadataVersion}. Records the cohort rule ({describeFilter(sel.ctx, spec!.filter)}), visits, QC policy, chart and variables. Reopening reproduces it exactly; it never silently moves to a newer import.
              </p>
            </div>
          </div>
          <div className="dialog-foot">
            <span className="spacer" />
            <button className="btn ghost" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</button>
            <button className="btn primary" disabled={!name.trim() || saving} onClick={() => void save()} data-testid="confirm-save-view">{saving ? <Loader2 size={15} className="spin" /> : null} Save view</button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
