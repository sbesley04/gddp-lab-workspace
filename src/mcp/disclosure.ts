// Small-cell suppression for the MCP server, as pure functions so they can be tested on their own.
//
// Primary suppression: every count from 0 to k − 1 is shown as "<k", zero included, so an empty cell cannot be told
// apart from a cell of one to k − 1 people.
//
// Complementary (secondary) suppression: when a result reports a total together with its parts, hiding one small part
// is not enough, because it equals the total minus the others. protectPartition decides which parts to hide so that
// no hidden part has only one possible value given the total and the other parts. It treats the total as known even
// when it is not printed, because it can usually be found elsewhere.

/** How one count is shown: as is, as "<k", or as "suppressed" (hidden to protect another count; any value). */
export type CellStatus = 'exact' | 'small' | 'hidden'

/** A count as it leaves the server. */
export type Cell = number | string

export const SUPPRESSED = 'suppressed'

/** One count on its own: below k (zero included) it is "<k". With k ≤ 1 nothing is suppressed. */
export function primary(n: number, k: number): Cell {
  return k > 1 && n < k ? `<${k}` : n
}

export function show(n: number, status: CellStatus, k: number): Cell {
  return status === 'exact' ? n : status === 'small' ? `<${k}` : SUPPRESSED
}

export const isExact = (c: Cell): c is number => typeof c === 'number'

export interface PartitionOptions {
  /**
   * The total is itself not shown exactly. Then the parts must not all be exact, or adding them up would give it
   * back: the smallest part is hidden.
   */
  totalHidden?: boolean
  /** Parts that other numbers in the same result already reveal (an n behind a test): never chosen for hiding. */
  fixed?: boolean[]
}

/**
 * Which parts of a partition (parts that add up to a total) to show, show as "<k" or hide.
 *
 * 1. Every part below k is "small" ("<k").
 * 2. If the total is below k, every part is too, and the total is itself "<k": nothing more is needed.
 * 3. If the total is hidden, at least one part is hidden.
 * 4. Otherwise the total is treated as known. The small parts are safe as "<k" only if at least two of them are
 *    small and their sum, which a reader can work out, is neither 0 nor m·(k − 1) (either would pin every one of
 *    them). If they are not safe, the smallest exact parts are hidden one at a time, and every hidden part in this
 *    partition, small or not, is shown as "suppressed", until at least two are hidden and their sum S satisfies
 *    0 < S < m·U, where U is the smallest non-fixed part still shown (a reader who knows this rule knows the hidden
 *    parts are at most U).
 *    With that, each hidden part could still take at least two values.
 *
 * It returns the status of each part and whether the partition is safe. It can be unsafe only when the parts that
 * may be hidden run out: then every one of them is hidden, and the caller must hide the total or accept it. With
 * fixed parts this happens when the others add up to 0 (an n equal to its total shows that nothing else is there),
 * or when only one part may be hidden.
 */
export function protectPartition(values: number[], k: number, opts: PartitionOptions = {}): { status: CellStatus[]; safe: boolean } {
  const n = values.length
  const fixed = opts.fixed ?? []
  if (k <= 1 || n === 0) return { status: values.map(() => 'exact'), safe: true }
  const status: CellStatus[] = values.map((v, i) => (v < k && !fixed[i] ? 'small' : 'exact'))
  const suppressed = () => status.flatMap((s, i) => (s === 'exact' ? [] : [i]))
  const smallestExact = () => {
    let best = -1
    for (let i = 0; i < n; i++) if (status[i] === 'exact' && !fixed[i] && (best < 0 || values[i] < values[best])) best = i
    return best
  }
  if (opts.totalHidden) {
    if (suppressed().length === 0) {
      const j = smallestExact()
      if (j < 0) return { status, safe: false }
      status[j] = 'hidden'
    }
    return { status, safe: true }
  }
  const total = values.reduce((a, b) => a + b, 0)
  if (total < k) return { status: values.map((_, i) => (fixed[i] ? 'exact' : 'small')), safe: true }
  let s = suppressed()
  if (s.length === 0) return { status, safe: true }
  const sum = (ix: number[]) => ix.reduce((a, i) => a + values[i], 0)
  // Rule 4, first case: small parts only, each known to lie in 0..k-1.
  const S0 = sum(s)
  if (s.length >= 2 && S0 > 0 && S0 < s.length * (k - 1)) return { status, safe: true }
  // Second case: hide more, and show every hidden part the same way.
  const safeUniform = () => {
    const m = s.length
    if (m < 2) return false
    const S = sum(s)
    // Parts that were never candidates (fixed) say nothing about the hidden ones.
    const shown = values.filter((_, i) => status[i] === 'exact' && !fixed[i])
    const U = shown.length ? Math.min(...shown) : Infinity
    return S > 0 && S < m * U
  }
  while (!safeUniform()) {
    const j = smallestExact()
    if (j < 0) break
    status[j] = 'hidden'
    s = suppressed()
  }
  for (const i of s) status[i] = 'hidden'
  return { status, safe: safeUniform() }
}

/** protectPartition over a record of counts; returns the counts as shown. */
export function protectRecord<K extends string>(rec: Record<K, number>, k: number, opts: { totalHidden?: boolean; fixed?: NoInfer<K>[] } = {}): Record<K, Cell> {
  const keys = Object.keys(rec) as K[]
  const vals = keys.map((key) => rec[key])
  const { status } = protectPartition(vals, k, { totalHidden: opts.totalHidden, fixed: keys.map((key) => opts.fixed?.includes(key) ?? false) })
  return Object.fromEntries(keys.map((key, i) => [key, show(vals[i], status[i], k)])) as Record<K, Cell>
}

/** protectPartition over an array; returns the counts as shown. */
export function protectList(values: number[], k: number, opts: PartitionOptions = {}): Cell[] {
  const { status } = protectPartition(values, k, opts)
  return values.map((v, i) => show(v, status[i], k))
}

/**
 * The range of values a reader could still give each hidden or "<k" part, from the total and the parts shown,
 * reading "<k" as 0..k−1 and "suppressed" as 0..U (U the smallest non-fixed part shown, or the total). With one
 * equation and a box for each unknown, this interval is exact: every integer in it is possible. Used by the tests to
 * check that no hidden part is pinned to one value.
 */
export function feasibleRanges(shown: Cell[], total: number, k: number, fixed: boolean[] = []): Map<number, [number, number]> {
  const hiddenIx = shown.flatMap((c, i) => (isExact(c) ? [] : [i]))
  const exactSum = shown.reduce<number>((a, c) => a + (isExact(c) ? c : 0), 0)
  const exacts = shown.filter((c, i): c is number => isExact(c) && !fixed[i])
  const S = total - exactSum
  const U = Math.min(exacts.length ? Math.min(...exacts) : Infinity, S)
  const hi = (i: number) => (shown[i] === SUPPRESSED ? U : k - 1)
  const sumHi = hiddenIx.reduce((a, i) => a + hi(i), 0)
  return new Map(hiddenIx.map((i) => [i, [Math.max(0, S - (sumHi - hi(i))), Math.min(hi(i), S)] as [number, number]]))
}

/**
 * A two-level table: groups (visits, or the groups of a groupBy) each split into parts, all adding up to one total.
 * It is protected as one flat partition of every (group, part) cell, so that a group's subtotal and its parts cannot
 * be played against each other. A group's subtotal is shown when it can be worked out anyway (all its parts are
 * exact, or it is the only group that is not and the total is known), "<k" when the whole total is below k, and
 * "suppressed" otherwise. Showing "<k" for a subtotal in other cases could pin a hidden part.
 */
export function protectNested(groups: number[][], k: number, opts: { totalHidden?: boolean; fixed?: boolean[][] } = {}): { cells: Cell[][]; subtotals: Cell[] } {
  const flat = groups.flat()
  const fixed = (opts.fixed ?? []).length ? groups.flatMap((g, i) => g.map((_, j) => opts.fixed?.[i]?.[j] ?? false)) : []
  const shown = protectList(flat, k, { totalHidden: opts.totalHidden, fixed })
  const cells: Cell[][] = []
  let at = 0
  for (const g of groups) {
    cells.push(shown.slice(at, at + g.length))
    at += g.length
  }
  const total = flat.reduce((a, b) => a + b, 0)
  const sums = groups.map((g) => g.reduce((a, b) => a + b, 0))
  const allExact = cells.map((c) => c.every(isExact))
  const notExact = allExact.filter((x) => !x).length
  const subtotals = groups.map((_, i): Cell => {
    if (allExact[i]) return sums[i]
    if (k > 1 && total < k) return `<${k}`
    if (!opts.totalHidden && notExact === 1) return sums[i]
    return SUPPRESSED
  })
  return { cells, subtotals }
}
