// The paper: saved views as numbered figures with their legends, a participant table, methods and results text, and
// what is left to settle before submitting. All text comes from the main process, which builds it from the saved views.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { AlertTriangle, ArrowDown, ArrowUp, BarChart3, Check, Combine, Copy, FileText, FlaskConical, HelpCircle, Loader2, Package, Pencil, Plus, RefreshCw, Split, Table2, X } from 'lucide-react'
import type { DatasetSnapshot, VariableInfo } from '@core/types'
import { canBeFigure, MAX_PANELS, suggestedTableVariables, type PaperCheck, type PaperDraft, type PaperFigure, type PaperFigureText, type PaperTable } from '@core/paper'
import { FIGURE_WIDTHS, type FigureWidth } from '@core/figureSize'
import type { SummaryTable } from '@core/summaryTable'
import { summaryTableRows } from '@core/summaryTable'
import { call } from '../api'
import { useStore, errorText, registerLeaveGuard } from '../store'
import { confirmDialog } from '../lib/confirmQueue'
import { label, plural } from '../lib/format'
import { newId, swapView, type PaperState } from '../lib/paperActions'
import { drawFigure, loadSnapshot, type PrintedFigure } from '../components/drawView'
import type { ViewRecord } from '../components/Board'

type Drawn = PrintedFigure | { problem: string }
const MIN_TEXT_PT = 5
const PAGE_MM = 240

async function drawFor(f: PaperFigure, views: Map<string, ViewRecord>, look: PaperDraft['look']): Promise<Drawn> {
  const panels = f.panels.map((id) => views.get(id))
  if (panels.some((v) => !v)) return { problem: 'A saved view was deleted.' }
  const sources = await Promise.all(panels.map(async (v) => ({ spec: v!.spec, snapshot: await loadSnapshot(v!.datasetVersionId, v!.metadataVersion) })))
  return drawFigure(sources, f.width, look)
}

export function PaperPage() {
  const toast = useStore((s) => s.toast)
  const setPage = useStore((s) => s.setPage)
  const [state, setState] = useState<PaperState | null>(null)
  const [views, setViews] = useState<ViewRecord[]>([])
  const [exporting, setExporting] = useState(false)
  const latest = useRef<PaperDraft | null>(null)
  const seq = useRef(0)
  // The newest save: true once the draft is stored, false when that failed.
  const saved = useRef<Promise<boolean>>(Promise.resolve(true))
  const byId = useMemo(() => new Map(views.map((v) => [v.id, v])), [views])
  const metadataVersion = useStore((s) => s.snapshot?.metadataVersion)

  useEffect(() => {
    Promise.all([call<PaperState>('paper:get'), call<ViewRecord[]>('views:list')])
      .then(([p, v]) => {
        latest.current = p.draft
        setViews(v)
        setState(p)
      })
      .catch((e) => toast('error', errorText(e)))
  }, [toast, metadataVersion])

  // Edits show at once; the text follows when the main process has rebuilt it. Only the newest answer is used.
  const update = useCallback(
    async (fn: (d: PaperDraft) => PaperDraft) => {
      const draft = fn(latest.current!)
      latest.current = draft
      const n = ++seq.current
      setState((s) => s && { ...s, draft })
      saved.current = call<PaperState>('paper:save', { draft }).then(
        (r) => {
          if (n === seq.current) setState(r)
          return true
        },
        (e) => {
          toast('error', errorText(e))
          return false
        }
      )
      return saved.current
    },
    [toast]
  )
  // Leaving waits for the last save, and takes in a title that is still being typed.
  useEffect(
    () =>
      registerLeaveGuard(async () => {
        if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur()
        if (await saved.current) return true
        if (await update((d) => d)) return true
        return confirmDialog({ title: 'Leave without saving your paper?', body: 'The last change to the paper could not be saved and will be lost.', confirmLabel: 'Leave', danger: true })
      }),
    [update]
  )

  const addView = (id: string) => update((d) => ({ ...d, figures: [...d.figures, { id: newId(), title: null, width: 'single', panels: [id] }] }))
  const editFigure = (id: string, fn: (f: PaperFigure) => PaperFigure) => update((d) => ({ ...d, figures: d.figures.map((f) => (f.id === id ? fn(f) : f)) }))
  const move = (i: number, by: number) =>
    update((d) => {
      const figures = [...d.figures]
      figures.splice(i + by, 0, figures.splice(i, 1)[0])
      return { ...d, figures }
    })
  const combine = (i: number) =>
    update((d) => {
      const into = d.figures[i - 1]
      const joined = { ...into, width: 'double' as const, panels: [...into.panels, ...d.figures[i].panels.filter((p) => !into.panels.includes(p))] }
      return { ...d, figures: d.figures.flatMap((f, j) => (j === i - 1 ? [joined] : j === i ? [] : [f])) }
    })
  const split = (i: number) => update((d) => ({ ...d, figures: d.figures.flatMap((f, j) => (j === i ? f.panels.map((p, k) => ({ id: k ? newId() : f.id, title: k ? null : f.title, width: 'single' as const, panels: [p] })) : [f])) }))

  const openView = async (viewId: string) => {
    const v = byId.get(viewId)
    if (!v) return
    try {
      await useStore.getState().applyView(v, false)
      if (useStore.getState().page !== 'explore') return // the user chose to stay
      useStore.setState({ paperEdit: { viewId, label: `Figure ${latest.current!.figures.findIndex((f) => f.panels.includes(viewId)) + 1}` } })
    } catch (e) {
      toast('error', errorText(e))
    }
  }
  const refreshView = async (viewId: string) => {
    const v = byId.get(viewId)
    const current = useStore.getState().project
    if (!v || !current) return
    try {
      const newer = await call<ViewRecord>('views:save', { name: `${v.name.replace(/ · rev\. \d+$/, '')} · rev. ${current.metadataVersion}`, description: null, metadataVersion: current.metadataVersion, spec: v.spec })
      setViews(await call<ViewRecord[]>('views:list'))
      if (await update((d) => swapView(d, viewId, newer.id))) toast('success', 'Updated to the current labels, units and exclusions.')
    } catch (e) {
      toast('error', errorText(e))
    }
  }

  if (!state) return <div className="empty"><Loader2 className="spin" /></div>
  const { draft, text } = state
  const usable = views.filter((v) => canBeFigure(v.spec))
  const unused = usable.filter((v) => !draft.figures.some((f) => f.panels.includes(v.id)))
  const fixes = text.checks.filter((c) => c.level === 'fix').length
  return (
    <>
      <header className="topbar drag">
        <div>
          <h2>Paper</h2>
          <div className="subtitle">{draft.figures.length ? `${plural(draft.figures.length, 'figure')} · ${fixes ? `${fixes} to fix before submitting` : 'nothing left to fix'}` : 'Turn your charts into figures, legends and a Word draft'}</div>
        </div>
        <span className="spacer" />
        <div className="row no-drag">
          <button className="btn primary" disabled={!draft.figures.length} onClick={() => setExporting(true)} data-testid="paper-export"><Package size={15} /> Export paper</button>
        </div>
      </header>
      <div className="content page-fade">
        {draft.figures.length === 0 ? (
          <div className="paper empty" data-testid="paper-empty">
            <div className="ic"><FileText /></div>
            <h3>Start with a chart</h3>
            <p>In Explore, set up a chart and press <strong>Add to paper</strong>. Its legend, methods and results are written for you, and the paper exports as a Word draft with print-ready figures.</p>
            <div className="row" style={{ justifyContent: 'center' }}>
              <button className="btn primary" onClick={() => setPage('explore')}><BarChart3 size={15} /> Go to Explore</button>
              {usable.length > 0 && <AddSaved views={unused} onAdd={addView} />}
            </div>
          </div>
        ) : (
          <div className="paper-grid">
            <div className="stack">
              <div className="paper card paper-head">
                <label className="field" style={{ flex: 1, minWidth: 220 }}>Title<TextInput value={draft.title} placeholder="Working title" onCommit={(title) => update((d) => ({ ...d, title }))} testId="paper-title" /></label>
                <label className="field">Colours
                  <select className="input" value={draft.look} onChange={(e) => update((d) => ({ ...d, look: e.target.value as PaperDraft['look'] }))}>
                    <option value="publication">Black and grey points</option>
                    <option value="colorblind">Colour-blind safe</option>
                  </select>
                </label>
              </div>
              {draft.figures.map((f, i) => (
                <FigureCard
                  key={f.id} figure={f} text={text.figures.find((t) => t.id === f.id)} index={i} count={draft.figures.length} views={byId} look={draft.look}
                  onMove={(by) => move(i, by)} onRemove={() => update((d) => ({ ...d, figures: d.figures.filter((x) => x.id !== f.id) }))}
                  onWidth={(width) => editFigure(f.id, (x) => ({ ...x, width }))} onTitle={(title) => editFigure(f.id, (x) => ({ ...x, title: title.trim() || null }))}
                  onCombine={i > 0 && draft.figures[i - 1].panels.length + f.panels.length <= MAX_PANELS ? () => combine(i) : null} onSplit={f.panels.length > 1 ? () => split(i) : null} onOpen={openView}
                />
              ))}
              <div className="row wrap">
                <button className="btn" onClick={() => setPage('explore')}><Plus size={15} /> Add a chart from Explore</button>
                <AddSaved views={unused} onAdd={addView} />
              </div>
              <TableCard draft={draft} summary={text.table?.summary ?? null} views={byId} onChange={(table) => update((d) => ({ ...d, table }))} />
              <TextCard title="Methods" paragraphs={[...text.measures, ...text.methods]} />
              <TextCard title="Results" paragraphs={text.results} />
            </div>
            <Checks checks={text.checks} onOpen={openView} onRefresh={refreshView} />
          </div>
        )}
      </div>
      {exporting && <ExportDialog draft={draft} views={byId} fixes={fixes} quasi={text.quasiIdentifiers} onClose={() => setExporting(false)} />}
    </>
  )
}

/** A text field that saves when it is left or Enter is pressed, not on every key. */
function TextInput({ value, placeholder, onCommit, testId, ariaLabel }: { value: string; placeholder?: string; onCommit: (v: string) => void; testId?: string; ariaLabel?: string }) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return <input className="input" style={{ flex: 1, minWidth: 0 }} value={v} placeholder={placeholder} maxLength={300} aria-label={ariaLabel} data-testid={testId} onChange={(e) => setV(e.target.value)} onBlur={() => v !== value && onCommit(v)} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
}

function AddSaved({ views, onAdd }: { views: ViewRecord[]; onAdd: (id: string) => void }) {
  if (!views.length) return null
  return (
    <select className="input" style={{ width: 'auto', maxWidth: 260 }} aria-label="Add a saved view" value="" onChange={(e) => e.target.value && onAdd(e.target.value)} data-testid="paper-add-saved">
      <option value="">Add a saved view…</option>
      {views.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
    </select>
  )
}

function FigureCard({ figure, text, index, count, views, look, onMove, onRemove, onWidth, onTitle, onCombine, onSplit, onOpen }: {
  figure: PaperFigure; text: PaperFigureText | undefined; index: number; count: number; views: Map<string, ViewRecord>; look: PaperDraft['look']
  onMove: (by: number) => void; onRemove: () => void; onWidth: (w: FigureWidth) => void; onTitle: (t: string) => void
  onCombine: (() => void) | null; onSplit: (() => void) | null; onOpen: (viewId: string) => void
}) {
  const [drawn, setDrawn] = useState<Drawn | null>(null)
  const key = JSON.stringify([figure.panels, figure.width, look])
  useEffect(() => {
    let live = true
    drawFor(figure, views, look).then((d) => live && setDrawn(d)).catch((e) => live && setDrawn({ problem: errorText(e) }))
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, views])
  const name = `Figure ${index + 1}`
  const print = drawn && 'svg' in drawn ? drawn : null
  return (
    <section className="paper card" aria-label={name} data-testid="paper-figure">
      <div className="card-head">
        <h3 style={{ flex: 'none' }}>{name}</h3>
        <TextInput value={figure.title ?? ''} placeholder={text?.title} ariaLabel={`Title of ${name}`} onCommit={onTitle} />
        <button className="btn ghost sm icon" aria-label={`Move ${name} up`} title="Move up" disabled={index === 0} onClick={() => onMove(-1)}><ArrowUp size={14} /></button>
        <button className="btn ghost sm icon" aria-label={`Move ${name} down`} title="Move down" disabled={index === count - 1} onClick={() => onMove(1)}><ArrowDown size={14} /></button>
        <button className="btn ghost sm icon" aria-label={`Remove ${name}`} title="Remove from the paper (the saved view is kept)" onClick={onRemove}><X size={14} /></button>
      </div>
      <div className="figure-sheet">
        {!drawn ? <Loader2 className="spin" /> : print ? <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(print.svg)}`} alt={`${name}. ${text?.title ?? ''}`} style={{ width: `${print.widthMm}mm` }} /> : <p className="small">{(drawn as { problem: string }).problem}</p>}
      </div>
      {print && print.smallestText < MIN_TEXT_PT && <p className="small figure-warn"><AlertTriangle size={13} /> The smallest text prints at {print.smallestText.toFixed(1)} pt. Most journals ask for at least {MIN_TEXT_PT} pt: {figure.width === 'single' ? 'use two columns' : 'show fewer measures'}.</p>}
      {print && print.heightMm > PAGE_MM && <p className="small figure-warn"><AlertTriangle size={13} /> At {Math.round(print.heightMm)} mm this is taller than a page. Use two columns or split it.</p>}
      <p className="small figure-legend" data-testid="figure-legend"><strong>{name}. {text?.title}{/[.!?]$/.test(text?.title ?? '') ? '' : '.'}</strong> {text?.legend}</p>
      <div className="row wrap">
        <select className="input" style={{ width: 'auto' }} aria-label={`Width of ${name}`} value={figure.width} onChange={(e) => onWidth(e.target.value as FigureWidth)}>
          {Object.entries(FIGURE_WIDTHS).map(([id, w]) => <option key={id} value={id}>{w.label}</option>)}
        </select>
        {figure.panels.map((p, i) => <button key={p} className="btn sm" onClick={() => onOpen(p)} disabled={!views.has(p)}><Pencil size={13} /> Edit chart{figure.panels.length > 1 ? ` ${text?.panels[i]?.letter ?? ''}` : ''}</button>)}
        {onCombine && <button className="btn sm" onClick={onCombine} title={`Make this a panel of Figure ${index}`}><Combine size={13} /> Join with Figure {index}</button>}
        {onSplit && <button className="btn sm" onClick={onSplit}><Split size={13} /> Split panels</button>}
        <span className="spacer" />
        <CopyButton text={`${name}. ${text?.title}. ${text?.legend}`} what="Legend" />
      </div>
    </section>
  )
}

function CopyButton({ text, what }: { text: string; what: string }) {
  const toast = useStore((s) => s.toast)
  return <button className="btn ghost sm" onClick={() => navigator.clipboard.writeText(text).then(() => toast('success', `${what} copied.`), (e) => toast('error', errorText(e)))}><Copy size={13} /> Copy {what.toLowerCase()}</button>
}

function TextCard({ title, paragraphs }: { title: string; paragraphs: string[] }) {
  if (!paragraphs.length) return null
  return (
    <section className="paper card" aria-label={title} data-testid={`paper-${title.toLowerCase()}`}>
      <div className="card-head"><h3>{title}</h3><span className="spacer" /><CopyButton text={paragraphs.join('\n\n')} what={title} /></div>
      {paragraphs.map((p, i) => <p key={i} className="small" style={{ margin: '0 0 8px' }}>{p}</p>)}
    </section>
  )
}

function TableCard({ draft, summary, views, onChange }: { draft: PaperDraft; summary: SummaryTable | null; views: Map<string, ViewRecord>; onChange: (t: PaperTable | null) => void }) {
  const t = draft.table
  const sources = [...new Set(draft.figures.flatMap((f) => f.panels))].flatMap((id) => views.get(id) ?? [])
  const view = t ? views.get(t.viewId) ?? null : sources[0] ?? null
  const lost = !!t && !sources.some((v) => v.id === t.viewId)
  const [snap, setSnap] = useState<DatasetSnapshot | null>(null)
  useEffect(() => {
    if (view) loadSnapshot(view.datasetVersionId, view.metadataVersion).then(setSnap).catch(() => setSnap(null))
    else setSnap(null)
  }, [view])
  const vars = useMemo(() => snap?.variables.filter((v) => v.role === 'measure' && v.kind !== 'empty') ?? [], [snap])
  const set = (c: Partial<PaperTable>) => onChange({ ...t!, ...c })
  const head = (
    <div className="card-head">
      <h3><Table2 size={16} /> Table 1</h3><span className="spacer" />
      {summary && !summary.problem && <CopyButton text={summaryTableRows(summary).map((r) => r.join('\t')).join('\n')} what="Table" />}
      <button className="btn ghost sm icon" aria-label="Remove Table 1" onClick={() => onChange(null)}><X size={14} /></button>
    </div>
  )
  const source = (
    <label className="field">Participants from
      <select className="input" value={lost ? '' : t?.viewId} onChange={(e) => e.target.value && set({ viewId: e.target.value, visitId: null })} data-testid="table-source">
        {lost && <option value="">Choose a figure…</option>}
        {sources.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
      </select>
    </label>
  )
  // Its saved view was deleted: there is nothing to preview, but the table can still be pointed at a figure or removed.
  if (t && !view)
    return (
      <section className="paper card" aria-label="Table 1" data-testid="paper-table">
        {head}
        <p className="small figure-warn" style={{ marginTop: 0 }}><AlertTriangle size={13} /> The chart this table described was deleted.{sources.length ? '' : ' Add a figure first, or remove the table.'}</p>
        {sources.length > 0 && source}
      </section>
    )
  if (!view || !snap) return null
  const visitIds = view.spec.selection.visitIds
  const visits = visitIds === 'all' ? snap.visits : snap.visits.filter((v) => visitIds.includes(v.id))
  const start = () => {
    const groupKey = sources.map((v) => v.spec.chart.groupKey).find((k): k is string => !!k) ?? null
    const shown = sources.flatMap((v) => [v.spec.chart.measureKey, v.spec.chart.compareKey, ...(v.spec.chart.variableSet ?? [])])
    const usable = new Set(vars.map((v) => v.key))
    const variableKeys = [...new Set([...suggestedTableVariables(snap), ...shown])].filter((k): k is string => !!k && k !== groupKey && usable.has(k)).slice(0, 30)
    onChange({ viewId: view.id, visitId: visits.length > 1 ? visits[0].id : null, groupKey, variableKeys, style: 'mean' })
  }
  if (!t)
    return (
      <section className="paper card" aria-label="Participant table">
        <div className="card-head"><h3><Table2 size={16} /> Table 1</h3></div>
        <p className="small" style={{ marginTop: 0 }}>Most papers open with a table of who took part. This makes one from the same participants as your figures.</p>
        <button className="btn" onClick={start} data-testid="paper-add-table"><Plus size={15} /> Make Table 1</button>
      </section>
    )
  return (
    <section className="paper card" aria-label="Table 1" data-testid="paper-table">
      {head}
      <div className="row wrap" style={{ alignItems: 'flex-end', marginBottom: 10 }}>
        {(lost ? sources.length > 0 : sources.length > 1) && source}
        {visits.length > 1 && (
          <label className="field">Visit
            <select className="input" value={visits.some((v) => v.id === t.visitId) ? t.visitId! : ''} onChange={(e) => set({ visitId: e.target.value || null })}><option value="">All in the figure</option>{visits.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select>
          </label>
        )}
        <label className="field">Columns
          <select className="input" value={t.groupKey ?? ''} onChange={(e) => set({ groupKey: e.target.value || null })}><option value="">Everyone together</option>{vars.filter((v) => v.kind === 'categorical').map((v) => <option key={v.key} value={v.key}>{label(v)}</option>)}</select>
        </label>
        <label className="field">Numbers as
          <select className="input" value={t.style} onChange={(e) => set({ style: e.target.value as PaperTable['style'] })}><option value="mean">Mean (SD)</option><option value="median">Median [IQR]</option><option value="both">Both</option></select>
        </label>
        <label className="field">Add a row
          <select className="input" value="" onChange={(e) => e.target.value && set({ variableKeys: [...t.variableKeys, e.target.value] })} data-testid="table-add-row"><option value="">Choose…</option>{vars.filter((v) => !t.variableKeys.includes(v.key) && v.key !== t.groupKey).map((v) => <option key={v.key} value={v.key}>{label(v)}</option>)}</select>
        </label>
      </div>
      <div className="row wrap" style={{ gap: 6, marginBottom: 10 }}>
        {t.variableKeys.map((k) => snap.variables.find((v) => v.key === k)).filter((v): v is VariableInfo => !!v).map((v) => (
          <span key={v.key} className="badge">{label(v)}<button className="btn ghost sm icon" style={{ height: 18, width: 18 }} aria-label={`Remove ${label(v)} from Table 1`} onClick={() => set({ variableKeys: t.variableKeys.filter((x) => x !== v.key) })}><X size={11} /></button></span>
        ))}
      </div>
      {summary?.problem && <p className="small figure-warn"><AlertTriangle size={13} /> {summary.problem}</p>}
      {summary && !summary.problem && (
        <>
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Table 1 preview">
            <table className="data">
              <thead><tr><th>{summary.title}</th>{summary.columns.map((c) => <th key={c.label} className="num">{c.label}<br />n = {c.n}</th>)}</tr></thead>
              <tbody>{summary.rows.map((r, i) => <tr key={i}><td style={r.level ? { paddingLeft: 26 } : { fontWeight: 600 }}>{r.label}</td>{r.cells.map((c, j) => <td key={j} className="num">{c}</td>)}</tr>)}</tbody>
            </table>
          </div>
          <p className="small muted" style={{ margin: '8px 0 0' }}>{summary.notes.join(' ')}</p>
        </>
      )}
    </section>
  )
}

function Checks({ checks, onOpen, onRefresh }: { checks: PaperCheck[]; onOpen: (viewId: string) => void; onRefresh: (viewId: string) => void }) {
  const setPage = useStore((s) => s.setPage)
  const button = (a: PaperCheck['action']) => {
    if (!a) return null
    if (!('viewId' in a)) {
      const page = a.kind
      return <button className="btn sm" onClick={() => setPage(page)}><FlaskConical size={13} /> {page === 'measurements' ? 'Open Measurements' : 'Open Data quality'}</button>
    }
    if (a.kind === 'refresh') return <button className="btn sm" onClick={() => onRefresh(a.viewId)}><RefreshCw size={13} /> Update</button>
    return <button className="btn sm" onClick={() => onOpen(a.viewId)}><Pencil size={13} /> Edit chart</button>
  }
  const list = (level: PaperCheck['level'], title: string, icon: React.ReactNode) => {
    const items = checks.filter((c) => c.level === level)
    if (!items.length) return null
    return (
      <>
        <h4 className="row" style={{ gap: 6 }}>{icon} {title} <span className="badge outline">{items.length}</span></h4>
        <ul className="checks">{items.map((c) => <li key={c.id}><strong>{c.title}</strong><p className="small">{c.detail}</p>{button(c.action)}</li>)}</ul>
      </>
    )
  }
  return (
    <aside className="paper card paper-checks" aria-label="Before you submit" data-testid="paper-checks">
      <h3>Before you submit</h3>
      {!checks.some((c) => c.level === 'fix') && <p className="small row" style={{ gap: 6, marginTop: 0 }}><Check size={14} /> Nothing has to be fixed.</p>}
      {list('fix', 'Fix', <AlertTriangle size={14} />)}
      {list('review', 'Decide', <HelpCircle size={14} />)}
    </aside>
  )
}

function ExportDialog({ draft, views, fixes, quasi, onClose }: { draft: PaperDraft; views: Map<string, ViewRecord>; fixes: number; quasi: { key: string; label: string }[]; onClose: () => void }) {
  const toast = useStore((s) => s.toast)
  const [includeData, setIncludeData] = useState(false)
  const [confirmed, setConfirmed] = useState<string[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const blocked = includeData && quasi.some((q) => !confirmed.includes(q.key))
  const run = async () => {
    setError(null)
    try {
      const images: { figureId: string; svg: string; png: string }[] = []
      for (const [i, f] of draft.figures.entries()) {
        setBusy(`Drawing figure ${i + 1} of ${draft.figures.length}…`)
        const d = await drawFor(f, views, draft.look)
        if ('svg' in d) images.push({ figureId: f.id, svg: d.svg, png: await d.png() })
      }
      if (!images.length) throw new Error('None of the figures can be drawn yet. See the list on the right.')
      setBusy('Writing files…')
      const r = await call<{ folderName: string; files: number; figures: number } | null>('paper:export', { options: { includeData, keyMode: 'project_pseudonym', confirmedQuasiIdentifiers: includeData ? confirmed : [] }, images })
      if (!r) return
      toast('success', `Saved “${r.folderName}”: Word draft, ${plural(r.figures, 'figure')} and tables.`)
      onClose()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(null)
    }
  }
  return (
    <Dialog.Root open onOpenChange={(o) => !o && !busy && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog narrow" aria-describedby="paper-export-desc" data-testid="paper-export-dialog">
          <div className="dialog-head">
            <Dialog.Title asChild><h2 style={{ flex: 1 }}>Export paper</h2></Dialog.Title>
            <Dialog.Close className="btn ghost icon" aria-label="Close" disabled={!!busy}><X size={16} /></Dialog.Close>
          </div>
          <div className="dialog-body stack" style={{ gap: 12 }}>
            <p id="paper-export-desc" className="small" style={{ margin: 0 }}>Makes one folder with a <strong>Word draft</strong>, every figure as <strong>PDF, PNG (600 dpi) and SVG</strong> at its printed size, and the tables as CSV. It contains no participant IDs.</p>
            {fixes > 0 && <div className="callout"><AlertTriangle size={16} /><p className="small">{plural(fixes, 'point')} still to fix. You can export now; the list is on the last page of the draft.</p></div>}
            <label className="check"><input type="checkbox" checked={includeData} onChange={(e) => setIncludeData(e.target.checked)} /> <span>Also include the <strong>data behind each figure</strong>, one row per participant with coded IDs, and Python code that redraws it. Share it only if your ethics approval allows.</span></label>
            {includeData && quasi.map((q) => (
              <label key={q.key} className="check" style={{ marginLeft: 22 }}><input type="checkbox" checked={confirmed.includes(q.key)} onChange={(e) => setConfirmed((c) => (e.target.checked ? [...c, q.key] : c.filter((k) => k !== q.key)))} /> <span>Include <strong>{q.label}</strong>, which could help identify someone</span></label>
            ))}
            {error && <p className="small" role="alert" style={{ color: 'var(--danger)', margin: 0 }}>{error}</p>}
          </div>
          <div className="dialog-foot">
            <span className="small muted" style={{ flex: 1 }} role="status">{busy ?? ''}</span>
            <button className="btn ghost" onClick={onClose} disabled={!!busy}>Cancel</button>
            <button className="btn primary" onClick={run} disabled={!!busy || blocked} data-testid="paper-export-go">{busy ? <Loader2 size={14} className="spin" /> : <Package size={14} />} Choose folder…</button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
