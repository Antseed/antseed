import { describe, expect, it } from 'vitest'
import { modelList } from './seller-recommendations'

describe('seller recommendations', () => {
  it('shortens a long model list', () => {
    expect(modelList(['a', 'b'])).toBe('a, b')
    expect(modelList(Array.from({ length: 15 }, (_, index) => `m${index}`))).toMatch(/m11 and 3 more$/)
  })
})
