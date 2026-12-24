// Number and list formatting for text that goes into a paper (legends, results, tables). Rounding affects text only.

import type { Interval } from './analysis'

/**
 * Decimals that show a spread (usually an SD) with two significant digits: 1 for 3.3, 2 for 0.33, 0 for 33.
 * Means, medians and intervals of one variable share it, so a table never claims more precision than the data have.
 */
export function decimalsFor(spread: number | null | undefined): number {
  if (spread === null || spread === undefined || !Number.isFinite(spread) || spread <= 0) return 2
  return Math.max(0, Math.min(6, 1 - Math.floor(Math.log10(spread))))
}

/** Fixed decimals with a true minus sign, no "−0.0", and powers of ten for very large values. */
export function num(x: number | null | undefined, decimals = 2): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—'
  const s = Math.abs(x) >= 1e6 ? x.toExponential(2) : x.toFixed(decimals)
  return (/^-0(\.0*)?$/.test(s) ? s.slice(1) : s).replace(/-/g, '−')
}

/** "p = .047" or "p < .001". Never rounded to .000 and never marked as significant. */
export function pText(p: number): string {
  if (!Number.isFinite(p)) return 'p not defined'
  if (p < 0.001) return 'p < .001'
  return p >= 0.9995 ? 'p > .999' : `p = ${p.toFixed(3).replace(/^0/, '')}`
}

export function ciText(ci: Interval | null | undefined, decimals = 2): string {
  return ci ? `95% CI ${num(ci.lower, decimals)} to ${num(ci.upper, decimals)}` : '95% CI not available'
}

/** "a", "a and b", "a, b and c". */
export function listText(items: string[]): string {
  if (items.length <= 1) return items[0] ?? ''
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/** "12 (34%)": whole percentages below 100 observations, one decimal from 100. */
export function countPercent(n: number, of: number): string {
  if (of <= 0) return String(n)
  return `${n} (${((n / of) * 100).toFixed(of < 100 ? 0 : 1)}%)`
}

export const countOf = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
