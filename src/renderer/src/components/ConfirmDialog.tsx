import { useEffect, useRef } from 'react'
import { useStore as useZustand } from 'zustand'
import * as Dialog from '@radix-ui/react-dialog'
import { AlertTriangle } from 'lucide-react'
import { confirmQueue, settleConfirm } from '../lib/confirmQueue'

export { confirmDialog, type ConfirmOptions } from '../lib/confirmQueue'

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * After an answer, focus goes back to what had it before the dialog opened. If that element is gone (the answer
 * removed it, e.g. a deleted card), focus goes to the first control of the topmost dialog still open, so it never
 * falls to the page body behind a modal. Nothing is moved while another confirm request is about to show, or when the
 * user has already moved focus themselves: this runs a moment after the dialog closes, later still on a busy computer.
 */
function restoreFocus(target: Element | null) {
  if (confirmQueue.getState().queue.length > 0) return
  const now = document.activeElement
  if (now && now !== document.body && !now.matches('[role="dialog"], [role="alertdialog"]')) return
  if (target instanceof HTMLElement && target.isConnected && target !== document.body && !target.closest('[inert]')) {
    target.focus()
    if (document.activeElement === target) return
  }
  const dialogs = [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')]
  const top = dialogs[dialogs.length - 1]
  top?.querySelector<HTMLElement>(FOCUSABLE)?.focus()
}

/** Mounted once in App. role="alertdialog"; focus is trapped, Escape cancels, and Cancel has the initial focus. */
export function ConfirmHost() {
  const current = useZustand(confirmQueue, (s) => s.queue[0])
  const cancelRef = useRef<HTMLButtonElement>(null)
  const currentId = current?.id
  // Escape answers this dialog and nothing else. Caught on window in the capture phase, before any dialog underneath
  // (the import wizard, for one) or a global shortcut sees it, whichever layer registered last.
  useEffect(() => {
    if (currentId === undefined) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      e.preventDefault()
      settleConfirm(currentId, false)
    }
    window.addEventListener('keydown', onKey, { capture: true })
    return () => window.removeEventListener('keydown', onKey, { capture: true })
  }, [currentId])
  if (!current) return null
  const id = current.id
  const returnFocus = current.returnFocus
  // The second click of a double click (detail 2+) is never an answer: after the first click answered the previous
  // request, it would otherwise land on the next request's button in the same place. Keyboard presses have detail 0.
  const press = (e: React.MouseEvent, ok: boolean) => {
    if (e.detail > 1) return
    settleConfirm(id, ok)
  }
  return (
    <Dialog.Root key={id} open onOpenChange={(o) => { if (!o) settleConfirm(id, false) }}>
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
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            restoreFocus(returnFocus)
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
            <button ref={cancelRef} className="btn" onClick={() => settleConfirm(id, false)} data-testid="confirm-cancel">{current.cancelLabel ?? 'Cancel'}</button>
            <button className={`btn ${current.danger ? 'danger' : 'primary'}`} onClick={(e) => press(e, true)} data-testid="confirm-ok">{current.confirmLabel}</button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
