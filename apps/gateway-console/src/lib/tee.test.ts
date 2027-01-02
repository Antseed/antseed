import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { effectiveTeeLevel } from '@antseed/node/tee-status'
import type { NetworkModelOffer, Peer } from '../api/types'
import { TeeBadge, TeeCard } from '../components/TeeBadge'
import { modelTee, peerTee } from './tee'

const badge = (tee: ComponentProps<typeof TeeBadge>['tee'], showUpstream = false) => renderToStaticMarkup(createElement(TeeBadge, { tee, showUpstream }))
const cardOf = (tee: ComponentProps<typeof TeeCard>['tee']) => renderToStaticMarkup(createElement(TeeCard, { tee, seller: 'aa11', name: 'Example Seller' }))

describe('TeeBadge', () => {
  it('names the tier, the verified upstream and whose terms apply', () => {
    const sealed = badge({ teeTier: 'sealed', teeUpstreams: ['api.anthropic.com'] }, true)
    expect(sealed).toContain('Sealed (TEE)</span>')
    expect(sealed).toContain('Direct to api.anthropic.com')
    expect(sealed).toMatch(/Lab terms apply: Anthropic receives plaintext/)
    const platform = badge({ teeTier: 'sealed', teeUpstreams: ['openrouter.ai'] })
    expect(platform).toMatch(/OpenRouter terms apply: OpenRouter receives plaintext/)
    expect(platform).not.toContain('Lab terms')
    expect(badge({ teeTier: 'private', teeUpstreams: ['provider.example'] })).toContain('Private (TEE)</span>')
    expect(sealed).not.toMatch(/Full TEE|Partial TEE|genuine model|untouched|stateless|model swap/i)
  })
  it('shows nothing for a TEE in front of an unapproved upstream, or one nobody attested', () => {
    expect(badge({ teeTier: 'none', teeUpstreams: ['relay.example'] }, true)).toBe('')
    expect(badge({}, true)).toBe('')
  })
})

describe('TeeCard', () => {
  it('has three lines and a closed technical proof', () => {
    const card = cardOf({ teeTier: 'private', teeUpstreams: ['provider.example'], teeDisclosures: [], teePlatform: 'confidential-space' })
    expect(card.match(/<li>/g)).toHaveLength(3)
    expect(card).toContain('View technical proof')
    expect(card).not.toMatch(/<details[^>]* open/)
    for (const part of ['Google Confidential Space', 'provider.example', 'aa11']) expect(card).toContain(part)
    expect(cardOf({ teeTier: 'none', teeUpstreams: ['relay.example'] })).toBe('')
  })
})

describe('tiers', () => {
  it('reads requireTee alone as Sealed, never Private', () => {
    expect(effectiveTeeLevel(null)).toBe('none')
    expect(effectiveTeeLevel({ requireTee: true })).toBe('sealed')
    expect(effectiveTeeLevel({ requireTee: true, teeLevel: 'private' })).toBe('private')
    expect(effectiveTeeLevel({ teeLevel: 'sealed' })).toBe('sealed')
  })
  it('takes the best tier and only its own upstreams', () => {
    const offers = [{ teeTier: 'sealed', teeUpstreams: ['api.example.com'] }, { teeTier: 'none', teeUpstreams: ['relay.example'] }, { tee: true }] as NetworkModelOffer[]
    expect(modelTee({ offers, sealedTeeSellers: 1, privateTeeSellers: 0 })).toEqual({ tier: 'sealed', upstreams: ['api.example.com'] })
    expect(modelTee({ offers: offers.slice(1), sealedTeeSellers: 0, privateTeeSellers: 0 })).toEqual({ tier: 'none', upstreams: [] })
    const peer = { teeTier: 'none', teeUpstreams: ['api.example.com', 'relay.example'], services: [
      { service: 'a', teeTier: 'sealed', teeUpstreams: ['api.example.com'] }, { service: 'b', teeTier: 'none', teeUpstreams: ['relay.example'] },
    ] } as unknown as Peer
    expect(peerTee(peer)).toEqual({ teeTier: 'sealed', teeUpstreams: ['api.example.com'] })
    expect(peerTee(peer, 'b').teeTier).toBe('none')
  })
})
