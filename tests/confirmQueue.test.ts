// Renderer logic without a DOM: the confirm-dialog queue and the guarded navigation it serves.
import { describe, expect, it } from 'vitest'
import { confirmDialog, confirmQueue, settleConfirm } from '../src/renderer/src/lib/confirmQueue'
import { navigate, registerLeaveGuard, useStore } from '../src/renderer/src/store'

describe('confirm queue', () => {
  it('answers each request by its own id; a late press for an answered request does not answer the next', async () => {
    const first = confirmDialog({ title: 'First', confirmLabel: 'Go' })
    const second = confirmDialog({ title: 'Second', confirmLabel: 'Go' })
    const [a, b] = confirmQueue.getState().queue
    expect(settleConfirm(a.id, true)).toBe(true)
    // The double click's second press still carries the first request's id.
    expect(settleConfirm(a.id, true)).toBe(false)
    expect(confirmQueue.getState().queue.map((q) => q.id)).toEqual([b.id])
    // A press for a request that is not yet showing is ignored too.
    expect(settleConfirm(b.id + 1, true)).toBe(false)
    expect(settleConfirm(b.id, false)).toBe(true)
    expect(await first).toBe(true)
    expect(await second).toBe(false)
    expect(confirmQueue.getState().queue).toHaveLength(0)
  })
})

describe('guarded navigation', () => {
  it('applies the change only when every guard agrees, and at once when there is none', async () => {
    useStore.setState({ page: 'measurements' })
    let ran = 0
    expect(await navigate(() => void ran++)).toBe(true)
    expect(ran).toBe(1)

    let answer = false
    let asked = 0
    const off = registerLeaveGuard(async () => {
      asked++
      return answer
    })
    expect(await navigate(() => void ran++)).toBe(false)
    expect(ran).toBe(1)
    useStore.getState().setPage('overview')
    await new Promise((r) => setTimeout(r, 0))
    expect(useStore.getState().page).toBe('measurements')

    answer = true
    expect(await navigate(() => void ran++)).toBe(true)
    expect(ran).toBe(2)
    // Two requests at once share one question.
    asked = 0
    await Promise.all([navigate(() => undefined), navigate(() => undefined)])
    expect(asked).toBe(1)
    off()
  })
})
