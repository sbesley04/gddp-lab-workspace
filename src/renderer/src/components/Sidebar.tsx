import { useMemo, useState } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { BarChart3, BookmarkCheck, FileText, ClipboardList, Home, Search, HelpCircle, LogOut, PackageOpen, ShieldCheck, Upload, Archive, UserRound, ChevronsUpDown, Check, FileCheck2, AlertTriangle } from 'lucide-react'
import { call } from '../api'
import { useStore, errorText, canLeave, navigate, type Page } from '../store'
import { useSubmit } from '../lib/useSubmit'
import { shortDate } from '../lib/format'

export const MOD = typeof window !== 'undefined' && window.bari?.platform === 'darwin' ? '⌘' : 'Ctrl '

export const NAV: { page: Page; label: string; icon: React.ReactNode }[] = [
  { page: 'overview', label: 'Overview', icon: <Home size={18} /> },
  { page: 'explore', label: 'Explore data', icon: <BarChart3 size={18} /> },
  { page: 'measurements', label: 'Measurements', icon: <ClipboardList size={18} /> },
  { page: 'quality', label: 'Data quality', icon: <ShieldCheck size={18} /> },
  { page: 'views', label: 'Saved views', icon: <BookmarkCheck size={18} /> },
  { page: 'paper', label: 'Paper', icon: <FileText size={18} /> },
  { page: 'export', label: 'Export', icon: <PackageOpen size={18} /> }
]

export function Sidebar() {
  const page = useStore((s) => s.page)
  const setPage = useStore((s) => s.setPage)
  const project = useStore((s) => s.project)!
  const snapshot = useStore((s) => s.snapshot)
  const versionId = useStore((s) => s.versionId)

  const reviewCount = useMemo(() => {
    if (!snapshot) return 0
    return new Set(snapshot.flags.filter((f) => f.status === 'needs_review').map((f) => f.formatKey + f.kind)).size
  }, [snapshot])

  const [closing, runClose] = useSubmit()
  const closeProject = () =>
    runClose(async () => {
      if (!(await canLeave())) return
      try {
        await call('project:close')
        await useStore.getState().setProject(null)
      } catch (e) {
        useStore.getState().toast('error', errorText(e))
      }
    })

  return (
    <aside className="sidebar glass drag" aria-label="Navigation">
      <div className="brand">
        <h1>BARI-CNS</h1>
        <p>Research Workspace</p>
      </div>
      {snapshot && (
        <button className="search-btn no-drag" data-tour="search" onClick={() => useStore.getState().setPaletteOpen(true)} aria-label="Open measure search">
          <Search size={15} /> Search measures <span className="kbd">{MOD}K</span>
        </button>
      )}
      <nav className="nav no-drag" data-tour="nav">
        {NAV.map((n, i) => (
          <button key={n.page} data-tour={`nav-${n.page}`} aria-current={page === n.page ? 'page' : undefined} onClick={() => setPage(n.page)} disabled={!snapshot && n.page !== 'overview'} title={`${n.label} (${MOD}${i + 1})`}>
            {n.icon}
            <span>{n.label}</span>
            {n.page === 'quality' && reviewCount > 0 ? <span className="count" title="Formatting interpretations needing review">{reviewCount}</span> : <span className="key" aria-hidden>{MOD}{i + 1}</span>}
          </button>
        ))}
      </nav>
      <div className="sidebar-foot no-drag">
        <button className="btn" onClick={() => useStore.getState().setImportOpen(true)}>
          <Upload size={15} /> Import workbook
        </button>
        <div className="project-card">
          <div className="row" style={{ gap: 4 }}>
            <div className="name" style={{ flex: 1, minWidth: 0 }} title={project.name}>
              {project.name} {project.isDemo && <span className="badge accent">Synthetic</span>}
            </div>
            <button className="btn ghost sm icon" onClick={closeProject} disabled={closing} title="Close project" aria-label="Close project" data-testid="close-project">
              <LogOut size={14} />
            </button>
          </div>
          <div className="sub" title={project.folderName}>{project.folderName}</div>
          {project.versions.length > 0 && <VersionSwitcher />}
          <div className="row" style={{ marginTop: 8, gap: 4 }}>
            <BackupButton />
            <VerifyRecords />
          </div>
        </div>
        <div className="row" style={{ gap: 4 }}>
          <AuthorLabel />
          <span className="spacer" />
          <button className="btn ghost sm icon" title="Take the tour" aria-label="Take the tour" onClick={() => useStore.getState().startTour()} disabled={!snapshot}>
            <HelpCircle size={15} />
          </button>
        </div>
      </div>
      {!versionId && project.versions.length === 0 && <span className="sr-only">No dataset imported yet</span>}
    </aside>
  )
}

function VersionSwitcher() {
  const project = useStore((s) => s.project)!
  const versionId = useStore((s) => s.versionId)
  const current = project.versions.find((v) => v.id === versionId)
  const [open, setOpen] = useState(false)
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button className="btn ghost sm" style={{ marginTop: 6, width: '100%', justifyContent: 'space-between' }} aria-label="Switch dataset version">
          <span>Dataset v{current?.versionNumber ?? '—'}</span>
          <ChevronsUpDown size={13} />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="popover" side="right" align="end" sideOffset={10} style={{ width: 320 }}>
          <div className="group-label">Dataset versions (immutable)</div>
          <div className="list">
            {project.versions.map((v) => (
              <button
                key={v.id}
                className="list-item"
                aria-selected={v.id === versionId}
                onClick={async () => {
                  setOpen(false)
                  if (v.id === versionId && useStore.getState().asOf === null) return
                  await navigate(async () => {
                    useStore.setState({ viewContext: null })
                    await useStore.getState().loadVersion(v.id, null)
                  })
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="t">v{v.versionNumber} · {v.sourceFileName}</div>
                  <div className="s">{shortDate(v.createdAt)} · {v.participants} participants · {v.columns} columns · sha {v.sha256.slice(0, 8)}</div>
                </div>
                {v.id === versionId && <Check size={15} />}
              </button>
            ))}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

/** Backup with an optional passphrase. A backup holds the whole project, so encrypting it is the default choice. */
function BackupButton() {
  const toast = useStore((s) => s.toast)
  const [open, setOpen] = useState(false)
  const [pass, setPass] = useState('')
  const [again, setAgain] = useState('')
  const [busy, run] = useSubmit()
  const problem = pass.length < 8 ? 'Use at least 8 characters.' : pass !== again ? 'The two entries do not match.' : null
  const save = (passphrase: string | null) =>
    run(async () => {
      try {
        const r = await call<{ fileName: string; files: number; encrypted: boolean } | null>('backup:create', { passphrase })
        if (r) {
          toast('success', `Backup saved: ${r.fileName} (${r.files} files, checksummed${r.encrypted ? ', encrypted' : ', not encrypted'}).`)
          setOpen(false)
        }
      } catch (e) {
        toast('error', errorText(e))
      }
    })
  return (
    <Popover.Root open={open} onOpenChange={(o) => { setOpen(o); setPass(''); setAgain('') }}>
      <Popover.Trigger asChild>
        <button className="btn ghost sm" title="Back up project (consistent, checksummed package)" data-testid="backup">
          <Archive size={14} /> Backup
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="popover" side="right" align="end" sideOffset={10} style={{ width: 360 }}>
          <form className="stack" style={{ gap: 10 }} onSubmit={(e) => { e.preventDefault(); if (!problem) save(pass) }}>
            <strong>Back up this project</strong>
            <p className="small muted" style={{ margin: 0 }}>A backup holds everything: the imported data with its participant identifiers, the curation history and the key behind pseudonymous exports. Protect it with a passphrase.</p>
            <label className="field">
              Passphrase
              <input className="input" type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoFocus autoComplete="new-password" aria-label="Backup passphrase" />
            </label>
            <label className="field">
              Repeat passphrase
              <input className="input" type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" aria-label="Repeat backup passphrase" />
            </label>
            <p className="small" style={{ margin: 0 }}><strong>There is no recovery.</strong> Without the passphrase the backup cannot be opened, by anyone. It is not stored anywhere.</p>
            {(pass || again) && problem && <p className="small muted" style={{ margin: 0 }}>{problem}</p>}
            <div className="row" style={{ gap: 6 }}>
              <button className="btn primary sm" type="submit" disabled={busy || !!problem} data-testid="backup-encrypted">Save encrypted backup</button>
              <button className="btn ghost sm" type="button" disabled={busy} onClick={() => save(null)} data-testid="backup-plain" title="Writes a plain ZIP that anyone with the file can read">Save without encryption</button>
            </div>
          </form>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

interface IntegrityReport {
  ok: boolean
  entries: number
  legacyEntries: number
  head: { seq: number; chainHash: string } | null
  anchorsChecked: number
  problemCount: number
  problems: { kind: string; detail: string }[]
}

/** Recomputes the hash chain over the audit log, curation revisions and analysis register, and shows the result. */
function VerifyRecords() {
  const [report, setReport] = useState<IntegrityReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const run = () => {
    setReport(null)
    setError(null)
    call<IntegrityReport>('integrity:verify').then(setReport).catch((e) => setError(errorText(e)))
  }
  return (
    <Popover.Root onOpenChange={(open) => { if (open) run() }}>
      <Popover.Trigger asChild>
        <button className="btn ghost sm" title="Check that the audit log, curation history and analysis register have not been altered" data-testid="verify-records">
          <FileCheck2 size={14} /> Verify
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="popover" side="right" align="end" sideOffset={10} style={{ width: 380, maxHeight: 460, overflow: 'auto' }}>
          <div className="stack" style={{ gap: 10 }} data-testid="verify-result">
            <strong>Record check</strong>
            {!report && !error && <div className="muted small">Checking…</div>}
            {error && <div className="callout danger"><AlertTriangle size={16} /><p className="small">{error}</p></div>}
            {report?.ok && (
              <div className="callout info">
                <Check size={16} />
                <p className="small" style={{ margin: 0 }}>
                  <strong>Records verified.</strong> All {report.entries} entries of the audit log, curation history and analysis register match what was recorded when they were written{report.anchorsChecked ? `, and the ${report.anchorsChecked} state${report.anchorsChecked === 1 ? '' : 's'} recorded in backups and exports ${report.anchorsChecked === 1 ? 'is' : 'are'} still present` : ''}.
                </p>
              </div>
            )}
            {report && !report.ok && (
              <div className="callout danger" role="alert">
                <AlertTriangle size={16} />
                <div className="small">
                  <p style={{ margin: 0 }}><strong>{report.problemCount} problem{report.problemCount === 1 ? '' : 's'} found.</strong> Records in this project were changed, removed or added outside the app. Do not rely on its history; compare it with a backup.</p>
                  <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                    {report.problems.slice(0, 6).map((p, i) => <li key={i}>{p.detail}</li>)}
                    {report.problemCount > 6 && <li>… and {report.problemCount - 6} more.</li>}
                  </ul>
                </div>
              </div>
            )}
            {report && report.legacyEntries > 0 && <div className="muted small">{report.legacyEntries} of the entries were written before this check existed. They are protected from now on; a change made before then cannot be detected.</div>}
            {report?.head && <div className="muted small">Current state: entry {report.head.seq}, <span className="kbd" title={report.head.chainHash}>{report.head.chainHash.slice(0, 16)}</span>. Each backup and export records this value, so a copy kept elsewhere can prove later that the history was not rewritten.</div>}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

function AuthorLabel() {
  const authorLabel = useStore((s) => s.authorLabel)
  const [draft, setDraft] = useState(authorLabel)
  const [open, setOpen] = useState(false)
  const [busy, run] = useSubmit()
  return (
    <Popover.Root open={open} onOpenChange={(o) => { setOpen(o); setDraft(useStore.getState().authorLabel) }}>
      <Popover.Trigger asChild>
        <button className="btn ghost sm" style={{ justifyContent: 'flex-start' }} title="Local label recorded with your edits">
          <UserRound size={14} /> {authorLabel || 'Set your initials'}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="popover" side="right" align="end" sideOffset={10} style={{ width: 300 }}>
          <form
            className="stack"
            style={{ gap: 10 }}
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                try {
                  const r = await call<{ authorLabel: string }>('settings:setAuthor', { authorLabel: draft })
                  useStore.getState().setAuthorLabel(r.authorLabel)
                  setOpen(false)
                } catch (err) {
                  useStore.getState().toast('error', errorText(err))
                }
              })
            }}
          >
            <label className="field">
              Author label
              <input className="input" value={draft} maxLength={80} onChange={(e) => setDraft(e.target.value)} placeholder="e.g. initials or role" autoFocus />
            </label>
            <p className="small muted" style={{ margin: 0 }}>
              Recorded with curation edits, saved views and exports on this computer. It is a local label, not an authenticated identity.
            </p>
            <button className="btn primary sm" type="submit" disabled={busy}>Save</button>
          </form>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
