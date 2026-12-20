// Degenerate inputs that used to produce confident-looking numbers (p = 0, R² = 1, NaN) instead of "no test".
import { describe, expect, it } from 'vitest'
import { fmt, linearFit, mannWhitney, pearson, shapiroWilk } from '@core/analysis'
import { pnorm } from '@core/distributions'
import { isSpecialGroup, MISSING_GROUP, orderedCategories, QC_EXCLUDED_GROUP } from '@core/chartData'
import { orderVisits } from '@core/visitOrder'

describe('degenerate statistics', () => {
  it('pnorm keeps NaN as NaN rather than returning 0', () => {
    expect(pnorm(NaN)).toBeNaN()
    expect(pnorm(Infinity)).toBe(1)
    expect(pnorm(-Infinity)).toBe(0)
  })

  it('Mann–Whitney gives no test when every value is tied (R: p = NA)', () => {
    expect(mannWhitney([0, 0, 0], [0, 0])).toBeNull()
    expect(mannWhitney([1], [1])).toBeNull()
  })

  it('a constant outcome has no regression (R: NaN statistics)', () => {
    expect(linearFit([1, 2, 3, 4], [5, 5, 5, 5])).toBeNull()
  })

  it('a perfect fit through the origin gives no p for the zero intercept', () => {
    const fit = linearFit([1, 2, 3], [2, 4, 6])!
    expect(fit.intercept.estimate).toBe(0)
    expect(fit.intercept.p).toBeNaN()
    expect(fit.slope.p).toBe(0)
  })

  it('Pearson on exactly linear data stays within [-1, 1] with finite p and CI', () => {
    for (let seed = 1; seed < 200; seed++) {
      const x = Array.from({ length: 10 }, (_, i) => (i * 0.37 + seed * 0.013) % 3.1)
      const y = x.map((v) => 1.7 + 2.3 * v)
      const r = pearson(x, y)!
      expect(Math.abs(r.estimate)).toBeLessThanOrEqual(1)
      expect(Number.isNaN(r.p)).toBe(false)
      expect(Number.isNaN(r.ci!.lower)).toBe(false)
    }
  })

  it('Shapiro–Wilk refuses data with no real spread, as R does', () => {
    expect(shapiroWilk([0.1, 0.1, 0.1, 0.1 + 1e-16, 0.3 - 0.2])).toBeNull()
  })
})

describe('group labels', () => {
  it('only the labels the app invents are special; a real "(placebo)" group is compared', () => {
    expect(isSpecialGroup(MISSING_GROUP)).toBe(true)
    expect(isSpecialGroup(QC_EXCLUDED_GROUP)).toBe(true)
    expect(isSpecialGroup('(placebo)')).toBe(false)
    expect(orderedCategories([MISSING_GROUP, '(placebo)', 'Active'])).toEqual(['(placebo)', 'Active', MISSING_GROUP])
  })
})

describe('visit order with negative numbers', () => {
  it('puts Day -14 before Day -7 before Day 0', () => {
    expect(orderVisits(['Day -7', 'Day 0', 'Day -14'])).toEqual(['Day -14', 'Day -7', 'Day 0'])
  })
  it('treats a hyphen inside a code as a separator, not a sign', () => {
    expect(orderVisits(['V-2', 'V-10', 'V-1'])).toEqual(['V-1', 'V-2', 'V-10'])
  })
})

describe('number formatting', () => {
  it('never prints negative zero', () => {
    expect(fmt(-0.004)).toBe('0.00')
    expect(fmt(-0.0049, 3)).toBe('-0.005')
    expect(fmt(-0.006)).toBe('-0.01')
  })
})
