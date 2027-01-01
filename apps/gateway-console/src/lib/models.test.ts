import { describe, expect, it } from 'vitest'
import type { NetworkModel } from '../api/types'
import { formatPricePerMillion } from './format'
import { findModel, priceSummary } from './models'

const model = (id: string, extra: Partial<NetworkModel> = {}): NetworkModel => ({
  id, name: id, aliases: [], type: 'text', tags: [], contextLength: null, capabilities: [], sellers: 1,
  inputUsdPerMillion: { min: 1, max: 1 }, outputUsdPerMillion: { min: 2, max: 2 }, free: false, freeForStakers: false, freeAllowance: false, teeSellers: 0, fullTeeSellers: 0, sealedTeeSellers: 0, privateTeeSellers: 0, verifiedSellers: 0, offers: [], ...extra,
})

const models = [
  model('open-model-a', { name: 'Open Model A', aliases: ['open-model-a-latest'], free: true }),
  model('open-image-model', { type: 'image' }),
  model('open-video-model', { type: 'video' }),
]

describe('network models', () => {
  it('finds a model by id or alias', () => {
    expect(findModel(models, 'Open-Model-A')?.id).toBe('open-model-a')
    expect(findModel(models, 'open-model-a-latest')?.id).toBe('open-model-a')
    expect(findModel(models, 'missing')).toBeNull()
    expect(findModel(undefined, 'open-model-a')).toBeNull()
  })
})

describe('priceSummary', () => {
  it('reads tokens, images and free offers', () => {
    expect(priceSummary({ inputUsdPerMillion: 0.5, outputUsdPerMillion: 2 })).toBe('$0.50 in · $2.00 out /M')
    expect(priceSummary({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 })).toBe('Free')
    expect(priceSummary({ inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 })).toBe('Free')
    const cachedOnly = priceSummary({ inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 1 })
    expect(cachedOnly).not.toContain('Free')
    expect(cachedOnly).toContain(`${formatPricePerMillion(1)} cached input`)
    expect(priceSummary({ inputUsdPerMillion: null, outputUsdPerMillion: null, usdPerImage: { min: 0.003, max: 0.003 } })).toBe('$0.003 per image')
    expect(priceSummary({ inputUsdPerMillion: null, outputUsdPerMillion: null })).toBe('No price advertised')
    expect(priceSummary({ inputUsdPerMillion: 0, outputUsdPerMillion: null })).toBe('$0 in · — out /M')
    expect(priceSummary({ inputUsdPerMillion: null, outputUsdPerMillion: 0 })).toBe('— in · $0 out /M')
    expect(priceSummary({ inputUsdPerMillion: null, outputUsdPerMillion: null, usdPerMillionCharacters: 15 })).toBe(`${formatPricePerMillion(15)} /M characters`)
    expect(priceSummary({ inputUsdPerMillion: null, outputUsdPerMillion: null, usdPerMillionCharacters: 0 })).toBe('Free')
  })
})
