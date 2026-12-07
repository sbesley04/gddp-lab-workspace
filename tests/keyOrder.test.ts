import { describe, expect, it } from 'vitest'
import { moveKey, moveKeyBeside, sortKeys, type OrderableVariable } from '../src/core/keyOrder'

const vars: OrderableVariable[] = [
  { key: 'a', index: 0, label: 'IL-10', area: 'Cytokines' },
  { key: 'b', index: 1, label: 'IL-2', area: 'Cytokines' },
  { key: 'c', index: 2, label: 'Albumin', area: 'Chemistry' },
  { key: 'd', index: 3, label: 'Zinc', area: null },
  { key: 'e', index: 4, label: 'albumin', area: 'Chemistry' }
]

describe('moveKey', () => {
  it('moves forwards and backwards and clamps', () => {
    expect(moveKey(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a'])
    expect(moveKey(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b'])
    expect(moveKey(['a', 'b', 'c'], 1, 99)).toEqual(['a', 'c', 'b'])
    expect(moveKey(['a', 'b', 'c'], 1, -4)).toEqual(['b', 'a', 'c'])
  })
  it('ignores an out-of-range source and never mutates its input', () => {
    const keys = ['a', 'b']
    expect(moveKey(keys, 5, 0)).toEqual(['a', 'b'])
    moveKey(keys, 0, 1)
    expect(keys).toEqual(['a', 'b'])
  })
})

describe('moveKeyBeside', () => {
  it('drops before or after the target', () => {
    expect(moveKeyBeside(['a', 'b', 'c', 'd'], 'a', 'c', false)).toEqual(['b', 'a', 'c', 'd'])
    expect(moveKeyBeside(['a', 'b', 'c', 'd'], 'a', 'c', true)).toEqual(['b', 'c', 'a', 'd'])
    expect(moveKeyBeside(['a', 'b', 'c', 'd'], 'd', 'a', false)).toEqual(['d', 'a', 'b', 'c'])
  })
  it('is a no-op for itself or unknown keys', () => {
    expect(moveKeyBeside(['a', 'b'], 'a', 'a', true)).toEqual(['a', 'b'])
    expect(moveKeyBeside(['a', 'b'], 'x', 'a', true)).toEqual(['a', 'b'])
  })
})

describe('sortKeys', () => {
  const keys = ['d', 'b', 'e', 'a', 'c']
  it('sorts by name with numeric collation, ties in workbook order', () => {
    expect(sortKeys(keys, vars, 'name')).toEqual(['c', 'e', 'b', 'a', 'd'])
  })
  it('sorts by area with unassigned last', () => {
    expect(sortKeys(keys, vars, 'area')).toEqual(['c', 'e', 'a', 'b', 'd'])
  })
  it('restores workbook order and reverses', () => {
    expect(sortKeys(keys, vars, 'workbook')).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(sortKeys(keys, vars, 'reverse')).toEqual(['c', 'a', 'e', 'b', 'd'])
  })
  it('keeps unknown keys, last', () => {
    expect(sortKeys(['x', 'b', 'a'], vars, 'workbook')).toEqual(['a', 'b', 'x'])
  })
})
