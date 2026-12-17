import { describe, expect, it } from 'vitest'
import { diffRoutingNote, hasDiffVerdict, modelCheckLabel, modelCheckTitle, offerTrustLabel, trustCutTitle } from './model-check'

const diff = { verdict: 'diff' as const, auditUrl: 'https://explorer.test/verification-service/1~0x01' }
const same = { verdict: 'same' as const, auditUrl: null }

describe('model check', () => {
  it('labels each verdict', () => {
    expect(modelCheckLabel(diff)).toBe('Model check: DIFF')
    expect(modelCheckLabel(same)).toBe('Verified model')
  })

  it('explains a DIFF as a different model', () => {
    for (const check of [diff, { ...diff, auditUrl: null }]) {
      const title = modelCheckTitle(check)
      expect(title).toMatch(/very likely serves a different model/i)
      expect(title).toMatch(/10%/)
    }
    expect(modelCheckTitle(diff)).toMatch(/Open the audit for the details\./)
    expect(modelCheckTitle({ ...diff, auditUrl: null })).not.toMatch(/\baudit\b/i)
  })

  it('points the trust cut to the audit only when there is a link to it', () => {
    expect(trustCutTitle(72.4, 'model-a', diff)).toBe('Cut from 72: a DIFF model check on model-a (open the audit for the details)')
    expect(trustCutTitle(72.4, 'model-a', { ...diff, auditUrl: null })).toBe('Cut from 72: a DIFF model check on model-a')
    expect(trustCutTitle(72.4, 'model-a', undefined)).not.toMatch(/audit/i)
  })

  it('shows the routing cut next to trust only for DIFF', () => {
    expect(offerTrustLabel(72.4, diff)).toBe('Trust 7 · cut from 72')
    expect(offerTrustLabel(72.4, same)).toBe('Trust 72')
    expect(offerTrustLabel(null, undefined)).toBe('Trust —')
  })

  it('names the cut models on a seller', () => {
    expect(diffRoutingNote({})).toBeNull()
    expect(diffRoutingNote({ diffServices: ['qwen3-coder-480b'] })).toBe('Counts 10% in routing for qwen3-coder-480b')
    expect(diffRoutingNote({ diffServices: ['a', 'b'] })).toBe('Counts 10% in routing for 2 models')
  })

  it('matches the model case-insensitively', () => {
    expect(hasDiffVerdict({ diffServices: ['m1'] }, ' M1 ')).toBe(true)
    expect(hasDiffVerdict({ diffServices: ['m1'] }, 'm2')).toBe(false)
    expect(hasDiffVerdict(undefined, 'm1')).toBe(false)
  })
})
