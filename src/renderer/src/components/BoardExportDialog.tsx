// Board → Notebook package: shows what will be written (charts, rows, skipped cards, quasi-identifiers) before export.
import { useEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { AlertTriangle, Loader2, NotebookPen, X } from 'lucide-react'
import { call } from '../api'
import { errorText } from '../store'

export interface BoardExportOptions {
  keyMode: 'project_pseudonym' | 'random_per_export'
  confirmedQuasiIdentifiers: string[]
}

interface Preview {
  boardName: string
  folderName: string
  charts: { number: number; name: string; type: string; rows: number; participants: number; datasetVersionNumber: number; metadataVersion: number }[]
  notes: number
  skipped: { title: string; reason: string }[]
  rows: number
  participants: number
  quasiIdentifiers: { key: string; label: string }[]
  files: string[]
}

const TYPE_TEXT: Record<string, string> = { distribution: 'Box plot', histogram: 'Histogram', scatter: 'Scatter', pca: 'PCA', correlation: 'Correlation matrix', heatmap: 'Heatmap', table: 'Table' }

export function BoardExportDialog({ boardId, prepare, onExport, onClose }: { boardId: string; prepare: () => Promise<void>; onExport: (o: BoardExportOptions) => Promise<void>; onClose: () => void }) {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [keyMode, setKeyMode] = useState<BoardExportOptions['keyMode']>('project_pseudonym')
  const [confirmed, setConfirmed] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const prepareRef = useRef(prepare)

  useEffect(() => {
    let live = true
    prepareRef.current()
      .then(() => call<Preview>('export:boardPreview', { id: boardId, options: { keyMode: 'project_pseudonym', confirmedQuasiIdentifiers: [] } }))
      .then((p) => live && setPreview(p))
      .catch((e) => live && setError(errorText(e)))
    return () => {
      live = false
    }
  }, [boardId])

  const blocking = preview?.quasiIdentifiers.filter((q) => !confirmed.includes(q.key)) ?? []
  const run = async () => {
    setBusy(true)
    setError(null)
    try {
      await onExport({ keyMode, confirmedQuasiIdentifiers: confirmed })
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog.Root open onOpenChange={(o) => !o && !busy && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog" aria-describedby="board-export-desc" data-testid="board-export-dialog">
          <div className="dialog-head">
            <Dialog.Title asChild><h2 style={{ flex: 1 }}><NotebookPen size={18} /> Export as a notebook package</h2></Dialog.Title>
            <Dialog.Close className="btn ghost icon" aria-label="Close" disabled={busy}><X size={16} /></Dialog.Close>
          </div>
          <div className="dialog-body stack" style={{ gap: 12 }}>
            <p id="board-export-desc" className="small muted" style={{ margin: 0 }}>
              A new folder with a Jupyter notebook, each chart as a PNG, the rows each chart uses (CSV) and Python code that redraws it. Every code cell runs on its own once
              {' '}<code>DATA_DIR</code> points at the folder. The code needs Python 3 with pandas, numpy and matplotlib (scipy for fit lines and intervals).
            </p>
            {!preview && !error && <div className="empty"><Loader2 className="spin" /></div>}
            {preview && (
              <>
                <div className="table-wrap">
                  <table className="data">
                    <thead><tr><th>#</th><th>Chart</th><th>Type</th><th className="num">Rows</th><th className="num">Participants</th><th>Pinned to</th></tr></thead>
                    <tbody>
                      {preview.charts.map((c) => (
                        <tr key={c.number}>
                          <td>{c.number}</td>
                          <td>{c.name}</td>
                          <td>{TYPE_TEXT[c.type] ?? c.type}</td>
                          <td className="num">{c.rows}</td>
                          <td className="num">{c.participants}</td>
                          <td className="small muted">dataset v{c.datasetVersionNumber} · rev. {c.metadataVersion}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {preview.charts.length === 0 && <p className="small">This board has no chart that can be exported.</p>}
                {preview.skipped.length > 0 && (
                  <div className="small">
                    <strong>Not exported:</strong>
                    <ul style={{ margin: '4px 0 0' }}>{preview.skipped.map((s, i) => <li key={i}>{s.title}: {s.reason}</li>)}</ul>
                  </div>
                )}
                {preview.notes > 0 && (
                  <p className="small row" style={{ gap: 6, margin: 0 }}><AlertTriangle size={14} /> {preview.notes} note(s) are copied into the notebook exactly as written. Check them for identifiers.</p>
                )}
                <fieldset className="stack" style={{ gap: 4, border: 0, padding: 0, margin: 0 }}>
                  <legend className="small" style={{ fontWeight: 650, marginBottom: 4 }}>Participant keys</legend>
                  <label className="check"><input type="radio" name="board-km" checked={keyMode === 'project_pseudonym'} onChange={() => setKeyMode('project_pseudonym')} /> <span><strong>Project pseudonyms</strong> (default): stable keys like P-3F2A…, the same as in research-context packages.</span></label>
                  <label className="check"><input type="radio" name="board-km" checked={keyMode === 'random_per_export'} onChange={() => setKeyMode('random_per_export')} /> <span><strong>Random keys</strong>: cannot be linked to any other export.</span></label>
                </fieldset>
                {preview.quasiIdentifiers.length > 0 && (
                  <fieldset className="stack" style={{ gap: 4, border: 0, padding: 0, margin: 0 }}>
                    <legend className="small" style={{ fontWeight: 650, marginBottom: 4 }}>Quasi-identifiers used by these charts</legend>
                    {preview.quasiIdentifiers.map((q) => (
                      <label key={q.key} className="check">
                        <input type="checkbox" checked={confirmed.includes(q.key)} onChange={(e) => setConfirmed((c) => (e.target.checked ? [...c, q.key] : c.filter((k) => k !== q.key)))} />
                        <span>Include <strong>{q.label}</strong> in the exported data</span>
                      </label>
                    ))}
                  </fieldset>
                )}
              </>
            )}
            {error && <p className="small" role="alert" style={{ color: 'var(--danger, #b91c1c)', margin: 0 }}>{error}</p>}
          </div>
          <div className="dialog-foot">
            <span className="small muted" style={{ flex: 1 }}>
              {preview ? `${preview.rows} row(s) from ${preview.participants} participant(s) leave the app with pseudonymised keys.` : ''}
              {blocking.length > 0 ? ` Tick ${blocking.map((q) => q.label).join(', ')} to include it, or take its chart off the board.` : ''}
            </span>
            <button className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
            <button className="btn primary" onClick={run} disabled={busy || !preview || preview.charts.length === 0 || blocking.length > 0} data-testid="board-export-go">
              {busy ? <Loader2 size={14} className="spin" /> : <NotebookPen size={14} />} Export…
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
