import { useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowDown, ArrowDownAZ, ArrowDownToLine, ArrowUp, ArrowUpToLine, GripVertical, ListOrdered, Trash2, X } from 'lucide-react'
import type { VariableInfo } from '@core/types'
import { moveKey, moveKeyBeside, sortKeys, type KeySort, type OrderableVariable } from '@core/keyOrder'
import { label } from '../lib/format'

const orderable = (v: VariableInfo): OrderableVariable => ({ key: v.key, index: v.index, label: label(v), area: v.meta.area.value })

/**
 * An ordered list of variables shown as chips. Drag a chip to move it; with the keyboard, focus its handle and use
 * Alt+Left/Right (Alt+Home/End for the ends); Delete removes. `onChange` receives the new key order.
 */
export function KeyChips({ vars, onChange, testId, empty }: { vars: VariableInfo[]; onChange: (keys: string[]) => void; testId: string; empty: string }) {
  const keys = vars.map((v) => v.key)
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [drop, setDrop] = useState<{ key: string; after: boolean } | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const focusHandle = (key: string) => requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"] .chip-handle`)?.focus())
  const onKey = (e: React.KeyboardEvent, i: number) => {
    const key = keys[i]
    let to: number | null = null
    if (e.altKey && e.key === 'ArrowLeft') to = i - 1
    else if (e.altKey && e.key === 'ArrowRight') to = i + 1
    else if (e.altKey && e.key === 'Home') to = 0
    else if (e.altKey && e.key === 'End') to = keys.length - 1
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault()
      onChange(keys.filter((k) => k !== key))
      const next = keys[i + 1] ?? keys[i - 1]
      if (next) focusHandle(next)
      return
    }
    if (to === null) return
    e.preventDefault()
    if (to < 0 || to >= keys.length || to === i) return
    onChange(moveKey(keys, i, to))
    focusHandle(key)
  }
  const end = () => { setDragKey(null); setDrop(null) }
  return (
    <div className="row wrap key-chips" style={{ maxHeight: 132, overflow: 'auto' }} ref={listRef} data-testid={testId}>
      {vars.length === 0 && <span className="muted small">{empty}</span>}
      {vars.map((v, i) => {
        const name = label(v)
        const cls = ['badge', 'outline', 'chip', dragKey === v.key ? 'dragging' : '', drop?.key === v.key ? (drop.after ? 'drop-after' : 'drop-before') : ''].filter(Boolean).join(' ')
        return (
          <span
            key={v.key}
            className={cls}
            data-key={v.key}
            draggable
            onDragStart={(e) => { setDragKey(v.key); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', v.key) }}
            onDragOver={(e) => {
              if (!dragKey || dragKey === v.key) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              const r = e.currentTarget.getBoundingClientRect()
              const after = e.clientX > r.left + r.width / 2
              if (drop?.key !== v.key || drop.after !== after) setDrop({ key: v.key, after })
            }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null) && drop?.key === v.key) setDrop(null) }}
            onDrop={(e) => {
              e.preventDefault()
              if (dragKey && drop) onChange(moveKeyBeside(keys, dragKey, drop.key, drop.after))
              end()
            }}
            onDragEnd={end}
          >
            <button
              className="chip-handle"
              aria-label={`${name}, ${i + 1} of ${vars.length}. Alt+Left or Alt+Right to move, Delete to remove`}
              title="Drag to move · Alt+←/→ to move · Delete to remove"
              onKeyDown={(e) => onKey(e, i)}
              data-testid={`${testId}-chip`}
            >
              <GripVertical size={11} aria-hidden /> {name}
            </button>
            <button className="btn ghost sm icon" style={{ height: 18, width: 18 }} aria-label={`Remove ${name}`} onClick={() => onChange(keys.filter((k) => k !== v.key))}><X size={11} /></button>
          </span>
        )
      })}
    </div>
  )
}

/**
 * A dialog listing the variables in order, with buttons to move each one, remove it or remove its whole area, and
 * one-click sorts. Edits apply as they are made (the chart behind updates); Done closes.
 */
export function ArrangeKeysDialog({ vars, onChange, testId, title, note }: { vars: VariableInfo[]; onChange: (keys: string[]) => void; testId: string; title: string; note: string }) {
  const [open, setOpen] = useState(false)
  const keys = vars.map((v) => v.key)
  const ord = useMemo(() => vars.map(orderable), [vars])
  const areas = useMemo(() => [...new Set(vars.map((v) => v.meta.area.value ?? null))], [vars])
  const sort = (mode: KeySort) => onChange(sortKeys(keys, ord, mode))
  const listRef = useRef<HTMLOListElement>(null)
  // After a move the row re-renders elsewhere; keep focus on the same button of the moved row when it still exists.
  const move = (i: number, to: number, which: string) => {
    if (to < 0 || to >= keys.length || to === i) return
    const key = keys[i]
    onChange(moveKey(keys, i, to))
    requestAnimationFrame(() => {
      const row = listRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)
      const btn = row?.querySelector<HTMLButtonElement>(`[data-act="${which}"]:not([disabled])`) ?? row?.querySelector<HTMLButtonElement>('button:not([disabled])')
      btn?.focus()
    })
  }
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button className="btn sm" disabled={vars.length === 0} data-testid={`${testId}-arrange`} title="Reorder, sort or remove variables"><ListOrdered size={14} /> Arrange</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog narrow" aria-describedby={undefined} data-testid={`${testId}-arrange-dialog`}>
          <div className="dialog-head">
            <Dialog.Title asChild><h2 style={{ flex: 1 }}>{title}</h2></Dialog.Title>
            <Dialog.Close className="btn ghost icon" aria-label="Close"><X size={16} /></Dialog.Close>
          </div>
          <div className="dialog-body stack">
            <p className="small muted" style={{ margin: 0 }}>{note}</p>
            <div className="row wrap" role="group" aria-label="Sort" style={{ gap: 6 }}>
              <span className="small muted">Sort:</span>
              <button className="btn sm" onClick={() => sort('name')} data-testid={`${testId}-sort-name`}><ArrowDownAZ size={13} /> Name</button>
              <button className="btn sm" onClick={() => sort('area')} data-testid={`${testId}-sort-area`}>Area</button>
              <button className="btn sm" onClick={() => sort('workbook')} data-testid={`${testId}-sort-workbook`}>Workbook order</button>
              <button className="btn sm" onClick={() => sort('reverse')} data-testid={`${testId}-sort-reverse`}>Reverse</button>
            </div>
            {areas.length > 1 && (
              <div className="row wrap" role="group" aria-label="Remove an area" style={{ gap: 6 }}>
                <span className="small muted">Remove area:</span>
                {areas.map((a) => (
                  <button key={a ?? ''} className="btn ghost sm" onClick={() => onChange(vars.filter((v) => (v.meta.area.value ?? null) !== a).map((v) => v.key))}>
                    {a ?? 'Unassigned'} <span className="muted">−{vars.filter((v) => (v.meta.area.value ?? null) === a).length}</span>
                  </button>
                ))}
              </div>
            )}
            <ol className="arrange-list" ref={listRef} data-testid={`${testId}-arrange-list`}>
              {vars.map((v, i) => {
                const name = label(v)
                return (
                  <li key={v.key} data-key={v.key}>
                    <span className="arrange-pos muted">{i + 1}</span>
                    <span className="arrange-name">{name}{v.meta.area.value && <span className="muted small"> · {v.meta.area.value}</span>}</span>
                    <button className="btn ghost sm icon" data-act="top" disabled={i === 0} onClick={() => move(i, 0, 'top')} aria-label={`Move ${name} to the start`}><ArrowUpToLine size={13} /></button>
                    <button className="btn ghost sm icon" data-act="up" disabled={i === 0} onClick={() => move(i, i - 1, 'up')} aria-label={`Move ${name} up`}><ArrowUp size={13} /></button>
                    <button className="btn ghost sm icon" data-act="down" disabled={i === vars.length - 1} onClick={() => move(i, i + 1, 'down')} aria-label={`Move ${name} down`}><ArrowDown size={13} /></button>
                    <button className="btn ghost sm icon" data-act="bottom" disabled={i === vars.length - 1} onClick={() => move(i, vars.length - 1, 'bottom')} aria-label={`Move ${name} to the end`}><ArrowDownToLine size={13} /></button>
                    <button className="btn ghost sm icon" onClick={() => onChange(keys.filter((k) => k !== v.key))} aria-label={`Remove ${name}`}><Trash2 size={13} /></button>
                  </li>
                )
              })}
              {vars.length === 0 && <li className="muted small">No variables left.</li>}
            </ol>
          </div>
          <div className="dialog-foot">
            <span className="small muted">{vars.length} variable(s)</span>
            <span className="spacer" />
            <Dialog.Close className="btn primary sm" data-testid={`${testId}-arrange-done`}>Done</Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
