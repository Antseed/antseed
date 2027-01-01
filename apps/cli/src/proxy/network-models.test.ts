import assert from 'node:assert/strict'
import test from 'node:test'
import { buildNetworkServiceOffers, normalizedModelReputationScore, type PeerInfo, type ServiceApiProtocol } from '@antseed/node'
import { teeTierSatisfies, type TeeClassification } from '@antseed/node/tee-status'
import { buildNetworkModels, parseModelTypeFilter, type NetworkModelPeerOffer } from './network-models.js'
import { encodeFreeTierCapabilities } from '@antseed/node/free-tier-program'
import { findAdvertisedServiceOffer, resolvePeerRoutePlan } from './routing.js'
import { parseRetailPrices } from '@antseed/node/retail-prices'

const NOW_MS = 1_700_000_000_000

test('network model offers preserve advertised verifiers without inferring support', () => {
  const providerPricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'gpt-test': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } }
  const teePeer = makePeer({ peerId: 'a'.repeat(40), providers: ['openai'], providerPricing, capabilities: ['verifier.antseed-verifier'] })
  const legacyPeer = makePeer({ peerId: 'b'.repeat(40), providers: ['openai'], providerPricing })
  const peers = [
    teePeer,
    legacyPeer,
  ]
  const [model] = buildNetworkModels(peers, NOW_MS)
  assert.ok(model)
  assert.deepEqual(model.peers.find((peer) => peer.peerId === teePeer.peerId)?.advertisedVerifierIds, ['antseed-verifier'])
  assert.deepEqual(model.peers.find((peer) => peer.peerId === legacyPeer.peerId)?.advertisedVerifierIds, [])
  // A buyer that checks attestations lists the TEE verifier only for sellers that passed.
  const unproven = buildNetworkModels(peers, NOW_MS, { teeScope: () => null })[0]
  assert.deepEqual(unproven?.peers.find((peer) => peer.peerId === teePeer.peerId)?.advertisedVerifierIds, [])
  assert.equal(unproven?.peers.find((peer) => peer.peerId === teePeer.peerId)?.teeScope, undefined)
  const proven = buildNetworkModels(peers, NOW_MS, { teeScope: (peer) => (peer.peerId === teePeer.peerId ? 'seller-node' : null) })[0]
  const provenPeer = proven?.peers.find((peer) => peer.peerId === teePeer.peerId)
  assert.deepEqual(provenPeer?.advertisedVerifierIds, ['antseed-verifier'])
  assert.equal(provenPeer?.teeScope, 'seller-node')
  teePeer.capabilities = []
  assert.deepEqual(buildNetworkModels(peers, NOW_MS)[0]?.peers[0]?.advertisedVerifierIds, [])
})

test('network model offers carry the free-tier program they are served under', () => {
  const sellerWide = { base: { maxRequestsPerAddress: 1000, maxRequestsPerIp: null, windowMs: 86_400_000 }, stakeTiers: [] }
  const allowance = { base: { maxRequestsPerAddress: 200, maxRequestsPerIp: null, windowMs: 86_400_000, stakersOnly: true }, stakeTiers: [{ minPower: 45_000_000, multiplier: 1 }] }
  const capabilities = [...encodeFreeTierCapabilities(sellerWide), ...encodeFreeTierCapabilities(allowance, 'kimi-k3')]
  const providerPricing = {
    openai: {
      defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
      services: { 'kimi-k3': { inputUsdPerMillion: 0.6, outputUsdPerMillion: 2.5 }, 'paid-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, 'free-model': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    },
  }
  const models = buildNetworkModels([makePeer({ peerId: 'c'.repeat(40), providers: ['openai'], providerPricing, capabilities })], NOW_MS)
  const offer = (id: string) => models.find((model) => model.id === id)?.peers[0]
  assert.deepEqual(offer('kimi-k3')?.freeTier, allowance)
  // The seller-wide program covers free models only.
  assert.deepEqual(offer('free-model')?.freeTier, sellerWide)
  assert.equal(offer('paid-model')?.freeTier, undefined)
})

test('network model offers carry the seller\'s last self health check and leave out failing ones', () => {
  const providerPricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'gpt-test': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } }
  const healthy = makePeer({
    peerId: 'a'.repeat(40), providers: ['openai'], providerPricing,
    providerServiceHealth: { openai: { services: { 'gpt-test': { status: 'healthy', checkedAt: NOW_MS - 60_000, source: 'traffic' } } } },
  })
  const failing = makePeer({
    peerId: 'b'.repeat(40), providers: ['openai'], providerPricing,
    providerServiceHealth: { openai: { services: { 'gpt-test': { status: 'failing', reason: 'timeout', consecutiveFailures: 3 } } } },
  })
  const silent = makePeer({ peerId: 'c'.repeat(40), providers: ['openai'], providerPricing })
  const [model] = buildNetworkModels([healthy, failing, silent], NOW_MS)
  assert.deepEqual(model?.peers.map((offer) => offer.peerId).sort(), [healthy.peerId, silent.peerId])
  assert.deepEqual(model?.peers.find((offer) => offer.peerId === healthy.peerId)?.health, { status: 'healthy', checkedAt: NOW_MS - 60_000, source: 'traffic' })
  assert.equal(model?.peers.find((offer) => offer.peerId === silent.peerId)?.health, undefined)
})

test('network model offers carry the performance the seller measured', () => {
  const providerPricing = { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'gpt-test': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } }
  const performance = { requests: 312, successRate: 0.97, firstTokenMsP50: 420, firstTokenMsP90: 1250, tokensPerSecondP50: 78 }
  const seller = makePeer({ peerId: 'a'.repeat(40), providers: ['openai'], providerPricing, providerServicePerformance: { openai: { services: { 'gpt-test': performance } } } })
  assert.deepEqual(buildNetworkModels([seller], NOW_MS)[0]?.peers[0]?.performance, performance)
})

test('paid image and video offers never inherit the seller-wide program, and paid video has no allowance', () => {
  const sellerWide = { base: { maxRequestsPerAddress: 1000, maxRequestsPerIp: null, windowMs: 86_400_000 }, stakeTiers: [] }
  const allowance = { base: { maxRequestsPerAddress: 5, maxRequestsPerIp: null, windowMs: 86_400_000 }, stakeTiers: [] }
  const capabilities = [...encodeFreeTierCapabilities(sellerWide), ...encodeFreeTierCapabilities(allowance, 'paid-video')]
  const images = { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd: 0.01 }] }
  const video = { version: 1 as const, components: [{ unit: 'video_generations' as const, priceUsd: 0.4 }] }
  const peer = makePeer({
    peerId: 'd'.repeat(40),
    providers: ['fal'],
    providerPricing: { fal: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
    providerServiceApiProtocols: { fal: { services: { 'paid-image': ['openai-images'], 'paid-video': ['fal-video'] } } },
    providerServiceUnitBillingModels: { fal: { services: { 'paid-image': { 'openai-images': images }, 'paid-video': { 'fal-video': video } } } },
    capabilities,
  })
  const models = buildNetworkModels([peer], NOW_MS)
  const offer = (id: string) => models.find((model) => model.id === id)?.peers[0]
  assert.ok(offer('paid-image'))
  assert.equal(offer('paid-image')?.freeTier, undefined)
  // Video is paid through one-off channels, so even its own allowance is never honoured.
  assert.ok(offer('paid-video'))
  assert.equal(offer('paid-video')?.freeTier, undefined)
})

function makePeer(overrides: Omit<Partial<PeerInfo>, 'peerId'> & { peerId: string }): PeerInfo {
  return {
    lastSeen: NOW_MS,
    providers: [],
    ...overrides,
    peerId: overrides.peerId as PeerInfo['peerId'],
  }
}

const textSeller = makePeer({
  peerId: 'a'.repeat(40),
  displayName: 'Text Seller',
  onChainReputationScore: 35,
  providerPricing: {
    openai: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      services: {
        'qwen3-coder': { inputUsdPerMillion: 3, outputUsdPerMillion: 9, cachedInputUsdPerMillion: 0.3 },
      },
    },
  },
  providerServiceApiProtocols: {
    openai: { services: { 'qwen3-coder': ['openai-chat-completions'] } },
  },
})

const imageSeller = makePeer({
  peerId: 'b'.repeat(40),
  onChainReputationScore: 75,
  providerPricing: {
    openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
  },
  providerServiceApiProtocols: {
    openai: { services: { 'flux-1-schnell': ['openai-images'] } },
  },
  providerServiceUnitBillingModels: {
    openai: {
      services: {
        'flux-1-schnell': {
          'openai-images': {
            version: 1,
            components: [
              { unit: 'output_images', priceUsd: 0.01, match: { size: '512x512' } },
              { unit: 'output_images', priceUsd: 0.05, match: { size: '1024x1024' } },
            ],
          },
        },
      },
    },
  },
})

// Announces the same text model as textSeller (different id casing) plus an
// image model identified only via capability outputs — no protocol announced.
const mixedSeller = makePeer({
  peerId: 'c'.repeat(40),
  onChainReputationScore: 85,
  providerPricing: {
    'local-llm': { defaults: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 0.7 } },
  },
  providerServiceCapabilities: {
    'local-llm': {
      services: {
        'QWEN3-Coder': { outputs: ['text'] },
        'sdxl-turbo': { outputs: ['image'] },
      },
    },
  },
})

test('parseModelTypeFilter maps query values', () => {
  assert.equal(parseModelTypeFilter(null), 'all')
  assert.equal(parseModelTypeFilter(''), 'all')
  assert.equal(parseModelTypeFilter('images'), 'image')
  assert.equal(parseModelTypeFilter('Image'), 'image')
  assert.equal(parseModelTypeFilter('text'), 'text')
  assert.equal(parseModelTypeFilter('audio'), 'invalid')
  assert.equal(parseModelTypeFilter('speech'), 'speech')
  assert.equal(parseModelTypeFilter('TTS'), 'speech')
})

test('lists speech models with the voices every offer accepts', () => {
  const speechSeller = (peerId: string, voices: string[]): PeerInfo => ({
    peerId,
    lastSeen: NOW_MS,
    providers: ['openai'],
    providerServiceApiProtocols: { openai: { services: { 'tts-kokoro': ['openai-audio-speech'] } } },
    providerServiceCapabilities: { openai: { services: { 'tts-kokoro': { inputs: ['text'], outputs: ['audio'], speech: { voices } } } } },
    providerServiceUnitBillingModels: { openai: { services: { 'tts-kokoro': { 'openai-audio-speech': { version: 1, components: [{ unit: 'input_characters', priceUsd: 0.0000035 }] } } } } },
  } as unknown as PeerInfo)
  const [model] = buildNetworkModels([speechSeller('a'.repeat(40), ['af_sky', 'am_adam']), speechSeller('b'.repeat(40), ['af_sky'])], NOW_MS)
  assert.ok(model)
  assert.equal(model.type, 'speech')
  assert.deepEqual(model.supported_protocols, ['openai-audio-speech'])
  assert.deepEqual(model.voices, ['af_sky'])
  assert.deepEqual(model.peers.map((peer) => peer.capabilities?.speech?.voices), [['af_sky', 'am_adam'], ['af_sky']])
  assert.equal(model.peers[0]!.inputUsdPerMillion, undefined)
})

test('a text model the retail price list names lists its reference price per million tokens', () => {
  const referencePrices = parseRetailPrices({
    data: [
      // Named as a retail list names it: a vendor prefix, another case.
      { id: 'qwen/Qwen3-Coder', pricing: { prompt: '0.000005', completion: '0.000015', input_cache_read: '0.0000005' } },
      { id: 'sdxl-turbo', pricing: { prompt: '0.000001', completion: '0.000002' } },
    ],
  })
  const models = buildNetworkModels([textSeller, imageSeller, mixedSeller], NOW_MS, { referencePrices })
  const qwen = models.find((model) => model.id === 'qwen3-coder')
  assert.deepEqual(qwen?.reference_price, { input_usd_per_million: 5, output_usd_per_million: 15, cached_input_usd_per_million: 0.5 })
  // What sellers charge is untouched: the reference is only something to compare with.
  assert.deepEqual(qwen?.peers.map((peer) => peer.inputUsdPerMillion), [0.5, 3])
  // An image model charges per image, so token prices are no reference for it.
  assert.equal(models.find((model) => model.id === 'sdxl-turbo')?.type, 'image')
  assert.equal(models.find((model) => model.id === 'sdxl-turbo')?.reference_price, undefined)
})

test('a model the price list does not name, or a listing without a price list, has no reference price', () => {
  const referencePrices = parseRetailPrices({ data: [{ id: 'another-model', pricing: { prompt: '0.000001', completion: '0.000002' } }] })
  for (const options of [{ referencePrices }, { referencePrices: null }, {}]) {
    const models = buildNetworkModels([textSeller, imageSeller, mixedSeller], NOW_MS, options)
    assert.ok(models.every((model) => !('reference_price' in model)))
  }
})

test('a reference price lists only the sides the price list has', () => {
  const referencePrices = parseRetailPrices({ data: [{ id: 'qwen3-coder', pricing: { completion: '0.000015' } }] })
  const qwen = buildNetworkModels([textSeller], NOW_MS, { referencePrices }).find((model) => model.id === 'qwen3-coder')
  assert.deepEqual(qwen?.reference_price, { output_usd_per_million: 15 })
})

test('aggregates one entry per model id across peers, case-insensitively', () => {
  const models = buildNetworkModels([textSeller, imageSeller, mixedSeller], NOW_MS)
  assert.deepEqual(models.map((model) => model.id), ['flux-1-schnell', 'qwen3-coder', 'sdxl-turbo'])

  const qwen = models.find((model) => model.id === 'qwen3-coder')
  assert.ok(qwen)
  assert.equal(qwen.type, 'text')
  assert.equal(qwen.object, 'model')
  assert.equal(qwen.owned_by, 'antseed')
  assert.equal(qwen.created, Math.floor(NOW_MS / 1000))
  assert.deepEqual(qwen.aliases, ['qwen3-coder', 'qwen3coder'])
  // The missing cached-price penalty reduces reputation without forcing the
  // stronger peer behind a substantially weaker complete offer.
  assert.deepEqual(qwen.peers.map((peer) => peer.peerId), [mixedSeller.peerId, textSeller.peerId])
  assert.deepEqual(qwen.peers.map((peer) => peer.reputationScore), [85, 35])
  assert.deepEqual(qwen.peers.map((peer) => peer.effectiveReputationScore), [42.5, 35])
  assert.deepEqual(qwen.peers.map((peer) => peer.onChainReputationScore), [85, 35])
  assert.deepEqual(qwen.peers.map((peer) => peer.serviceId), ['QWEN3-Coder', 'qwen3-coder'])
})

test('sorts by the buyer trust score, falling back to the seller-reported score', () => {
  const reputationOnlySeller = makePeer({
    peerId: 'f'.repeat(40),
    reputationScore: 95,
    providerServiceApiProtocols: {
      openai: { services: { 'qwen3-coder': ['openai-chat-completions'] } },
    },
  })

  const models = buildNetworkModels([mixedSeller, reputationOnlySeller], NOW_MS)
  const qwen = models.find((model) => model.id === 'QWEN3-Coder')
  assert.ok(qwen)
  assert.deepEqual(qwen.peers.map((peer) => peer.peerId), [reputationOnlySeller.peerId, mixedSeller.peerId])
  assert.deepEqual(qwen.peers.map((peer) => peer.reputationScore), [95, 85])
  assert.deepEqual(qwen.peers.map((peer) => peer.onChainReputationScore), [null, 85])
})

test('the buyer trust score wins over a seller-reported score', () => {
  const boastful = makePeer({
    peerId: 'e'.repeat(40),
    reputationScore: 100,
    onChainReputationScore: 12,
    trust: { score: 12, history: null, usage: null, power: null, identity: { score: 12, kind: 'domain', claim: 'example.com' }, freeModels: null, washFlagged: null },
    providerServiceApiProtocols: {
      openai: { services: { 'qwen3-coder': ['openai-chat-completions'] } },
    },
  })

  const models = buildNetworkModels([boastful, mixedSeller], NOW_MS)
  const qwen = models.find((model) => model.aliases.includes('qwen3-coder'))
  assert.ok(qwen)
  assert.deepEqual(qwen.peers.map((peer) => peer.peerId), [mixedSeller.peerId, boastful.peerId])
  assert.deepEqual(qwen.peers.map((peer) => peer.reputationScore), [85, 12])
  assert.deepEqual(qwen.peers.map((peer) => peer.onChainReputationScore), [85, 12])
})

test('sorts /models peers with the configured Price + Trust preferences', () => {
  const cobaltRelay = makePeer({
    peerId: '1'.repeat(40),
    onChainReputationScore: 99,
    providerPricing: {
      openai: {
        defaults: { inputUsdPerMillion: 1.88, outputUsdPerMillion: 9.38 },
      },
    },
    providerServiceApiProtocols: {
      openai: { services: { 'kimi-k3': ['openai-chat-completions'] } },
    },
  })
  const emberRoute = makePeer({
    peerId: '2'.repeat(40),
    onChainReputationScore: 96,
    providerPricing: {
      openai: {
        defaults: { inputUsdPerMillion: 0.9, outputUsdPerMillion: 2.7 },
      },
    },
    providerServiceApiProtocols: {
      openai: { services: { 'Kimi K3': ['openai-chat-completions'] } },
    },
  })

  const [model] = buildNetworkModels([cobaltRelay, emberRoute], NOW_MS, {
    routingPreferences: {
      preferFreePeers: false,
      maxInputUsdPerMillion: 25,
      minTrustScore: 60,
      allowedPeerIds: [],
      blockedPeerIds: [],
    },
  })

  assert.deepEqual(model?.peers.map((peer) => peer.peerId), [emberRoute.peerId, cobaltRelay.peerId])
})

test('configured /models sorting puts cooling peers after healthy routes', () => {
  const cooling = makePeer({
    peerId: '3'.repeat(40),
    onChainReputationScore: 99,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
    providerServiceApiProtocols: {
      openai: { services: { 'health-model': ['openai-chat-completions'] } },
    },
  })
  const healthy = makePeer({
    peerId: '4'.repeat(40),
    onChainReputationScore: 70,
    providerPricing: { openai: { defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 } } },
    providerServiceApiProtocols: {
      openai: { services: { 'health-model': ['openai-chat-completions'] } },
    },
  })

  const [model] = buildNetworkModels([cooling, healthy], NOW_MS, {
    routingPreferences: {
      preferFreePeers: false,
      maxInputUsdPerMillion: 25,
      minTrustScore: 60,
      allowedPeerIds: [],
      blockedPeerIds: [],
    },
    peerHealth: new Map([[cooling.peerId, { cooldownUntil: NOW_MS + 30_000, failureStreak: 3 }]]),
  })

  assert.deepEqual(model?.peers.map((peer) => peer.peerId), [healthy.peerId, cooling.peerId])
})

test('returns null reputation and sorts unknown scores last', () => {
  const unknownSeller = makePeer({
    peerId: '0'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'qwen3-coder': ['openai-chat-completions'] } },
    },
  })

  const models = buildNetworkModels([unknownSeller, textSeller], NOW_MS)
  const qwen = models.find((model) => model.id === 'qwen3-coder')
  assert.ok(qwen)
  assert.deepEqual(qwen.peers.map((peer) => peer.peerId), [textSeller.peerId, unknownSeller.peerId])
  assert.deepEqual(qwen.peers.map((peer) => peer.reputationScore), [35, null])
})

test('never re-scores from raw on-chain stats; the node-assigned score is authoritative', () => {
  // Raw signals without a node-assigned score stay unscored in the catalog:
  // scoring happens once, in the node, not in every consumer.
  const peer = makePeer({
    peerId: '9'.repeat(40),
    providers: ['claude-oauth'],
    providerServiceApiProtocols: {
      'claude-oauth': { services: { 'claude-opus-4-6': ['anthropic-messages'] } },
    },
    onChainChannelCount: 20,
    onChainGhostCount: 0,
    onChainTotalVolumeUsdcMicros: 100_000_000,
    onChainUsageEpoch: 22,
    onChainUsageShareBps: 5_000,
    onChainPoolPowerShareBps: 5_000,
    onChainWashFlagged: false,
  })

  const [model] = buildNetworkModels([peer], NOW_MS)
  const [offer] = model?.peers ?? []
  assert.ok(offer)
  assert.equal(offer.onChainReputationScore, null)
  assert.equal(offer.reputationScore, null)
  assert.equal(offer.effectiveReputationScore, null)
})

test('cached-input pricing penalty can change a close reputation ranking', () => {
  const priced = makePeer({
    peerId: '1'.repeat(40),
    onChainReputationScore: 75,
    providerPricing: {
      openai: {
        defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
        services: {
          'cache-model': { inputUsdPerMillion: 2, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.2 },
        },
      },
    },
    providerServiceApiProtocols: {
      openai: { services: { 'cache-model': ['openai-chat-completions'] } },
    },
  })
  const unpriced = makePeer({
    peerId: '2'.repeat(40),
    onChainReputationScore: 90,
    providerPricing: {
      openai: {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        services: { 'cache-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
      },
    },
    providerServiceApiProtocols: {
      openai: { services: { 'cache-model': ['openai-chat-completions'] } },
    },
  })

  const model = buildNetworkModels([unpriced, priced], NOW_MS)[0]
  assert.deepEqual(model?.peers.map((peer) => peer.peerId), [priced.peerId, unpriced.peerId])
  assert.deepEqual(model?.peers.map((peer) => peer.reputationScore), [75, 90])
  assert.ok((model?.peers[0]?.effectiveReputationScore ?? 0) > (model?.peers[1]?.effectiveReputationScore ?? 0))
})

test('cached-input penalty applies to the fractional trust score as-is', () => {
  const flash = makePeer({
    peerId: '3'.repeat(40),
    onChainReputationScore: 99.93,
    providerServiceApiProtocols: {
      'claude-oauth': { services: { 'claude-opus-4-6': ['anthropic-messages'] } },
    },
  })
  const venice = makePeer({
    peerId: '4'.repeat(40),
    onChainReputationScore: 90.31,
    providerPricing: {
      'claude-oauth': {
        defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
        services: {
          'opus-4.6': { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 },
        },
      },
    },
    providerServiceApiProtocols: {
      'claude-oauth': { services: { 'opus-4.6': ['anthropic-messages'] } },
    },
  })

  const model = buildNetworkModels([flash, venice], NOW_MS)[0]
  assert.deepEqual(model?.peers.map((peer) => peer.peerId), [venice.peerId, flash.peerId])
  assert.equal(model?.peers[0]?.effectiveReputationScore, 90.31)
  assert.ok(Math.abs((model?.peers[1]?.effectiveReputationScore ?? 0) - 49.965) < 1e-9)
})

test('cached-input pricing penalty does not bury a substantially stronger peer', () => {
  const priced = makePeer({
    peerId: '5'.repeat(40),
    onChainReputationScore: 20,
    providerPricing: {
      openai: {
        defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
        services: {
          'cache-model': { inputUsdPerMillion: 2, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.2 },
        },
      },
    },
    providerServiceApiProtocols: {
      openai: { services: { 'cache-model': ['openai-chat-completions'] } },
    },
  })
  const unpriced = makePeer({
    peerId: '6'.repeat(40),
    onChainReputationScore: 100,
    providerServiceApiProtocols: {
      openai: { services: { 'cache-model': ['openai-chat-completions'] } },
    },
  })

  const model = buildNetworkModels([priced, unpriced], NOW_MS)[0]
  assert.deepEqual(model?.peers.map((peer) => peer.peerId), [unpriced.peerId, priced.peerId])
  assert.ok((model?.peers[0]?.effectiveReputationScore ?? 0) > (model?.peers[1]?.effectiveReputationScore ?? 0))
})

test('keeps reputation ordering when no offer reports cached-input pricing', () => {
  const lower = makePeer({
    peerId: '3'.repeat(40),
    onChainReputationScore: 20,
    providerServiceApiProtocols: {
      openai: { services: { 'no-cache-model': ['openai-chat-completions'] } },
    },
  })
  const higher = makePeer({
    peerId: '4'.repeat(40),
    onChainReputationScore: 100,
    providerServiceApiProtocols: {
      openai: { services: { 'no-cache-model': ['openai-chat-completions'] } },
    },
  })

  const model = buildNetworkModels([lower, higher], NOW_MS)[0]
  assert.deepEqual(model?.peers.map((peer) => peer.peerId), [higher.peerId, lower.peerId])
  assert.deepEqual(
    model?.peers.map((peer) => peer.effectiveReputationScore),
    [normalizedModelReputationScore(higher), normalizedModelReputationScore(lower)],
  )
})

test('a live DIFF verdict cuts the service reputation to 10% even without cached-input pricing', () => {
  const pricing = (services: string[]) => ({
    openai: {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      services: Object.fromEntries(services.map((service) => [service, { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }])),
    },
  })
  const flagged = makePeer({
    peerId: '7'.repeat(40),
    onChainReputationScore: 90,
    onChainDiffServices: ['diff-model'],
    onChainVerificationFetchedAt: NOW_MS - 60_000,
    providerPricing: pricing(['diff-model', 'other-model']),
  })
  const clean = makePeer({
    peerId: '8'.repeat(40),
    onChainReputationScore: 40,
    providerPricing: pricing(['diff-model']),
  })

  const models = buildNetworkModels([flagged, clean], NOW_MS)
  const diffModel = models.find((model) => model.id === 'diff-model')
  assert.deepEqual(diffModel?.peers.map((peer) => peer.peerId), [clean.peerId, flagged.peerId])
  assert.ok(Math.abs((diffModel?.peers[1]?.effectiveReputationScore ?? 0) - 9) < 1e-9)
  // The raw score is unchanged; only the effective one is cut.
  assert.equal(diffModel?.peers[1]?.reputationScore, 90)
  // Per service: the seller's other service keeps its full reputation.
  assert.equal(models.find((model) => model.id === 'other-model')?.peers[0]?.effectiveReputationScore, 90)
  // A DIFF list from a read 15 minutes old or more (the contract has been unreadable since) no longer cuts.
  const stale = buildNetworkModels([flagged, clean], NOW_MS + 15 * 60_000)
  assert.equal(stale.find((model) => model.id === 'diff-model')?.peers.find((peer) => peer.peerId === flagged.peerId)?.effectiveReputationScore, 90)
})

test('a live DIFF verdict compounds with the missing cached-input penalty', () => {
  const flagged = makePeer({
    peerId: '9'.repeat(40),
    onChainReputationScore: 100,
    onChainDiffServices: ['cache-model'],
    onChainVerificationFetchedAt: NOW_MS - 60_000,
    providerPricing: {
      openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'cache-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
    },
  })
  const cached = makePeer({
    peerId: 'a'.repeat(40),
    onChainReputationScore: 50,
    providerPricing: {
      openai: { defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 }, services: { 'cache-model': { inputUsdPerMillion: 2, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.2 } } },
    },
  })

  const model = buildNetworkModels([flagged, cached], NOW_MS)[0]
  const offer = model?.peers.find((peer) => peer.peerId === flagged.peerId)
  assert.ok(Math.abs((offer?.effectiveReputationScore ?? 0) - 5) < 1e-9)
})

test('merges conservative family aliases while preserving advertised service ids', () => {
  const branded = makePeer({
    peerId: 'd'.repeat(40),
    providerServiceApiProtocols: {
      anthropic: { services: { 'claude-opus-5': ['anthropic-messages'] } },
    },
  })
  const unbranded = makePeer({
    peerId: 'e'.repeat(40),
    providerServiceApiProtocols: {
      anthropic: { services: { 'Opus 5': ['anthropic-messages'] } },
    },
  })

  const models = buildNetworkModels([branded, unbranded], NOW_MS)

  assert.equal(models.length, 1)
  assert.equal(models[0]?.id, 'claude-opus-5')
  assert.deepEqual(models[0]?.aliases, ['claude-opus-5', 'opus-5', 'opus5'])
  assert.deepEqual(models[0]?.peers.map((peer) => peer.serviceId), ['claude-opus-5', 'Opus 5'])
})

test('merges Fable aliases and the coding-only service variant', () => {
  const branded = makePeer({
    peerId: 'a'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'claude-fable-5': ['openai-chat-completions'] } },
    },
  })
  const unbranded = makePeer({
    peerId: 'b'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'fable-5': ['openai-chat-completions'] } },
    },
  })
  const codingOnly = makePeer({
    peerId: 'c'.repeat(40),
    providerServiceApiProtocols: {
      'claude-oauth': { services: { 'fable-5-coding-only': ['anthropic-messages'] } },
    },
  })

  const models = buildNetworkModels([branded, unbranded, codingOnly], NOW_MS)

  assert.equal(models.length, 1)
  assert.equal(models[0]?.id, 'claude-fable-5')
  assert.deepEqual(models[0]?.aliases, [
    'claude-fable-5',
    'fable-5',
    'fable-5-coding-only',
    'fable5',
  ])
  assert.deepEqual(models[0]?.supported_protocols, ['anthropic-messages', 'openai-chat-completions'])
  assert.deepEqual(models[0]?.peers.map((peer) => peer.serviceId), [
    'claude-fable-5',
    'fable-5',
    'fable-5-coding-only',
  ])
})

test('merges Claude coding-only aliases and displays decimal versions', () => {
  const base = makePeer({
    peerId: '7'.repeat(40),
    providerServiceApiProtocols: {
      anthropic: { services: { 'claude-opus-4.8': ['anthropic-messages'] } },
    },
  })
  const codingOnly = makePeer({
    peerId: '8'.repeat(40),
    providerServiceApiProtocols: {
      'claude-oauth': { services: { 'opus-4.8-coding-only': ['anthropic-messages'] } },
    },
  })

  const models = buildNetworkModels([base, codingOnly], NOW_MS)
  assert.equal(models.length, 1)
  assert.equal(models[0]?.name, 'Claude Opus 4.8')
  assert.deepEqual(models[0]?.peers.map((peer) => peer.serviceId), ['claude-opus-4.8', 'opus-4.8-coding-only'])
})

test('merges compact numeric versions and flattened vendor prefixes', () => {
  const dotted = makePeer({
    peerId: '1'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'gpt-5.6-sol': ['openai-responses'] } },
    },
  })
  const compact = makePeer({
    peerId: '2'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'gpt-56-sol': ['openai-responses'] } },
    },
  })
  const vendorPrefixed = makePeer({
    peerId: '3'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'openai-gpt-56-sol': ['openai-responses'] } },
    },
  })

  const models = buildNetworkModels([dotted, compact, vendorPrefixed], NOW_MS)

  assert.equal(models.length, 1)
  assert.equal(models[0]?.id, 'gpt-5.6-sol')
  assert.equal(models[0]?.name, 'GPT 5.6 Sol')
  assert.deepEqual(models[0]?.aliases, ['gpt-5.6-sol', 'gpt-56-sol', 'gpt56sol', 'openai-gpt-56-sol'])
  assert.deepEqual(models[0]?.peers.map((peer) => peer.serviceId), [
    'gpt-5.6-sol',
    'gpt-56-sol',
    'openai-gpt-56-sol',
  ])
})

test('uses preferred MiniMax decimal display names across aliases', () => {
  const dotted = makePeer({
    peerId: '4'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'minimax-m2.5': ['openai-chat-completions'] } },
    },
  })
  const separated = makePeer({
    peerId: '5'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'minimax-m2-5': ['openai-chat-completions'] } },
    },
  })
  const compact = makePeer({
    peerId: '6'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'minimax-m25': ['openai-chat-completions'] } },
    },
  })

  const models = buildNetworkModels([dotted, separated, compact], NOW_MS)
  assert.equal(models.length, 1)
  assert.equal(models[0]?.name, 'MiniMax M2.5')
})

test('keeps only the lowest-priced duplicate text offer from one peer', () => {
  const peer = makePeer({
    peerId: '8'.repeat(40),
    providerPricing: {
      openai: {
        defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
        services: {
          'gpt-5.6-sol': { inputUsdPerMillion: 4, outputUsdPerMillion: 8 },
          'gpt-56-sol': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        },
      },
    },
    providerServiceApiProtocols: {
      openai: {
        services: {
          'gpt-5.6-sol': ['openai-responses'],
          'gpt-56-sol': ['openai-responses'],
        },
      },
    },
  })

  const model = buildNetworkModels([peer], NOW_MS)[0]
  assert.ok(model)
  assert.equal(model.peers.length, 1)
  assert.equal(model.peers[0]?.serviceId, 'gpt-56-sol')
  assert.equal(model.peers[0]?.inputUsdPerMillion, 1)
  assert.equal(model.peers[0]?.outputUsdPerMillion, 2)
  assert.deepEqual(model.aliases, ['gpt-5.6-sol', 'gpt-56-sol', 'gpt56sol'])
})

test('keeps only the cheapest canonical offer across providers for one peer', () => {
  const peer = makePeer({
    peerId: 'a'.repeat(40),
    providers: ['anthropic', 'claude-oauth', 'openai'],
    providerPricing: {
      anthropic: {
        defaults: { inputUsdPerMillion: 18, outputUsdPerMillion: 9 },
        services: { 'claude-opus-4.8': { inputUsdPerMillion: 18, outputUsdPerMillion: 9 } },
      },
      'claude-oauth': {
        defaults: { inputUsdPerMillion: 2.25, outputUsdPerMillion: 11.25 },
        services: { 'opus-4.8-coding-only': { inputUsdPerMillion: 2.25, outputUsdPerMillion: 11.25 } },
      },
      openai: {
        defaults: { inputUsdPerMillion: 0.35, outputUsdPerMillion: 0.95 },
        services: { 'claude-opus-4-8': { inputUsdPerMillion: 0.35, outputUsdPerMillion: 0.95 } },
      },
    },
    providerServiceApiProtocols: {
      anthropic: { services: { 'claude-opus-4.8': ['anthropic-messages'] } },
      'claude-oauth': { services: { 'opus-4.8-coding-only': ['anthropic-messages'] } },
      openai: { services: { 'claude-opus-4-8': ['openai-chat-completions'] } },
    },
  })

  const model = buildNetworkModels([peer], NOW_MS)[0]
  assert.ok(model)
  assert.equal(model.peers.length, 1)
  assert.equal(model.peers[0]?.provider, 'openai')
  assert.equal(model.peers[0]?.serviceId, 'claude-opus-4-8')
  assert.equal(model.peers[0]?.inputUsdPerMillion, 0.35)
  assert.deepEqual(model.aliases, [
    'claude-opus-4-8',
    'claude-opus-4.8',
    'opus-4.8-coding-only',
    'opus48',
  ])
})

test('lists the cheapest offer of a peer, and inside it the cheapest one of each stronger proven TEE tier', () => {
  const price = (usd: number) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd })
  const providers = ['relay', 'lab', 'lab-dear', 'enclave']
  const peer = makePeer({
    peerId: 'a'.repeat(40), providers, capabilities: ['verifier.antseed-verifier'],
    providerPricing: Object.fromEntries(providers.map((provider, index) => [provider, { defaults: price(index + 1) }])),
    providerServiceApiProtocols: Object.fromEntries(providers.map((provider) => [provider, { services: { [provider === 'relay' ? 'glm-5-3' : 'glm-5.3']: ['openai-chat-completions' as const] } }])),
  })
  type Tier = 'none' | 'sealed' | 'private'
  const listed = (tiers: Record<string, Tier>, options: Parameters<typeof buildNetworkModels>[2] = {}) => {
    const offers = buildNetworkServiceOffers([peer]).filter((offer) => offer.provider in tiers)
    const models = buildNetworkModels([peer], NOW_MS, {
      offers, teeScope: () => 'seller-node',
      teeClassification: (_peer, offer) => ({ tier: tiers[offer.provider]!, upstreamHosts: [`${offer.provider}.example`], disclosures: [] }) as unknown as TeeClassification,
      ...options,
    })
    assert.equal(models.length, 1)
    assert.ok(models[0]!.aliases.includes('glm-5.3'))
    assert.equal(models[0]!.peers.length, 1, 'a seller is listed once')
    assert.equal(models[0]!.capability_coverage.total_offers, 1)
    const chain: NetworkModelPeerOffer[] = []
    for (let offer: NetworkModelPeerOffer | undefined = models[0]!.peers[0]; offer; offer = offer.teeOffer) chain.push(offer)
    return chain
      .map((entry) => [entry.provider, entry.serviceId, entry.inputUsdPerMillion, entry.teeTier, entry.teeUpstreams])
  }
  const relay = (tier: Tier) => ['relay', 'glm-5-3', 1, tier, ['relay.example']]
  assert.deepEqual(listed({ relay: 'none', lab: 'sealed', 'lab-dear': 'sealed' }), [relay('none'), ['lab', 'glm-5.3', 2, 'sealed', ['lab.example']]])
  assert.deepEqual(listed({ relay: 'none', lab: 'sealed', enclave: 'private' }), [relay('none'), ['lab', 'glm-5.3', 2, 'sealed', ['lab.example']], ['enclave', 'glm-5.3', 4, 'private', ['enclave.example']]])
  // A Sealed offer dearer than the Private one is where no request goes.
  assert.deepEqual(listed({ relay: 'none', lab: 'private', 'lab-dear': 'sealed' }), [relay('none'), ['lab', 'glm-5.3', 2, 'private', ['lab.example']]])
  assert.deepEqual(listed({ relay: 'sealed', lab: 'none', enclave: 'private' }), [relay('sealed'), ['enclave', 'glm-5.3', 4, 'private', ['enclave.example']]])
  assert.deepEqual(listed({ relay: 'sealed', lab: 'sealed' }), [relay('sealed')])
  // What a request for the tier could not be routed to is not named, the next one down is.
  assert.deepEqual(listed({ relay: 'none', lab: 'sealed', enclave: 'private' }, { teeOfferRoutable: (_offer, tier) => tier !== 'private' }),
    [relay('none'), ['lab', 'glm-5.3', 2, 'sealed', ['lab.example']]])
  // Nothing is proven of the seller, or nobody asks: the cheapest alone.
  assert.deepEqual(listed({ relay: 'none', lab: 'sealed' }, { teeScope: () => null }), [['relay', 'glm-5-3', 1, undefined, undefined]])
  assert.deepEqual(listed({ relay: 'none', lab: 'sealed' }, { teeClassification: undefined }), [['relay', 'glm-5-3', 1, undefined, undefined]])
})

test('a stronger TEE offer is named only where a request for the listed model reaches it, so no coding-only one beside an unrestricted one', () => {
  const tiers = { relay: 'none', coder: 'private', enclave: 'private' } as const
  const names = { relay: 'claude-opus-4.8', coder: 'opus-4.8-coding-only', enclave: 'claude-opus-4-8' } as const
  const read = (...providers: Array<keyof typeof tiers>) => {
    const peer = makePeer({
      peerId: 'a'.repeat(40), providers, capabilities: ['verifier.antseed-verifier'],
      providerPricing: Object.fromEntries(providers.map((provider, index) => [provider, { defaults: { inputUsdPerMillion: index, outputUsdPerMillion: index } }])),
      providerServiceApiProtocols: Object.fromEntries(providers.map((provider) => [provider, { services: { [names[provider]]: ['openai-chat-completions' as const] } }])),
    })
    const [model] = buildNetworkModels([peer], NOW_MS, {
      teeScope: () => 'seller-node',
      teeClassification: (_peer, offer) => ({ tier: tiers[offer.provider as keyof typeof tiers], upstreamHosts: [], disclosures: [] }) as unknown as TeeClassification,
    })
    const sent = resolvePeerRoutePlan(peer, 'openai-chat-completions', model!.id, null, {
      teeEligible: (_peer, offer) => teeTierSatisfies(tiers[offer.provider as keyof typeof tiers], 'private'),
    })
    return { id: model!.id, listed: model!.peers[0]!.teeOffer?.serviceId, sent: sent && tiers[sent.provider as keyof typeof tiers] === 'private' ? sent.serviceId : undefined }
  }
  assert.deepEqual(read('relay', 'coder'), { id: 'claude-opus-4.8', listed: undefined, sent: undefined })
  assert.deepEqual(read('relay', 'coder', 'enclave'), { id: 'claude-opus-4.8', listed: 'claude-opus-4-8', sent: 'claude-opus-4-8' })
})

test('a stronger TEE offer of another type is not named beside a text one, nor the other way round', () => {
  const read = (relay: 'openai-chat-completions' | 'openai-images', enclave: 'openai-chat-completions' | 'openai-images') => {
    const peer = makePeer({
      peerId: 'a'.repeat(40), providers: ['relay', 'enclave'], capabilities: ['verifier.antseed-verifier'],
      providerPricing: { relay: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } }, enclave: { defaults: { inputUsdPerMillion: 4, outputUsdPerMillion: 4 } } },
      providerServiceApiProtocols: { relay: { services: { 'open-model': [relay] } }, enclave: { services: { 'open-model': [enclave] } } },
    })
    const [model] = buildNetworkModels([peer], NOW_MS, {
      teeScope: () => 'seller-node',
      teeClassification: (_peer, offer) => ({ tier: offer.provider === 'enclave' ? 'private' : 'none', upstreamHosts: [], disclosures: [] }) as unknown as TeeClassification,
    })
    return model!.peers.map((offer) => [offer.provider, offer.teeOffer?.provider])
  }
  assert.deepEqual(read('openai-chat-completions', 'openai-chat-completions'), [['relay', 'enclave']])
  for (const [own, other] of [read('openai-chat-completions', 'openai-images')[0]!, read('openai-images', 'openai-chat-completions')[0]!]) {
    assert.ok(own)
    assert.equal(other, undefined)
  }
})

test('a stronger TEE offer is scored against the other offers of its tier, as in a list of that tier', () => {
  const peer = makePeer({
    peerId: 'a'.repeat(40), providers: ['relay', 'enclave'], capabilities: ['verifier.antseed-verifier'], onChainReputationScore: 80,
    providerPricing: {
      relay: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1 } },
      enclave: { defaults: { inputUsdPerMillion: 4, outputUsdPerMillion: 4 } },
    },
    providerServiceApiProtocols: Object.fromEntries(['relay', 'enclave'].map((provider) => [provider, { services: { 'open-model': ['openai-chat-completions' as const] } }])),
  })
  const list = (options: Parameters<typeof buildNetworkModels>[2] = {}) => buildNetworkModels([peer], NOW_MS, {
    teeScope: () => 'seller-node',
    teeClassification: (_peer, offer) => ({ tier: offer.provider === 'enclave' ? 'private' : 'none', upstreamHosts: [], disclosures: [] }) as unknown as TeeClassification,
    ...options,
  })[0]!.peers[0]!
  const alone = list({ offerFilter: (offer) => offer.provider === 'enclave' })
  assert.equal(alone.provider, 'enclave')
  assert.equal(typeof alone.effectiveReputationScore, 'number')
  assert.equal(list().teeOffer!.effectiveReputationScore, alone.effectiveReputationScore)
})

test('a seller\'s stronger TEE offer of another type than the merged model is not named, whichever seller comes first', async (t) => {
  const seller = (id: string, protocol: 'openai-chat-completions' | 'openai-images' | 'openai-audio-speech') => makePeer({
    peerId: id.repeat(40), providers: ['a-relay', 'enclave'], capabilities: ['verifier.antseed-verifier'],
    providerPricing: { 'a-relay': { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } }, enclave: { defaults: { inputUsdPerMillion: 4, outputUsdPerMillion: 4 } } },
    providerServiceApiProtocols: Object.fromEntries(['a-relay', 'enclave'].map((provider) => [provider, { services: { 'open-model': [protocol] } }])),
  })
  const text = seller('a', 'openai-chat-completions')
  for (const protocol of ['openai-images', 'openai-audio-speech'] as const) {
    for (const peers of [[text, seller('b', protocol)], [seller('b', protocol), text]]) await t.test(`${protocol}, ${peers[0] === text ? 'text' : 'the other'} first`, () => {
      const models = buildNetworkModels(peers, NOW_MS, {
        teeScope: () => 'seller-node',
        teeClassification: (_peer, offer) => ({ tier: offer.provider === 'enclave' ? 'private' : 'none', upstreamHosts: [], disclosures: [] }) as unknown as TeeClassification,
      })
      assert.deepEqual(models.map((model) => model.type), ['text'])
      const nested = Object.fromEntries(models[0]!.peers.map((offer) => [offer.peerId[0], offer.teeOffer?.provider]))
      assert.deepEqual(nested, { a: 'enclave' })
    })
  }
})

test('a stronger TEE offer is scored against offers of its tier that are not themselves listed', async (t) => {
  const tiers = { relay: 'none', lab: 'sealed', enclave: 'private' } as const
  type Provider = keyof typeof tiers
  /** `caching` names the providers of the second seller that quote a cached input price. */
  const read = (caching: Provider[]) => {
    const seller = (id: string, providers: Provider[], quotes: Provider[]) => makePeer({
      peerId: id.repeat(40), providers, capabilities: ['verifier.antseed-verifier'], onChainReputationScore: 80,
      providerPricing: Object.fromEntries(providers.map((provider) => {
        const usd = Object.keys(tiers).indexOf(provider) + 1
        return [provider, { defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd, ...(quotes.includes(provider) ? { cachedInputUsdPerMillion: 0.1 } : {}) } }]
      })),
      providerServiceApiProtocols: Object.fromEntries(providers.map((provider) => [provider, { services: { 'open-model': ['openai-chat-completions' as const] } }])),
    })
    const list = (options: Parameters<typeof buildNetworkModels>[2] = {}) => buildNetworkModels([seller('a', ['relay', 'lab'], []), seller('b', ['relay', 'lab', 'enclave'], caching)], NOW_MS, {
      teeScope: () => 'seller-node',
      teeClassification: (_peer, offer) => ({ tier: tiers[offer.provider as Provider], upstreamHosts: [], disclosures: [] }) as unknown as TeeClassification,
      ...options,
    })[0]!.peers.find((offer) => offer.peerId.startsWith('a'))!
    const nested = list().teeOffer!
    const alone = list({ offerFilter: (offer) => offer.provider !== 'relay' })
    assert.deepEqual([nested.provider, alone.provider], ['lab', 'lab'])
    assert.equal(nested.effectiveReputationScore, alone.effectiveReputationScore)
    return nested.effectiveReputationScore!
  }
  const scores: number[] = []
  for (const provider of ['lab', 'enclave'] as const) await t.test(`cached input quoted by ${provider}`, () => { scores.push(read([provider])) })
  assert.ok(scores[0]! < scores[1]!)
})

test('keeps only the lowest-priced duplicate image offer from one peer', () => {
  const peer = makePeer({
    peerId: '9'.repeat(40),
    providerServiceApiProtocols: {
      openai: {
        services: {
          'flux-1-schnell': ['openai-images'],
          'flux1-schnell': ['openai-images'],
        },
      },
    },
    providerServiceUnitBillingModels: {
      openai: {
        services: {
          'flux-1-schnell': {
            'openai-images': {
              version: 1,
              components: [{ unit: 'output_images', priceUsd: 0.04 }],
            },
          },
          'flux1-schnell': {
            'openai-images': {
              version: 1,
              components: [{ unit: 'output_images', priceUsd: 0.01 }],
            },
          },
        },
      },
    },
  })

  const model = buildNetworkModels([peer], NOW_MS)[0]
  assert.ok(model)
  assert.equal(model.peers.length, 1)
  assert.equal(model.peers[0]?.serviceId, 'flux1-schnell')
  assert.equal(model.peers[0]?.minImageUsdPerImage, 0.01)
})

test('prefers a known duplicate price over an unknown price', () => {
  const peer = makePeer({
    peerId: '0'.repeat(40),
    providerServiceApiProtocols: {
      openai: {
        services: {
          'flux-1-schnell': ['openai-images'],
          'flux1-schnell': ['openai-images'],
        },
      },
    },
    providerServiceUnitBillingModels: {
      openai: {
        services: {
          'flux1-schnell': {
            'openai-images': {
              version: 1,
              components: [{ unit: 'output_images', priceUsd: 0.02 }],
            },
          },
        },
      },
    },
  })

  const model = buildNetworkModels([peer], NOW_MS)[0]
  assert.equal(model?.peers[0]?.serviceId, 'flux1-schnell')
})

test('service pricing overrides provider defaults', () => {
  const models = buildNetworkModels([textSeller], NOW_MS)
  const offer = models[0]?.peers[0]
  assert.ok(offer)
  assert.equal(offer.inputUsdPerMillion, 3)
  assert.equal(offer.outputUsdPerMillion, 9)
  assert.equal(offer.cachedInputUsdPerMillion, 0.3)
  assert.equal(offer.displayName, 'Text Seller')
})

test('exposes peer capabilities and conservative model-level guarantees', () => {
  const first = makePeer({
    peerId: '4'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'gpt-capable': ['openai-responses'] } },
    },
    providerServiceCapabilities: {
      openai: {
        services: {
          'gpt-capable': {
            contextWindow: 200_000,
            maxOutputTokens: 64_000,
            inputs: ['text', 'image'],
            outputs: ['text'],
            reasoning: true,
            toolUse: true,
            structuredOutput: true,
            supportedParameters: ['temperature', 'tools', 'response_format'],
          },
        },
      },
    },
    providerServiceCategories: {
      openai: { services: { 'gpt-capable': ['chat', 'reasoning'] } },
    },
  })
  const second = makePeer({
    peerId: '5'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'gpt-capable': ['openai-chat-completions'] } },
    },
    providerServiceCapabilities: {
      openai: {
        services: {
          'gpt-capable': {
            contextWindow: 128_000,
            maxOutputTokens: 32_000,
            inputs: ['text'],
            outputs: ['text'],
            reasoning: false,
            toolUse: true,
            structuredOutput: false,
            supportedParameters: ['tools', 'top_p', 'temperature'],
          },
        },
      },
    },
  })

  const model = buildNetworkModels([first, second], NOW_MS)[0]
  assert.ok(model)
  assert.deepEqual(model.supported_protocols, ['openai-chat-completions', 'openai-responses'])
  assert.equal(model.context_length, 128_000)
  assert.equal(model.max_output_tokens, 32_000)
  assert.deepEqual(model.architecture, {
    input_modalities: ['text'],
    output_modalities: ['text'],
  })
  assert.deepEqual(model.capabilities, {
    reasoning: false,
    tool_use: true,
    structured_output: false,
  })
  assert.deepEqual(model.supported_parameters, ['temperature', 'tools'])
  assert.deepEqual(model.capability_coverage, {
    total_offers: 2,
    context_length: 2,
    max_output_tokens: 2,
    input_modalities: 2,
    output_modalities: 2,
    reasoning: 2,
    tool_use: 2,
    structured_output: 2,
    supported_parameters: 2,
  })
  assert.equal(model.peers[0]?.protocol, 'openai-responses')
  assert.deepEqual(model.peers[0]?.categories, ['chat', 'reasoning'])
  assert.equal(model.peers[0]?.capabilities?.contextWindow, 200_000)
})

test('does not claim model-level guarantees when any offer omits a capability', () => {
  const reported = makePeer({
    peerId: '6'.repeat(40),
    providerServiceCapabilities: {
      openai: {
        services: {
          'partially-described': {
            contextWindow: 128_000,
            inputs: ['text', 'image'],
            toolUse: true,
          },
        },
      },
    },
  })
  const unknown = makePeer({
    peerId: '7'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'partially-described': ['openai-chat-completions'] } },
    },
  })

  const model = buildNetworkModels([reported, unknown], NOW_MS)[0]
  assert.ok(model)
  assert.equal(model.context_length, undefined)
  assert.equal(model.architecture, undefined)
  assert.equal(model.capabilities, undefined)
  assert.equal(model.supported_parameters, undefined)
  assert.equal(model.capability_coverage.context_length, 1)
  assert.equal(model.capability_coverage.input_modalities, 1)
  assert.equal(model.capability_coverage.tool_use, 1)
})

test('image models are detected via protocol or capability outputs', () => {
  const models = buildNetworkModels([textSeller, imageSeller, mixedSeller], NOW_MS)
  const flux = models.find((model) => model.id === 'flux-1-schnell')
  const sdxl = models.find((model) => model.id === 'sdxl-turbo')
  assert.equal(flux?.type, 'image')
  assert.equal(sdxl?.type, 'image')
  assert.equal(flux?.peers[0]?.minImageUsdPerImage, 0.01)
  assert.equal(flux?.peers[0]?.maxImageUsdPerImage, 0.05)
})

test('type filter splits text and image models', () => {
  const models = buildNetworkModels([textSeller, imageSeller, mixedSeller], NOW_MS)
  const images = models.filter((model) => model.type === 'image')
  const text = models.filter((model) => model.type === 'text')
  assert.deepEqual(images.map((model) => model.id), ['flux-1-schnell', 'sdxl-turbo'])
  assert.deepEqual(text.map((model) => model.id), ['qwen3-coder'])
})

test('decision models are typed from the typesafe-systemone protocol', () => {
  const decision = makePeer({
    peerId: '6'.repeat(40),
    providerServiceApiProtocols: {
      typesafe: { services: { 'jev-latest': ['typesafe-systemone'] } },
    },
  })
  const models = buildNetworkModels([textSeller, decision], NOW_MS)
  const jev = models.find((model) => model.id === 'jev-latest')
  assert.equal(jev?.type, 'decision')
  assert.deepEqual(jev?.supported_protocols, ['typesafe-systemone'])
  assert.equal(parseModelTypeFilter('decisions'), 'decision')
  assert.equal(parseModelTypeFilter('decision'), 'decision')
})

test('returns an empty list when no peers are discovered', () => {
  assert.deepEqual(buildNetworkModels([], NOW_MS), [])
})

test('keeps a canonically merged model text-routable when any peer serves text', () => {
  const image = makePeer({
    peerId: '4'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'shared-model': ['openai-images'] } },
    },
  })
  const text = makePeer({
    peerId: '5'.repeat(40),
    providerServiceApiProtocols: {
      openai: { services: { 'shared model': ['openai-chat-completions'] } },
    },
  })

  const [model] = buildNetworkModels([image, text], NOW_MS)
  assert.equal(model?.type, 'text')
  assert.deepEqual(model?.peers.map((peer) => peer.type), ['text'])
})

test('a merged model lists each seller\'s offer of its type, whichever offer is cheaper and whichever seller comes first', async (t) => {
  type Offer = [protocol: ServiceApiProtocol, tier: 'none' | 'sealed' | 'private', usd: number, cached?: number]
  const text = 'openai-chat-completions', image = 'openai-images', video = 'venice-video'
  const seller = (id: string, offers: Offer[]) => makePeer({
    peerId: id.repeat(40), providers: offers.map((_, index) => `p${index}`), capabilities: ['verifier.antseed-verifier'], onChainReputationScore: 80,
    providerPricing: Object.fromEntries(offers.map(([, , usd, cached], index) => [`p${index}`, { defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd, ...(cached === undefined ? {} : { cachedInputUsdPerMillion: cached }) } }])),
    providerServiceApiProtocols: Object.fromEntries(offers.map(([protocol], index) => [`p${index}`, { services: { 'open-model': [protocol] } }])),
    // An image offer is compared by its price per image.
    providerServiceUnitBillingModels: Object.fromEntries(offers.flatMap(([protocol, , usd], index) => (protocol === image ? [[`p${index}`, { services: { 'open-model': { [image]: { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd: usd }] } } } }]] : []))),
  })
  const read = (sellers: Record<string, Offer[]>, reversed: boolean, options: Parameters<typeof buildNetworkModels>[2] = {}) => {
    const peers = Object.entries(sellers).map(([id, offers]) => seller(id, offers))
    const tierOf = (offer: { peerId: string; provider: string }) => sellers[offer.peerId[0]!]![Number(offer.provider.slice(1))]![1]
    const models = buildNetworkModels(reversed ? peers.reverse() : peers, NOW_MS, {
      teeScope: () => 'seller-node', teeClassification: (_peer, offer) => ({ tier: tierOf(offer), upstreamHosts: [], disclosures: [] }) as unknown as TeeClassification,
      ...options,
    })
    assert.deepEqual(models.map((model) => model.type), ['text'])
    return { tierOf, offers: Object.fromEntries(models[0]!.peers.map((offer) => [offer.peerId[0], [offer, offer.teeOffer].map((one) => one && [one.type, one.teeTier, one.inputUsdPerMillion])])), peers: models[0]!.peers }
  }
  for (const reversed of [false, true]) {
    const order = reversed ? 'the text seller last' : 'the text seller first'
    await t.test(`a seller of free and Private video only, ${order}`, () => {
      assert.deepEqual(read({ a: [[text, 'none', 1]], b: [[video, 'none', 0], [video, 'private', 4]] }, reversed).offers, { a: [['text', 'none', 1], undefined] })
    })
    await t.test(`a cheap image and a dearer Private text offer, ${order}`, () => {
      assert.deepEqual(read({ a: [[text, 'none', 1]], b: [[image, 'none', 0], [text, 'private', 4]] }, reversed).offers, { a: [['text', 'none', 1], undefined], b: [['text', 'private', 4], undefined] })
    })
    for (const quotes of ['image', 'private'] as const) await t.test(`scores with cached input priced by the ${quotes} offer, ${order}`, () => {
      const sellers: Record<string, Offer[]> = {
        a: [[text, 'none', 1], [text, 'sealed', 2]],
        b: [[text, 'none', 1], [image, 'sealed', 0, quotes === 'image' ? 0.1 : undefined], [text, 'private', 4, quotes === 'private' ? 0.1 : undefined]],
      }
      const { peers, tierOf } = read(sellers, reversed)
      const nested = peers.find((offer) => offer.peerId.startsWith('a'))!.teeOffer!
      const alone = read(sellers, reversed, { offerFilter: (offer) => tierOf(offer) !== 'none' }).peers.find((offer) => offer.peerId.startsWith('a'))!
      assert.deepEqual([nested.provider, nested.effectiveReputationScore], [alone.provider, alone.effectiveReputationScore])
      assert.equal(nested.effectiveReputationScore, quotes === 'image' ? 80 : 40)
    })
  }
})
test('native video protocols are discoverable separately from text models', () => {
  const peer = makePeer({ peerId: 'a'.repeat(40), providers: ['venice'] })
  peer.providerServiceApiProtocols = { venice: { services: { 'wan-2.5': ['venice-video'] } } }
  peer.providerPricing = { venice: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } }
  peer.providerServiceCapabilities = { venice: { services: { 'wan-2.5': { video: { durationsSeconds: [5, 10], resolutions: ['1080p'] } } } } }
  peer.providerServiceUnitBillingModels = { venice: { services: { 'wan-2.5': { 'venice-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.1 }] } } } } }
  const models = buildNetworkModels([peer], NOW_MS)
  assert.equal(models.find(model => model.id === 'wan-2.5')?.type, 'video')
  assert.equal(parseModelTypeFilter('videos'), 'video')
  assert.equal(models[0]?.peers[0]?.inputUsdPerMillion, undefined)
  assert.equal(models[0]?.peers[0]?.unitBillingModels?.['venice-video']?.components[0]?.priceUsd, 0.1)
  assert.deepEqual(models[0]?.peers[0]?.capabilities?.video, { durationsSeconds: [5, 10], resolutions: ['1080p'] })
})

test('fal endpoints that share a trailing segment stay separate models and routes', () => {
  const ids = { 'bytedance/seedance-2.5/text-to-video': 0.27, 'xai/grok-imagine-video/v1.5/lite/text-to-video': 0.02 }
  const peer = makePeer({ peerId: 'a'.repeat(40), providers: ['fal'] })
  peer.providerPricing = { fal: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } }
  peer.providerServiceApiProtocols = { fal: { services: Object.fromEntries(Object.keys(ids).map(id => [id, ['fal-video']])) } }
  peer.providerServiceUnitBillingModels = { fal: { services: Object.fromEntries(Object.entries(ids).map(([id, priceUsd]) => [
    id, { 'fal-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd }] } },
  ])) } }
  const models = buildNetworkModels([peer], NOW_MS)
  assert.deepEqual(models.map(model => model.id).sort(), Object.keys(ids).sort())
  assert.equal(findAdvertisedServiceOffer(peer, 'fal', 'bytedance/seedance-2.5/text-to-video')?.serviceId, 'bytedance/seedance-2.5/text-to-video')
})
