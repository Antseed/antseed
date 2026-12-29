import { describe, expect, it } from 'vitest'
import type { SellerRecommendation } from '../api/types'
import { modelList, recommendationView } from './seller-recommendations'

const item = (id: string, group: SellerRecommendation['group']): SellerRecommendation => ({ id, group, title: id, summary: '', detail: null, snippet: null, models: [] })
const items = [item('health', 'fix'), item('json-output', 'new'), item('listing', 'improve'), item('image-edits', 'ok')]

describe('seller recommendations', () => {
  it('counts what there is to do apart from passed checks and hidden suggestions', () => {
    const view = recommendationView(items, ['json-output', 'gone'])
    expect(view.actions.map((entry) => entry.id)).toEqual(['health', 'listing'])
    expect(view.passed.map((entry) => entry.id)).toEqual(['image-edits'])
    expect(view.hiddenCount).toBe(1)
  })

  it('never hides a problem to fix, even one hidden while it was something else', () => {
    expect(recommendationView(items, ['health', 'image-edits'])).toMatchObject({ hiddenCount: 0, actions: [{ id: 'health' }, { id: 'json-output' }, { id: 'listing' }] })
  })

  it('shortens a long model list', () => {
    expect(modelList(['a', 'b'])).toBe('a, b')
    expect(modelList(Array.from({ length: 15 }, (_, index) => `m${index}`))).toMatch(/m11 and 3 more$/)
  })
})
