import { createStore } from 'zustand/vanilla'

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

export interface PendingConfirm extends ConfirmOptions {
  id: number
  resolve: (ok: boolean) => void
  /** What had keyboard focus when the request was made; focus goes back there when it is answered. */
  returnFocus: Element | null
}

let seq = 0

/** Confirm requests waiting to be answered, oldest first. Only the first is shown. */
export const confirmQueue = createStore<{ queue: PendingConfirm[] }>(() => ({ queue: [] }))

/**
 * In-app replacement for window.confirm(): resolves true when the user chooses the confirm button, false for Cancel,
 * Escape or closing. Requests made while one is showing wait their turn.
 */
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => confirmQueue.setState((s) => ({ queue: [...s.queue, { ...opts, id: ++seq, resolve, returnFocus: typeof document === 'undefined' ? null : document.activeElement }] })))
}

/**
 * Answers the request with this id, and only while it is the one showing. A press meant for a request that has
 * already been answered (a double click, a late event) is ignored rather than answering the next one in the queue.
 * Returns whether the answer was taken.
 */
export function settleConfirm(id: number, ok: boolean): boolean {
  const [head, ...rest] = confirmQueue.getState().queue
  if (!head || head.id !== id) return false
  confirmQueue.setState({ queue: rest })
  head.resolve(ok)
  return true
}
