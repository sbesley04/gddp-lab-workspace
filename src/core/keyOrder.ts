/**
 * Ordering helpers for an ordered list of variable keys (the multivariate variable set, the table columns).
 * Order is display only: it sets heatmap columns and correlation-matrix rows, never which rows are analysed.
 * Every helper returns a new array and leaves keys it does not know about where they were (sorts put them last).
 */

export interface OrderableVariable {
  key: string
  /** Position in the source workbook (column order). */
  index: number
  label: string
  area: string | null
}

export type KeySort = 'name' | 'area' | 'workbook' | 'reverse'

/** Move the key at `from` so it ends up at position `to` (clamped). Out-of-range `from` returns a copy. */
export function moveKey(keys: readonly string[], from: number, to: number): string[] {
  const out = [...keys]
  if (from < 0 || from >= out.length) return out
  const [k] = out.splice(from, 1)
  out.splice(Math.max(0, Math.min(to, out.length)), 0, k)
  return out
}

/**
 * Move `key` so it sits just before (`after` false) or just after (`after` true) `target`. Used by drag and drop,
 * where the drop point is known by the chip under the pointer rather than by index.
 */
export function moveKeyBeside(keys: readonly string[], key: string, target: string, after: boolean): string[] {
  if (key === target || !keys.includes(key) || !keys.includes(target)) return [...keys]
  const rest = keys.filter((k) => k !== key)
  const at = rest.indexOf(target) + (after ? 1 : 0)
  rest.splice(at, 0, key)
  return rest
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/** Sort keys. Ties keep workbook order, so the result is deterministic. */
export function sortKeys(keys: readonly string[], vars: readonly OrderableVariable[], mode: KeySort): string[] {
  if (mode === 'reverse') return [...keys].reverse()
  const byKey = new Map(vars.map((v) => [v.key, v]))
  const known = keys.filter((k) => byKey.has(k))
  const unknown = keys.filter((k) => !byKey.has(k))
  const cmp = (a: OrderableVariable, b: OrderableVariable): number => {
    if (mode === 'name') return collator.compare(a.label, b.label) || a.index - b.index
    if (mode === 'area') {
      // Unassigned area last; within an area, workbook order.
      if ((a.area === null) !== (b.area === null)) return a.area === null ? 1 : -1
      return collator.compare(a.area ?? '', b.area ?? '') || a.index - b.index
    }
    return a.index - b.index
  }
  return [...known.map((k) => byKey.get(k)!).sort(cmp).map((v) => v.key), ...unknown]
}
