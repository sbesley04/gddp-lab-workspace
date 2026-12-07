import { useCallback, useRef, useState } from 'react'

/**
 * Guards an action that writes something (save, export, backup, curation decision) against running twice. A second
 * click or Enter while the first call is still in flight is ignored, even before React has re-rendered the button as
 * disabled. Returns [busy, run]; use `busy` to disable the control.
 */
export function useSubmit(): [boolean, <T>(fn: () => Promise<T>) => Promise<T | undefined>] {
  const inFlight = useRef(false)
  const [busy, setBusy] = useState(false)
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    if (inFlight.current) return undefined
    inFlight.current = true
    setBusy(true)
    try {
      return await fn()
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }, [])
  return [busy, run]
}
