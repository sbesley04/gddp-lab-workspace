import { useRef } from 'react'
import { create } from 'zustand'
import * as Dialog from '@radix-ui/react-dialog'
import { AlertTriangle } from 'lucide-react'

export interface ConfirmOptions {
  title: string
  body?: string
  /** Label of the button that goes ahead, e.g. "Delete view". */
  confirmLabel: string
  /** Label of the safe choice, which has the initial focus. */
  cancelLabel?: string
  /** Style the confirm button as destructive. */
  danger?: boolean
}

interface Pending extends ConfirmOptions {
  id: number
  resolve: (ok: boolean) => void
}

let seq = 0

const useConfirmStore = create<{ queue: Pending[] }>(() => ({ queue: [] }))

/**
 * In-app replacement for window.confirm(): resolves true when the user chooses the confirm button, false for Cancel,
 * Escape or closing. Requests made while one is showing wait their turn.
 */
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => useConfirmStore.setState((s) => ({ queue: [...s.queue, { ...opts, id: ++seq, resolve }] })))
}

function settle(ok: boolean) {
  const [head, ...rest] = useConfirmStore.getState().queue
  if (!head) return
  useConfirmStore.setState({ queue: rest })
  head.resolve(ok)
}

/** Mounted once in App. role="alertdialog"; focus is trapped, Escape cancels, and Cancel has the initial focus. */
export function ConfirmHost() {
  const current = useConfirmStore((s) => s.queue[0])
  const cancelRef = useRef<HTMLButtonElement>(null)
  if (!current) return null
  return (
    <Dialog.Root key={current.id} open onOpenChange={(o) => { if (!o) settle(false) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" style={{ zIndex: 60 }} />
        <Dialog.Content
          role="alertdialog"
          className="dialog narrow"
          style={{ zIndex: 61 }}
          data-testid="confirm-dialog"
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            cancelRef.current?.focus()
          }}
          // An alert dialog is answered with a button, never dismissed by a stray click outside it.
          onPointerDownOutside={(e) => e.preventDefault()}
          onInteractOutside={(e) => e.preventDefault()}
          {...(current.body ? {} : { 'aria-describedby': undefined })}
        >
          <div className="dialog-head">
            {current.danger && <AlertTriangle size={20} style={{ color: 'var(--danger)', marginTop: 2, flexShrink: 0 }} aria-hidden />}
            <Dialog.Title asChild><h2 style={{ flex: 1 }}>{current.title}</h2></Dialog.Title>
          </div>
          {current.body && (
            <div className="dialog-body">
              <Dialog.Description className="small" style={{ margin: 0 }}>{current.body}</Dialog.Description>
            </div>
          )}
          <div className="dialog-foot">
            <span className="spacer" />
            <button ref={cancelRef} className="btn" onClick={() => settle(false)} data-testid="confirm-cancel">{current.cancelLabel ?? 'Cancel'}</button>
            <button className={`btn ${current.danger ? 'danger' : 'primary'}`} onClick={() => settle(true)} data-testid="confirm-ok">{current.confirmLabel}</button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
