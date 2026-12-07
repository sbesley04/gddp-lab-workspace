// Small-cell suppression for the MCP server, as pure functions so they can be tested on their own.
//
// Primary suppression: every count from 0 to k − 1 is shown as "<k", zero included, so an empty cell cannot be told
// apart from a cell of one to k − 1 people.
//
// Complementary (secondary) suppression: when a result reports a total together with its parts, hiding one small part
// is not enough, because it equals the total minus the others. protectPartition decides which parts to hide. It
// treats the total as known even when it is not printed, because it can usually be found elsewhere, and it assumes
// the reader knows this rule.

/** How one count is shown: as is, as "<k", or as "suppressed" (hidden; any value). */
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
   * back: the smallest part (with its ties) is hidden.
   */
  totalHidden?: boolean
  /** Parts that other numbers in the same result already reveal (an n behind a test): never hidden. */
  fixed?: boolean[]
  /**
   * Counts of rows that can come from fewer participants than rows (pooled visits). When given (whatever it holds),
   * the parts marked true, those from fewer than k participants, are treated as 0 when choosing what to hide, and
   * every hidden part is shown as "suppressed". The result is then exactly what it would be if those parts were
   * empty: a count of 6 rows from 3 people looks like a count of none.
   */
  asZero?: boolean[]
}

/**
 * Which parts of a partition (parts that add up to a total) to show.
 *
 * The hidden set H is chosen from the values alone, never from their positions:
 * 1. H starts as every part below k. If there is none, nothing is hidden.
 * 2. If the total is below k, every part is too: all are "<k" (the total is "<k" as well).
 * 3. If the total is hidden, H as in 1 is enough; if it is empty, the smallest value (with every part equal to it)
 *    is hidden.
 * 4. Otherwise, while H has fewer than two parts or all its values are equal, the next smallest value (with every
 *    part equal to it) is added.
 * Every hidden part in a partition is shown with the same marker: "<k" when all hidden values are below k (with one
 * more condition when rule 4 cannot be met, see render), otherwise "suppressed". Since the choice depends only on
 * values, any reordering of the hidden values among the hidden parts gives the same output, so a reader who knows
 * this rule still cannot tell which hidden part holds which value; rule 4 makes sure there are at least two different
 * values to choose from.
 *
 * `safe` is false when the parts that may be hidden run out before rule 4 is met: every non-fixed part is then hidden
 * and they are all equal, or there is only one. Other vectors are still shown the same way, except when the hidden
 * parts are one part or all 0 next to fixed parts (an n equal to its total shows that nothing else is there).
 */
export function protectPartition(trueValues: number[], k: number, opts: PartitionOptions = {}): { status: CellStatus[]; safe: boolean } {
  const fixed = opts.fixed ?? []
  const byPeople = opts.asZero !== undefined
  const values = byPeople ? trueValues.map((v, i) => (opts.asZero![i] && !fixed[i] ? 0 : v)) : trueValues
  const exactAll = (): { status: CellStatus[]; safe: boolean } => ({ status: values.map(() => 'exact'), safe: true })
  if (k <= 1) return exactAll()
  const free = values.flatMap((_, i) => (fixed[i] ? [] : [i]))
  const H = new Set(free.filter((i) => values[i] < k))
  if (H.size === 0 && !opts.totalHidden) return exactAll()
  const render = (safe: boolean) => {
    // "<k" when it is true of every hidden part. If the rule could not be met (the hidden parts are all equal), "<k"
    // is used only while their sum leaves room for unequal values below k, which the rule would show the same way;
    // otherwise "suppressed", which unequal values with one of k or more would also give (two parts of 2 under "<3"
    // with a total of 4 would be pinned).
    const hv = [...H].map((i) => values[i])
    const allSmall = hv.every((v) => v < k)
    const marker: CellStatus = !byPeople && allSmall && (safe || hv.reduce((a, b) => a + b, 0) < hv.length * (k - 1)) ? 'small' : 'hidden'
    return { status: values.map((_, i) => (H.has(i) ? marker : 'exact')), safe }
  }
  const total = values.reduce((a, b) => a + b, 0)
  if (total < k) {
    for (const i of free) H.add(i)
    return render(true)
  }
  const addNextValue = () => {
    const rest = free.filter((i) => !H.has(i))
    if (!rest.length) return false
    const v = Math.min(...rest.map((i) => values[i]))
    for (const i of rest) if (values[i] === v) H.add(i)
    return true
  }
  if (opts.totalHidden) {
    if (H.size === 0 && !addNextValue()) return render(false)
    return render(true)
  }
  // Rule 1 adds every part below k at once, so H is already closed under ties below k.
  for (;;) {
    const vals = [...H].map((i) => values[i])
    if (H.size >= 2 && new Set(vals).size >= 2) return render(true)
    if (!addNextValue()) return render(false)
  }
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
 * A sum of some parts of a protected partition, as shown. It is exact when it can be worked out from what is shown
 * anyway: when every part in it is shown, or when the total is shown and it holds every hidden part. A worked-out sum
 * below k is still shown as "<k". Otherwise it is "<k" when the total is "<k", and "suppressed" in every other case
 * (a "<k" there could narrow down a hidden part).
 */
export function partSum(values: number[], shown: Cell[], include: boolean[], total: Cell, k: number): Cell {
  const sum = values.reduce((a, v, i) => a + (include[i] ? v : 0), 0)
  const hidden = shown.flatMap((c, i) => (isExact(c) ? [] : [i]))
  if (hidden.every((i) => !include[i])) return primary(sum, k)
  if (isExact(total) && hidden.every((i) => include[i])) return primary(sum, k)
  if (total === `<${k}`) return total
  return SUPPRESSED
}

/**
 * The range of values a reader could still give each hidden or "<k" part, from the total and the parts shown,
 * reading "<k" as 0..k−1 and "suppressed" as 0..U−1 (U the smallest non-fixed part shown) and at most the total. With one
 * equation and a box for each unknown, this interval is exact: every integer in it is possible. Used by the tests to
 * check that no hidden part is pinned to one value.
 */
export function feasibleRanges(shown: Cell[], total: number, k: number, fixed: boolean[] = []): Map<number, [number, number]> {
  const hiddenIx = shown.flatMap((c, i) => (isExact(c) ? [] : [i]))
  const exactSum = shown.reduce<number>((a, c) => a + (isExact(c) ? c : 0), 0)
  // A 0 shown is a structural zero (fixed): it bounds nothing.
  const exacts = shown.filter((c, i): c is number => isExact(c) && !fixed[i] && c !== 0)
  const S = total - exactSum
  // Hidden parts are smaller than every non-fixed part shown (ties are hidden together).
  const U = Math.min(exacts.length ? Math.min(...exacts) - 1 : Infinity, S)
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
export function protectNested(groups: number[][], k: number, opts: { totalHidden?: boolean; fixed?: boolean[][]; asZero?: boolean[][] } = {}): { cells: Cell[][]; subtotals: Cell[] } {
  const flat = groups.flat()
  const fixed = (opts.fixed ?? []).length ? groups.flatMap((g, i) => g.map((_, j) => opts.fixed?.[i]?.[j] ?? false)) : []
  const asZero = opts.asZero ? groups.flatMap((g, i) => g.map((_, j) => opts.asZero?.[i]?.[j] ?? false)) : undefined
  const shown = protectList(flat, k, { totalHidden: opts.totalHidden, fixed, asZero })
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
    // By people: only sums of parts shown, so that nothing depends on the rows behind a part treated as empty.
    if (asZero) return SUPPRESSED
    if (k > 1 && total < k) return `<${k}`
    if (!opts.totalHidden && notExact === 1) return primary(sums[i], k)
    return SUPPRESSED
  })
  return { cells, subtotals }
}

/**
 * What a reader who knows protectPartition can still say about each hidden part: every value it takes in some
 * vector that has the same total and the same visible parts and that protectPartition would show in exactly the same
 * way. Brute force over the hidden values (each at most `maxValue`), so only for small sums, in tests. Fixed parts
 * are visible to the reader and kept as they are.
 */
export function ruleAwareValues(values: number[], k: number, opts: PartitionOptions = {}, maxValue = Infinity): Map<number, Set<number>> {
  const display = (vs: number[]) => {
    const { status } = protectPartition(vs, k, opts)
    return vs.map((v, i) => show(v, status[i], k))
  }
  const seen = display(values)
  const hidden = seen.flatMap((c, i) => (isExact(c) ? [] : [i]))
  const S = hidden.reduce((a, i) => a + values[i], 0)
  const out = new Map<number, Set<number>>(hidden.map((i) => [i, new Set<number>()]))
  const cand = [...values]
  const key = JSON.stringify(seen)
  const rec = (d: number, left: number) => {
    if (d === hidden.length - 1) {
      if (left > maxValue) return
      cand[hidden[d]] = left
      if (JSON.stringify(display(cand)) === key) hidden.forEach((i) => out.get(i)!.add(cand[i]))
      return
    }
    for (let v = 0; v <= Math.min(left, maxValue); v++) {
      cand[hidden[d]] = v
      rec(d + 1, left - v)
    }
  }
  if (hidden.length) rec(0, S)
  return out
}

/**
 * Whether some small combination of counts shown in one result gives a count from 1 to k − 1: a difference a − b,
 * a + b − c (a union from two sets and their overlap) or a − b − c (what is left of a total after two parts), with
 * a, b and c different numbers of the list. Used to decide whether a set of overlapping counts (pairwise n of a
 * correlation matrix, rows missing per variable) can be shown at all, and by the tests to attack a result.
 * O(m² log m), so it can run on a few thousand counts.
 */
export function smallCombination(values: number[], k: number): { found: boolean; example?: string } {
  if (k <= 1) return { found: false }
  const xs = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v)
  const sorted = xs.map((x) => x.v)
  // Indices into xs of values within [lo, hi].
  const within = (lo: number, hi: number) => {
    let a = 0
    let b = sorted.length
    while (a < b) {
      const m = (a + b) >> 1
      if (sorted[m] < lo) a = m + 1
      else b = m
    }
    const out: number[] = []
    for (let j = a; j < sorted.length && sorted[j] <= hi; j++) out.push(j)
    return out
  }
  const m = xs.length
  for (let p = 0; p < m; p++) {
    // a − b in 1..k−1, with b = xs[p].
    for (const q of within(sorted[p] + 1, sorted[p] + k - 1)) if (q !== p) return { found: true, example: `${sorted[q]} − ${sorted[p]}` }
    for (let q = p + 1; q < m; q++) {
      const sum = sorted[p] + sorted[q]
      // a + b − c in 1..k−1: c in [sum − k + 1, sum − 1].
      for (const c of within(sum - k + 1, sum - 1)) if (c !== p && c !== q) return { found: true, example: `${sorted[p]} + ${sorted[q]} − ${sorted[c]}` }
      // a − b − c in 1..k−1: a in [sum + 1, sum + k − 1].
      for (const a of within(sum + 1, sum + k - 1)) if (a !== p && a !== q) return { found: true, example: `${sorted[a]} − ${sorted[p]} − ${sorted[q]}` }
    }
  }
  return { found: false }
}
