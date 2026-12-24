import { useEffect, useMemo, useState } from 'react'
import { Calculator, Copy, FileText, X, AlertTriangle, Info, ShieldAlert, ClipboardList } from 'lucide-react'
import type { DatasetSnapshot, VariableInfo } from '@core/types'
import type { DistributionData, ScatterData } from '@core/chartData'
import { fmt, fmtCi, formatP } from '@core/analysis'
import { analyseDistribution, analyseScatter, analysisFingerprint } from '@core/analysisRun'
import { independenceMessage, repeatInfo, visitScopeText, visitsOfRows, type RepeatInfo, type VisitCount } from '@core/independence'
import { CENSORING_BIAS_THRESHOLD, censoringDirection, censoringNote, censoringPercent, type CensoringInfo } from '@core/censoring'
import { distributionMethodsText, distributionResultText, distributionTable, scatterMethodsText, scatterResultText, scatterTable } from '@core/reportText'
import { call } from '../api'
import { useStore } from '../store'
import { useSpec } from '../lib/selection'
import { label, qcPolicyText } from '../lib/format'
import type { FullChart } from './chartOptions'
import { APP_NAME } from '../lib/version'

interface Common {
  chart: FullChart
  snapshot: DatasetSnapshot
  onChange: (a: Partial<FullChart['analysis']>) => void
}

// Every p-value looks the same: no colour or emphasis below .05, so exploratory results are not read as findings.
const Pv = ({ p }: { p: number }) => <span className="badge" style={{ fontVariantNumeric: 'tabular-nums' }}>p {formatP(p)}</span>

function copy(text: string, what: string) {
  navigator.clipboard
    .writeText(text)
    .then(() => useStore.getState().toast('success', `${what} copied.`))
    .catch((e) => useStore.getState().toast('error', `Copy failed: ${e}`))
}

function provenance(snapshot: DatasetSnapshot) {
  return `${APP_NAME}; dataset v${snapshot.versionNumber} (source SHA-256 ${snapshot.sourceSha256.slice(0, 12)}…, sheet “${snapshot.sheetName}”), metadata revision ${snapshot.metadataVersion}`
}

function Shell({ title, onClose, children, actions }: { title: string; onClose: () => void; children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="paper card" data-testid="stats-panel">
      <div className="card-head">
        <h3><Calculator size={16} /> {title}</h3>
        <span className="badge outline">Exploratory</span>
        <span className="spacer" />
        {actions}
        <button className="btn ghost sm icon" aria-label="Close statistics" onClick={onClose}><X size={14} /></button>
      </div>
      {children}
    </div>
  )
}

function Intro({ kind, chart, onChange }: { kind: 'distribution' | 'scatter' } & Pick<Common, 'chart' | 'onChange'>) {
  const a = chart.analysis
  return (
    <div className="paper card">
      <div className="card-head"><h3><Calculator size={16} /> Statistics</h3><span className="muted small">Nothing is computed until you ask</span></div>
      <p className="small" style={{ marginTop: 0 }}>
        {kind === 'scatter'
          ? 'Least-squares fit with 95% confidence (and optional prediction) bands, Pearson, Spearman and Kendall correlations with CIs and p-values, coefficient table, R², residual normality and influential points.'
          : 'Publication-style descriptives (mean ± SD, 95% CIs for mean and median, geometric mean, skewness, kurtosis, Shapiro–Wilk) and, when grouped, Welch t / Mann–Whitney (2 groups) or Welch ANOVA / Kruskal–Wallis with Holm-adjusted pairwise tests (3+ groups), with effect sizes.'}
      </p>
      <div className="row wrap" style={{ marginBottom: 10 }}>
        {kind === 'scatter' ? (
          <>
            <label className="check small"><input type="checkbox" checked={a.fitLine} onChange={(e) => onChange({ fitLine: e.target.checked })} /> Best-fit line</label>
            <label className="check small"><input type="checkbox" checked={a.confidenceBand} onChange={(e) => onChange({ confidenceBand: e.target.checked })} /> 95% confidence band</label>
            <label className="check small"><input type="checkbox" checked={a.predictionBand} onChange={(e) => onChange({ predictionBand: e.target.checked })} /> 95% prediction band</label>
          </>
        ) : (
          <label className="check small"><input type="checkbox" checked={a.meanCi} onChange={(e) => onChange({ meanCi: e.target.checked })} /> Show mean ± 95% CI on chart</label>
        )}
      </div>
      <button className="btn primary sm" onClick={() => onChange({ requested: true })} data-testid="compute-stats"><Calculator size={14} /> Compute statistics</button>
    </div>
  )
}

const Caveats = ({ extra, scope, blocked }: { extra?: string[]; scope: string; blocked?: boolean }) => (
  <ul className="small muted" style={{ margin: '10px 0 0', paddingLeft: 18 }}>
    {extra?.map((e) => <li key={e}>{e}</li>)}
    {!blocked && <li>Two-sided tests, 95% confidence. p-values are not adjusted for the number of analyses you run (pairwise comparisons within one analysis are Holm-adjusted).</li>}
    <li>{blocked ? 'Descriptive summaries' : 'Exploratory results'} from {scope} cannot establish causality or treatment effects.</li>
    <li>Missing, censored, non-numeric and QC-excluded observations are excluded; axis bounds affect display only.</li>
  </ul>
)

/** Shown instead of tests when a participant contributes more than one observation. The fix is one click. */
function IndependenceGuard({ info, visits }: { info: RepeatInfo; visits: VisitCount[] }) {
  return (
    <div className="callout" style={{ marginBottom: 10 }} data-testid="independence-guard" role="alert">
      <ShieldAlert size={16} />
      <div style={{ flex: 1 }}>
        <p className="small" style={{ margin: 0 }}>
          <strong>Tests were not run.</strong> {independenceMessage(info)} Repeated visits from one participant are not independent, so no p-value, confidence interval or fit is shown. Restrict the selection to one visit:
        </p>
        <div className="row wrap" style={{ marginTop: 8 }}>
          {visits.map((v) => (
            <button key={v.id} className="btn sm" data-testid="restrict-visit" onClick={() => useStore.getState().setVisits([v.id])}>
              Use only {v.name} <span className="muted">({v.rows} row{v.rows === 1 ? '' : 's'})</span>
            </button>
          ))}
        </div>
        <p className="small muted" style={{ margin: '8px 0 0' }}>Paired tests and change over time are not built yet; plain descriptives are shown below without intervals.</p>
      </div>
    </div>
  )
}

/**
 * For the descriptive many-measures views (correlation matrix, heatmap, PCA): they compute no test, so repeated visits
 * do not block them, but the reader must know that rows from one participant were pooled.
 */
export function PooledVisitsNotice({ snapshot, rows }: { snapshot: DatasetSnapshot; rows: number[] }) {
  const info = useMemo(() => repeatInfo(snapshot, rows), [snapshot, rows])
  const visits = useMemo(() => visitsOfRows(snapshot, rows), [snapshot, rows])
  if (!info.repeated) return null
  return (
    <div className="paper card">
      <div className="callout" data-testid="pooled-visits" role="status">
        <ShieldAlert size={16} />
        <div style={{ flex: 1 }}>
          <p className="small" style={{ margin: 0 }}>
            {info.rows} rows come from {info.participants} participants: {info.repeatedParticipants} participant(s) appear at more than one visit. This view treats every row as a separate observation, so correlations and components mix differences between participants with change within them. Restrict the selection to one visit to describe participants:
          </p>
          <div className="row wrap" style={{ marginTop: 8 }}>
            {visits.map((v) => (
              <button key={v.id} className="btn sm" data-testid="restrict-visit" onClick={() => useStore.getState().setVisits([v.id])}>
                Use only {v.name} <span className="muted">({v.rows} row{v.rows === 1 ? '' : 's'})</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

function CensoringNotes({ notes }: { notes: string[] }) {
  if (!notes.length) return null
  return (
    <div className="callout" style={{ marginTop: 10 }} data-testid="censoring-note">
      <AlertTriangle size={16} />
      <div className="small">{notes.map((n) => <p key={n} style={{ margin: 0 }}>{n}</p>)}</div>
    </div>
  )
}

const censoredCell = (c: CensoringInfo) => (c.censored ? `${censoringPercent(c)} (${c.censored} of ${c.numeric + c.censored})` : '0%')
const biasTitle = (c: CensoringInfo) => `More than ${Math.round(CENSORING_BIAS_THRESHOLD * 100)}% of measured values are censored and left out, so this is biased ${censoringDirection(c)}. Prefer the median and the detection rate.`

interface RegisterNote {
  recorded: boolean
  tests: number
  totals: { analyses: number; tests: number }
}

/**
 * Asks the main process to record the analysis on screen. The main process recomputes it from the selection and
 * chart settings (it never stores numbers sent from here), and keeps one entry per distinct analysis.
 */
function useRegister(active: boolean, snapshot: DatasetSnapshot, chart: FullChart): RegisterNote | null {
  const spec = useSpec()
  const [note, setNote] = useState<RegisterNote | null>(null)
  const fingerprint = useMemo(() => (active && spec ? analysisFingerprint(snapshot, spec, chart) : null), [active, snapshot, spec, chart])
  useEffect(() => {
    setNote(null)
    if (!fingerprint || !spec) return
    let cancelled = false
    // A short pause, so settings passed through on the way to another analysis are not recorded.
    const timer = setTimeout(() => {
      call<RegisterNote>('analysis:record', { spec, chart, metadataVersion: snapshot.metadataVersion })
        .then((r) => !cancelled && setNote(r))
        .catch(() => !cancelled && setNote(null))
    }, 700)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
    // The fingerprint covers everything that decides the numbers; display settings do not re-record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fingerprint])
  return note
}

function RegisterLine({ note }: { note: RegisterNote | null }) {
  if (!note) return null
  return (
    <p className="small muted row" style={{ margin: '10px 0 0', gap: 6 }} data-testid="register-note">
      <ClipboardList size={13} />
      {note.recorded ? 'Recorded in the analysis register' : note.tests ? 'Already in the analysis register' : 'Nothing to record'} · this project has {note.totals.analyses} recorded analys{note.totals.analyses === 1 ? 'is' : 'es'} with {note.totals.tests} p-value{note.totals.tests === 1 ? '' : 's'} in total.
    </p>
  )
}

// ---------------------------------------------------------------- distribution

export function DistributionStats({ data, measure, group, chart, snapshot, onChange }: Common & { data: DistributionData; measure: VariableInfo; group: VariableInfo | null }) {
  const qc = useStore((s) => s.qcExclude)
  const res = useMemo(() => (chart.analysis.requested ? analyseDistribution(data) : null), [chart.analysis.requested, data])
  const note = useRegister(!!res && !res.blocked, snapshot, chart)
  if (!res) return <Intro kind="distribution" chart={chart} onChange={onChange} />
  const name = label(measure)
  const visits = visitsOfRows(snapshot, res.groups.flatMap((g) => g.rows))
  const scope = visitScopeText(visits)
  const censNotes = res.groups.map((g) => censoringNote(g.censoring, group ? `${name}, ${g.label}` : name)).filter((x): x is string => !!x)
  const input = { names: [name], provenance: provenance(snapshot), scope, qcPolicy: qcPolicyText(qc), censoring: censNotes }
  const tsv = () => distributionTable(res).map((r) => r.join('\t')).join('\n')
  const methods = () => distributionMethodsText(res, input)
  const results = () => distributionResultText(res)
  const small = res.groups.filter((g) => g.d.n < 3)
  return (
    <Shell
      title={`Statistics · ${name}`}
      onClose={() => onChange({ requested: false })}
      actions={
        <>
          <button className="btn sm" onClick={() => copy(tsv(), 'Results table')}><Copy size={13} /> Table (TSV)</button>
          {!res.blocked && <button className="btn sm" onClick={() => copy(results(), 'Results text')}><Copy size={13} /> Results text</button>}
          {!res.blocked && <button className="btn sm" onClick={() => copy(methods(), 'Methods text')}><FileText size={13} /> Methods text</button>}
        </>
      }
    >
      {res.blocked
        ? <IndependenceGuard info={res.independence} visits={visits} />
        : <label className="check small" style={{ marginBottom: 8 }}><input type="checkbox" checked={chart.analysis.meanCi} onChange={(e) => onChange({ meanCi: e.target.checked })} /> Show mean ± 95% CI on chart</label>}
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr><th>Group</th><th>n</th><th title="Share of measured values that are censored (e.g. “<0.5”) and left out of every statistic in this row">Censored</th><th>Mean (SD)</th>{!res.blocked && <th>95% CI mean</th>}<th>Median [IQR]</th>{!res.blocked && <th>95% CI median</th>}<th>{res.blocked ? 'Geo. mean' : 'Geo. mean [95% CI]'}</th><th>CV %</th><th>Skew</th><th>Kurtosis</th>{!res.blocked && <th>Shapiro–Wilk</th>}</tr>
          </thead>
          <tbody>
            {res.groups.map((g) => (
              <tr key={g.label}>
                <td><strong>{g.label}</strong></td>
                <td className="num">{g.d.n}</td>
                <td className="num" data-testid="censored-cell">{censoredCell(g.censoring)}</td>
                <td className="num" title={g.censoring.biased ? biasTitle(g.censoring) : undefined}>{fmt(g.d.mean)} ({fmt(g.d.sd)}){g.censoring.biased && <span className="muted" data-testid="biased-mark"> † biased</span>}</td>
                {!res.blocked && <td className="num">{fmtCi(g.d.meanCi)}</td>}
                <td className="num">{fmt(g.d.median)} [{fmt(g.d.q1)}, {fmt(g.d.q3)}]</td>
                {!res.blocked && <td className="num" title={g.d.medianCi ? `Achieved confidence ${(g.d.medianCi.achievedLevel * 100).toFixed(1)}%` : 'Needs n ≥ 6'}>{fmtCi(g.d.medianCi)}</td>}
                <td className="num">{g.d.geoMean !== null ? `${fmt(g.d.geoMean)}${res.blocked ? '' : ` ${fmtCi(g.d.geoMeanCi)}`}` : <span className="muted" title="Needs all values > 0">—</span>}</td>
                <td className="num">{fmt(g.d.cv, 1)}</td>
                <td className="num">{fmt(g.d.skewness)}</td>
                <td className="num">{fmt(g.d.kurtosis)}</td>
                {!res.blocked && <td className="num">{g.d.shapiro ? <>W = {fmt(g.d.shapiro.w, 3)} <Pv p={g.d.shapiro.p} /></> : '—'}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {res.two && (
        <div className="grid cols-3" style={{ marginTop: 12 }}>
          <div className="flag-item">
            <strong>Welch's t-test</strong> <span className="muted small">{res.two.a} − {res.two.b}</span>
            {res.two.t ? <div className="num">Δ = {fmt(res.two.t.diff)} {fmtCi(res.two.t.ci)} · t({fmt(res.two.t.df, 1)}) = {fmt(res.two.t.t)} <Pv p={res.two.t.p} /></div> : <div className="muted">Needs n ≥ 2 per group and non-zero variance.</div>}
          </div>
          <div className="flag-item">
            <strong>Hedges' g</strong>
            {res.two.g ? <div className="num">g = {fmt(res.two.g.g)} {fmtCi(res.two.g.ci)}</div> : <div className="muted">Not available.</div>}
          </div>
          <div className="flag-item">
            <strong>Mann–Whitney U</strong> <span className="muted small">{res.two.mw?.method}</span>
            {res.two.mw ? <div className="num">W = {fmt(res.two.mw.w, 1)} <Pv p={res.two.mw.p} /> · r<sub>rb</sub> = {fmt(res.two.mw.rankBiserial)} · HL shift = {fmt(res.two.mw.hodgesLehmann)}</div> : <div className="muted">Not available.</div>}
          </div>
        </div>
      )}
      {res.many && (
        <>
          <div className="grid cols-4" style={{ marginTop: 12 }}>
            <div className="flag-item"><strong>Welch ANOVA</strong>{res.many.welch ? <div className="num">F({fmt(res.many.welch.df1, 0)}, {fmt(res.many.welch.df2, 1)}) = {fmt(res.many.welch.f)} <Pv p={res.many.welch.p} /></div> : <div className="muted">Needs n ≥ 2 and variance in every group.</div>}</div>
            <div className="flag-item"><strong>One-way ANOVA</strong>{res.many.classic ? <div className="num">F({res.many.classic.df1}, {res.many.classic.df2}) = {fmt(res.many.classic.f)} <Pv p={res.many.classic.p} /> · η² = {fmt(res.many.classic.etaSquared)}</div> : '—'}</div>
            <div className="flag-item"><strong>Kruskal–Wallis</strong>{res.many.kw ? <div className="num">H({res.many.kw.df}) = {fmt(res.many.kw.h)} <Pv p={res.many.kw.p} /> · ε² = {fmt(res.many.kw.epsilonSquared)}</div> : '—'}</div>
            <div className="flag-item"><strong>Brown–Forsythe</strong> <span className="muted small">equal variances</span>{res.many.bf ? <div className="num">F = {fmt(res.many.bf.f)} <Pv p={res.many.bf.p} /></div> : '—'}</div>
          </div>
          <div className="group-label" style={{ padding: '12px 0 6px' }}>Pairwise comparisons (Holm-adjusted)</div>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Comparison</th><th>Mean difference [95% CI]</th><th>Welch p</th><th>Holm p</th><th>Mann–Whitney p</th><th>Holm p</th></tr></thead>
              <tbody>
                {res.many.pairs.map((p, i) => (
                  <tr key={`${p.a}|${p.b}`}>
                    <td>{p.a} − {p.b}</td>
                    <td className="num">{p.t ? `${fmt(p.t.diff)} ${fmtCi(p.t.ci)}` : '—'}</td>
                    <td className="num">{p.t ? formatP(p.t.p).replace('= ', '') : '—'}</td>
                    <td className="num"><strong>{p.t ? formatP(res.many!.holmT[i]).replace('= ', '') : '—'}</strong></td>
                    <td className="num">{p.mw ? formatP(p.mw.p).replace('= ', '') : '—'}</td>
                    <td className="num"><strong>{p.mw ? formatP(res.many!.holmMw[i]).replace('= ', '') : '—'}</strong></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {res.groups.length === 1 && !res.blocked && <p className="small muted">Choose “Group by” to compare groups.</p>}
      <CensoringNotes notes={censNotes} />
      {small.length > 0 && <div className="callout" style={{ marginTop: 10 }}><AlertTriangle size={16} /><p className="small">{small.map((g) => g.label).join(', ')}: n &lt; 3, so several statistics are unavailable or unreliable.</p></div>}
      <Caveats scope={scope} blocked={res.blocked} extra={res.excludedGroups.length ? [`Rows with a missing or QC-excluded grouping value are left out of comparisons (${res.excludedGroups.map((g) => `${g.label}: ${g.n}`).join(', ')}).`] : undefined} />
      <RegisterLine note={note} />
    </Shell>
  )
}

// ---------------------------------------------------------------- scatter

export function ScatterStats({ data, x, y, chart, snapshot, onChange, onHighlight }: Common & { data: ScatterData; x: VariableInfo; y: VariableInfo; onHighlight: (rows: number[]) => void }) {
  const qc = useStore((s) => s.qcExclude)
  const res = useMemo(() => (chart.analysis.requested ? analyseScatter(data, chart) : null), [chart.analysis.requested, data, chart])
  const note = useRegister(!!res && !res.blocked, snapshot, chart)
  if (!res) return <Intro kind="scatter" chart={chart} onChange={onChange} />
  const { fit, fi } = res
  const visits = visitsOfRows(snapshot, data.points.map((p) => p.row))
  const scope = visitScopeText(visits)
  const censNotes = [censoringNote(data.censoring.x, label(x)), censoringNote(data.censoring.y, label(y))].filter((n): n is string => !!n)
  const close = () => onChange({ requested: false })
  if (res.blocked)
    return (
      <Shell title={`Statistics · ${label(y)} vs ${label(x)}`} onClose={close}>
        <IndependenceGuard info={res.independence} visits={visits} />
        <span className="badge outline">{res.pairs} complete pairs from {res.independence.participants} participants</span>
        <CensoringNotes notes={censNotes} />
        <Caveats scope={scope} blocked />
      </Shell>
    )
  const scaleNote = fi.info.transformX || fi.info.transformY ? `Pearson r and the linear fit use log10(${[fi.info.transformX ? label(x) : null, fi.info.transformY ? label(y) : null].filter(Boolean).join(') and log10(')}), matching the log axes${fi.info.excluded ? `; ${fi.info.excluded} non-positive pair(s) excluded` : ''}. Rank correlations are scale-invariant.` : null
  const pid = (i: number) => snapshot.rows[fi.rows[i]]?.participantId
  const tsv = () => scatterTable(res).map((r) => r.join('\t')).join('\n')
  const methods = () => scatterMethodsText(res, { names: [label(x), label(y)], provenance: provenance(snapshot), scope, qcPolicy: qcPolicyText(qc), censoring: censNotes })
  const results = () => scatterResultText(res)
  return (
    <Shell
      title={`Statistics · ${label(y)} vs ${label(x)}`}
      onClose={close}
      actions={
        <>
          <button className="btn sm" onClick={() => copy(tsv(), 'Results table')}><Copy size={13} /> Table (TSV)</button>
          <button className="btn sm" onClick={() => copy(results(), 'Results text')}><Copy size={13} /> Results text</button>
          <button className="btn sm" onClick={() => copy(methods(), 'Methods text')}><FileText size={13} /> Methods text</button>
        </>
      }
    >
      <div className="row wrap" style={{ marginBottom: 10 }}>
        <label className="check small"><input type="checkbox" checked={chart.analysis.fitLine} onChange={(e) => onChange({ fitLine: e.target.checked })} /> Best-fit line</label>
        <label className="check small"><input type="checkbox" checked={chart.analysis.confidenceBand} onChange={(e) => onChange({ confidenceBand: e.target.checked })} /> 95% confidence band</label>
        <label className="check small"><input type="checkbox" checked={chart.analysis.predictionBand} onChange={(e) => onChange({ predictionBand: e.target.checked })} /> 95% prediction band</label>
        <span className="spacer" />
        <span className="badge outline">n = {fi.xs.length} pairs</span>
      </div>
      {scaleNote && <div className="callout info" style={{ marginBottom: 10 }}><Info size={16} /><p className="small">{scaleNote}</p></div>}
      <div className="grid cols-2" style={{ alignItems: 'start' }}>
        <div>
          <div className="group-label" style={{ padding: '0 0 6px' }}>Correlation</div>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Measure</th><th>Estimate [95% CI]</th><th>Test</th><th>p</th></tr></thead>
              <tbody>
                {res.pearson && <tr><td>Pearson r</td><td className="num">{fmt(res.pearson.estimate, 3)} {fmtCi(res.pearson.ci, 3)}</td><td className="num">t({res.pearson.df}) = {fmt(res.pearson.statistic)}</td><td><Pv p={res.pearson.p} /></td></tr>}
                {res.spearman && <tr><td>Spearman ρ</td><td className="num">{fmt(res.spearman.estimate, 3)} {fmtCi(res.spearman.ci, 3)}</td><td className="num">t({res.spearman.df}) = {fmt(res.spearman.statistic)}</td><td><Pv p={res.spearman.p} /></td></tr>}
                {res.kendall && <tr><td>Kendall τ<sub>b</sub></td><td className="num">{fmt(res.kendall.estimate, 3)}</td><td className="num">z = {fmt(res.kendall.statistic)}</td><td><Pv p={res.kendall.p} /></td></tr>}
              </tbody>
            </table>
          </div>
        </div>
        <div>
          <div className="group-label" style={{ padding: '0 0 6px' }}>Linear regression ({label(y)} on {label(x)})</div>
          {fit ? (
            <div className="table-wrap">
              <table className="data">
                <thead><tr><th>Term</th><th>Estimate [95% CI]</th><th>SE</th><th>t({fit.df2})</th><th>p</th></tr></thead>
                <tbody>
                  <tr><td>Intercept</td><td className="num">{fmt(fit.intercept.estimate, 3)} {fmtCi(fit.intercept.ci, 3)}</td><td className="num">{fmt(fit.intercept.se, 3)}</td><td className="num">{fmt(fit.intercept.t)}</td><td><Pv p={fit.intercept.p} /></td></tr>
                  <tr><td>Slope</td><td className="num">{fmt(fit.slope.estimate, 3)} {fmtCi(fit.slope.ci, 3)}</td><td className="num">{fmt(fit.slope.se, 3)}</td><td className="num">{fmt(fit.slope.t)}</td><td><Pv p={fit.slope.p} /></td></tr>
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted small">Needs at least 3 pairs with variation in x.</p>
          )}
          {fit && (
            <div className="row wrap small" style={{ marginTop: 8 }}>
              <span className="badge">R² = {fmt(fit.r2, 3)}</span>
              <span className="badge">adj. R² = {fmt(fit.adjR2, 3)}</span>
              <span className="badge">σ = {fmt(fit.sigma, 3)}</span>
              <span className="badge">F(1, {fit.df2}) = {fmt(fit.f)}</span>
              {fit.residualShapiro && <span className="badge" title="Normality of residuals">Residuals Shapiro–Wilk W = {fmt(fit.residualShapiro.w, 3)}, p {formatP(fit.residualShapiro.p)}</span>}
            </div>
          )}
        </div>
      </div>
      {fit && fit.influential.length > 0 && (
        <div className="callout" style={{ marginTop: 10 }}>
          <AlertTriangle size={16} />
          <p className="small" style={{ flex: 1 }}>
            Influential points (Cook's D &gt; 4/n): {fit.influential.slice(0, 8).map((f) => `${pid(f.index)} (D = ${fmt(f.cooksD)})`).join(', ')}. Consider checking these source values before interpreting the fit.
          </p>
          <button className="btn sm" onClick={() => onHighlight(fit.influential.map((f) => fi.rows[f.index]))}>Highlight</button>
        </div>
      )}
      <CensoringNotes notes={censNotes} />
      <Caveats scope={scope} />
      <RegisterLine note={note} />
    </Shell>
  )
}
