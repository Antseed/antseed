import { describe, it, expect } from 'vitest';
import type { PeerInfo, SerializedHttpRequest } from '@antseed/node';
import plugin from './index.js';
import { LocalRouter, type BuyerMaxPricingConfig } from './router.js';

function makePeer(overrides?: Partial<PeerInfo>): PeerInfo {
  return {
    peerId: 'a'.repeat(40) as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['anthropic'],
    reputationScore: 80,
    defaultInputUsdPerMillion: 10,
    defaultOutputUsdPerMillion: 10,
    providerPricing: {
      anthropic: {
        defaults: {
          inputUsdPerMillion: 10,
          outputUsdPerMillion: 10,
        },
      },
    },
    maxConcurrency: 10,
    currentLoad: 1,
    ...overrides,
  };
}

function makeRequest(service?: string): SerializedHttpRequest {
  const payload = service ? { model: service } : { messages: [{ role: 'user', content: 'hi' }] };
  return {
    requestId: 'req-1',
    method: 'POST',
    path: '/v1/messages',
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify(payload)),
  };
}

function withEstablishedHistory(peer: PeerInfo): PeerInfo {
  const now = Date.now();
  peer.verificationResults = { verified: true, checkedAtMs: now, domains: [],
    github: [{ username: 'portfolio', repository: 'proof', peerId: peer.peerId, verified: true, checkedAtMs: now }],
    identityHistory: { version: 1, identities: [{ kind: 'github', claim: 'portfolio', identityId: 'github:42',
      status: 'available', fetchedAtMs: now, createdAtMs: now - 10 * 365.25 * 86_400_000,
      projects: Array.from({ length: 10 }, (_, index) => ({ id: index + 1, name: `project-${index}`,
        createdAtMs: now - 4 * 365.25 * 86_400_000, stars: 100, archived: false })) }] } };
  return peer;
}

describe('LocalRouter', () => {
  it('collects a video whatever its seller offers now, but holds a new one and the seller to the limits', () => {
    const video = (action: 'queue' | 'retrieve'): SerializedHttpRequest => ({
      ...makeRequest('video-model'), path: `/api/v1/video/${action}`, headers: { 'content-type': 'application/json', 'x-antseed-provider': 'venice' },
    });
    const maxPricing = { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } };
    const router = new LocalRouter({ minReputation: 50, maxPricing });
    for (const peer of [makePeer({ providers: [], providerPricing: undefined }), makePeer()]) {
      expect(router.explainPolicyRejection(video('retrieve'), peer)).toBeNull();
      expect(router.allowsPeerForPricing(video('retrieve'), peer)).toBe(true);
      expect(router.allowsPeerForPolicy(video('queue'), peer)).toBe(false);
      expect(router.explainPolicyRejection(video('retrieve'), { ...peer, reputationScore: 10 })).toMatch(/^reputation/);
    }
  });

  it('skips a peer whose self health check announces the requested model as failing', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } } });
    const pricing = { anthropic: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'model-x': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } };
    const failing = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      providerPricing: pricing,
      providerServiceHealth: { anthropic: { services: { 'model-x': { status: 'failing', reason: 'timeout' } } } },
    });
    const healthy = makePeer({
      peerId: '2'.repeat(40) as PeerInfo['peerId'],
      providerPricing: { anthropic: { ...pricing.anthropic, defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 }, services: { 'model-x': { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } } } },
    });
    expect(router.selectPeer(makeRequest('model-x'), [failing, healthy])?.peerId).toBe(healthy.peerId);
    expect(router.selectPeer(makeRequest('model-x'), [failing])).toBeNull();
    // A pinned request is checked against policy only, so it can still reach the failing seller.
    expect(router.allowsPeerForPolicy(makeRequest('model-x'), failing)).toBe(true);
  });

  it('skips a failing service priced only by its provider default', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } } });
    const failing = makePeer({ providerServiceHealth: { anthropic: { services: { 'model-x': { status: 'failing', reason: 'timeout' } } } } });
    expect(router.selectPeer(makeRequest('model-x'), [failing])).toBeNull();
    expect(router.allowsPeerForPolicy(makeRequest('model-x'), failing)).toBe(true);
    expect(router.selectPeer(makeRequest('model-x'), [makePeer()])).not.toBeNull();
  });

  it('prefers a healthy provider listing the model at its default price over a failing one pricing it', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } } });
    const peer = makePeer({
      providers: ['anthropic', 'backup'],
      providerPricing: {
        anthropic: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'model-x': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } },
        backup: { defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 2 } },
      },
      providerServiceApiProtocols: { backup: { services: { 'model-x': ['anthropic-messages'] } } },
      providerServiceHealth: { anthropic: { services: { 'model-x': { status: 'failing', reason: 'timeout' } } } },
    });
    expect(router.selectPeer(makeRequest('model-x'), [peer])?.peerId).toBe(peer.peerId);
    expect(router.allowsPeerForPolicy(makeRequest('model-x'), peer)).toBe(true);
  });

  it('prices policy through the provider a request names', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 } } });
    const price = (usd: number) => ({ defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd }, services: { 'model-x': { inputUsdPerMillion: usd, outputUsdPerMillion: usd } } });
    const peer = makePeer({
      providers: ['a', 'b', 'c'],
      providerPricing: { a: price(1), b: price(100), c: price(2) },
      providerServiceHealth: { a: { services: { 'model-x': { status: 'failing', reason: 'timeout' } } } },
    });
    const named = (provider: string): SerializedHttpRequest => ({ ...makeRequest('model-x'), headers: { 'content-type': 'application/json', 'x-antseed-provider': provider } });
    expect(router.allowsPeerForPolicy(makeRequest('model-x'), peer)).toBe(false);
    expect(router.allowsPeerForPolicy(named('c'), peer)).toBe(true);
    expect(router.allowsPeerForPolicy(named('B'), peer)).toBe(false);
  });

  it('does not let a healthy chat-only provider stand in for a failing video provider', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } } });
    const price = { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'video-x': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } };
    const peer = makePeer({
      providers: ['fal', 'chat'],
      providerPricing: { fal: price, chat: price },
      providerServiceApiProtocols: { fal: { services: { 'video-x': ['fal-video'] } }, chat: { services: { 'video-x': ['openai-chat-completions'] } } },
      providerServiceHealth: { fal: { services: { 'video-x': { status: 'failing', reason: 'timeout' } } } },
    });
    const videoRequest: SerializedHttpRequest = { ...makeRequest('video-x'), path: '/fal/v1/video/queue' };
    expect(router.selectPeer(videoRequest, [peer])).toBeNull();
    expect(router.selectPeer(makeRequest('video-x'), [peer])?.peerId).toBe(peer.peerId);
  });

  it('selects cheapest peer regardless of provider name', () => {
    const router = new LocalRouter({
      maxPricing: {
        defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 },
      },
    });

    const expensive = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      providers: ['anthropic'],
      providerPricing: {
        anthropic: {
          defaults: { inputUsdPerMillion: 100, outputUsdPerMillion: 100 },
        },
      },
      defaultInputUsdPerMillion: 100,
      defaultOutputUsdPerMillion: 100,
    });
    const cheap = makePeer({
      peerId: '2'.repeat(40) as PeerInfo['peerId'],
      providers: ['openai'],
      providerPricing: {
        openai: {
          defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
        },
      },
      defaultInputUsdPerMillion: 1,
      defaultOutputUsdPerMillion: 1,
    });

    const selected = router.selectPeer(makeRequest('claude-sonnet-4-5-20250929'), [expensive, cheap]);
    expect(selected?.peerId).toBe(cheap.peerId);
  });

  it('uses default minReputation of 0', () => {
    const router = new LocalRouter();
    const lowRep = makePeer({ reputationScore: 1 });
    expect(router.selectPeer(makeRequest(), [lowRep])?.peerId).toBe(lowRep.peerId);
  });

  it('rejects peers when output price exceeds buyer max even if input is within max', () => {
    const router = new LocalRouter({
      maxPricing: {
        defaults: { inputUsdPerMillion: 50, outputUsdPerMillion: 10 },
      },
    });

    const overpricedOutputPeer = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      providerPricing: {
        anthropic: {
          defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 20 },
        },
      },
      defaultInputUsdPerMillion: 5,
      defaultOutputUsdPerMillion: 20,
    });

    expect(router.selectPeer(makeRequest('claude-sonnet-4-5-20250929'), [overpricedOutputPeer])).toBeNull();
  });

  it('rejects peers when cached input price exceeds input price', () => {
    const router = new LocalRouter({
      maxPricing: {
        defaults: { inputUsdPerMillion: 50, outputUsdPerMillion: 50 },
      },
    });

    const invalidCachedPricePeer = makePeer({
      providerPricing: {
        anthropic: {
          defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 6 },
        },
      },
    });

    expect(router.selectPeer(makeRequest(), [invalidCachedPricePeer])).toBeNull();
  });

  it('rejects peers when cached input price exceeds buyer cached max', () => {
    const router = new LocalRouter({
      maxPricing: {
        defaults: { inputUsdPerMillion: 50, outputUsdPerMillion: 50, cachedInputUsdPerMillion: 2 },
      },
    });

    const expensiveCachedInputPeer = makePeer({
      providerPricing: {
        anthropic: {
          defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 3 },
        },
      },
    });

    expect(router.selectPeer(makeRequest(), [expensiveCachedInputPeer])).toBeNull();
  });

  it('checks pricing-only and full pinned-peer policies separately', () => {
    const router = new LocalRouter({
      minReputation: 70,
      maxPricing: {
        defaults: { inputUsdPerMillion: 50, outputUsdPerMillion: 50 },
      },
    });
    const lowRepAllowedPrice = makePeer({
      reputationScore: 1,
      providerPricing: {
        anthropic: {
          defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 },
        },
      },
    });
    const highRepAllowedPrice = withEstablishedHistory(makePeer({
      reputationScore: 90,
      providerPricing: {
        anthropic: {
          defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 },
        },
      },
    }));
    const highRepOverpriced = makePeer({
      reputationScore: 90,
      providerPricing: {
        anthropic: {
          defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 100 },
        },
      },
    });

    expect(router.selectPeer(makeRequest(), [lowRepAllowedPrice])).toBeNull();
    expect(router.allowsPeerForPricing(makeRequest(), lowRepAllowedPrice)).toBe(true);
    expect(router.allowsPeerForPolicy(makeRequest(), lowRepAllowedPrice)).toBe(false);
    expect(router.allowsPeerForPolicy(makeRequest(), highRepAllowedPrice)).toBe(true);
    expect(router.allowsPeerForPolicy(makeRequest(), highRepOverpriced)).toBe(false);

    expect(router.explainPolicyRejection(makeRequest(), lowRepAllowedPrice)).toMatch(/^reputation \d+ below buyer minimum/);
    expect(router.explainPolicyRejection(makeRequest(), highRepAllowedPrice)).toBeNull();
    expect(router.explainPolicyRejection(makeRequest(), highRepOverpriced)).toMatch(/^output price \$100 over buyer cap \$/);
  });

  it('explains a rejection exactly when allowsPeerForPolicy rejects', () => {
    const router = new LocalRouter({
      minReputation: 40,
      maxPricing: { defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 2 } },
    });
    const priced = (input: number, output: number, cachedInput?: number): Partial<PeerInfo> => ({
      providerPricing: {
        anthropic: { defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output, ...(cachedInput !== undefined ? { cachedInputUsdPerMillion: cachedInput } : {}) } },
      },
    });
    const peers: PeerInfo[] = [
      withEstablishedHistory(makePeer(priced(5, 5))),
      withEstablishedHistory(makePeer(priced(11, 5))),
      withEstablishedHistory(makePeer(priced(5, 21))),
      withEstablishedHistory(makePeer(priced(5, 5, 3))),
      withEstablishedHistory(makePeer(priced(5, 5, 1))),
      makePeer({ ...priced(5, 5), reputationScore: 1 }),
      withEstablishedHistory(makePeer({ providers: ['openai'], providerPricing: {} })),
    ];
    for (const service of [undefined, 'claude-sonnet']) {
      for (const peer of peers) {
        const allowed = router.allowsPeerForPolicy(makeRequest(service), peer);
        expect(router.explainPolicyRejection(makeRequest(service), peer) === null).toBe(allowed);
      }
    }
  });

  it('uses service-specific seller offer pricing when request service is present', () => {
    const router = new LocalRouter({
      maxPricing: {
        defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 },
      },
    });

    const peerA = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      providerPricing: {
        anthropic: {
          defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 },
          services: {
            'service-a': { inputUsdPerMillion: 90, outputUsdPerMillion: 90 },
          },
        },
      },
      defaultInputUsdPerMillion: 10,
      defaultOutputUsdPerMillion: 10,
    });
    const peerB = makePeer({
      peerId: '2'.repeat(40) as PeerInfo['peerId'],
      providerPricing: {
        anthropic: {
          defaults: { inputUsdPerMillion: 20, outputUsdPerMillion: 20 },
          services: {
            'service-a': { inputUsdPerMillion: 5, outputUsdPerMillion: 5 },
          },
        },
      },
      defaultInputUsdPerMillion: 20,
      defaultOutputUsdPerMillion: 20,
    });

    const selected = router.selectPeer(makeRequest('service-a'), [peerA, peerB]);
    expect(selected?.peerId).toBe(peerB.peerId);
  });

  it('rotates each model on its own when the same sellers tie', () => {
    const router = new LocalRouter({
      maxPricing: { defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } },
    });
    const low = makePeer({ peerId: '1'.repeat(40) as PeerInfo['peerId'] });
    const high = makePeer({ peerId: 'f'.repeat(40) as PeerInfo['peerId'] });
    const modelA: string[] = [];
    const modelB: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      modelA.push(router.selectPeer(makeRequest('model-a'), [high, low])?.peerId ?? '');
      modelB.push(router.selectPeer(makeRequest('model-b'), [high, low])?.peerId ?? '');
    }
    expect(new Set(modelA).size).toBe(2);
    expect(new Set(modelB).size).toBe(2);
    for (let i = 1; i < modelA.length; i += 1) {
      expect(modelA[i]).not.toBe(modelA[i - 1]);
      expect(modelB[i]).not.toBe(modelB[i - 1]);
    }
  });

  it('falls back to provider defaults when request service is absent', () => {
    const router = new LocalRouter({
      maxPricing: {
        defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 },
      },
    });

    const expensiveDefault = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      providerPricing: {
        anthropic: {
          defaults: { inputUsdPerMillion: 40, outputUsdPerMillion: 40 },
          services: {
            'service-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
          },
        },
      },
      defaultInputUsdPerMillion: 40,
      defaultOutputUsdPerMillion: 40,
    });
    const cheapDefault = makePeer({
      peerId: '2'.repeat(40) as PeerInfo['peerId'],
      providerPricing: {
        anthropic: {
          defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 },
        },
      },
      defaultInputUsdPerMillion: 5,
      defaultOutputUsdPerMillion: 5,
    });

    const selected = router.selectPeer(makeRequest(undefined), [expensiveDefault, cheapDefault]);
    expect(selected?.peerId).toBe(cheapDefault.peerId);
  });

  it('puts peers on cooldown after failure threshold and re-allows them later', () => {
    let now = 1_000_000;
    const router = new LocalRouter({
      maxFailures: 2,
      failureCooldownMs: 500,
      now: () => now,
    });

    const flaky = makePeer({ peerId: '1'.repeat(40) as PeerInfo['peerId'], lastSeen: now });
    const fallback = makePeer({ peerId: 'f'.repeat(40) as PeerInfo['peerId'], lastSeen: now });

    router.onResult(flaky, { success: false, latencyMs: 300, tokens: 0 });
    router.onResult(flaky, { success: false, latencyMs: 300, tokens: 0 });

    // Flaky is cooling down; fallback should be selected.
    expect(router.selectPeer(makeRequest(), [flaky, fallback])?.peerId).toBe(fallback.peerId);

    now += 501;
    // Cooldown expired; flaky is allowed again, but still penalized by reliability history.
    expect(router.selectPeer(makeRequest(), [flaky, fallback])?.peerId).toBe(fallback.peerId);
    // It should still be selectable when no alternatives exist.
    expect(router.selectPeer(makeRequest(), [flaky])?.peerId).toBe(flaky.peerId);
  });

  it('filters out peers below minimum reputation', () => {
    const router = new LocalRouter({
      minReputation: 70,
    });

    const lowRep = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      reputationScore: 40,
    });
    const highRep = makePeer({
      peerId: '2'.repeat(40) as PeerInfo['peerId'],
      reputationScore: 90,
    });
    withEstablishedHistory(highRep);

    const selected = router.selectPeer(makeRequest(), [lowRep, highRep]);
    expect(selected?.peerId).toBe(highRep.peerId);
  });

  it('keeps peers eligible when reputation fields are missing and minimum is zero', () => {
    const router = new LocalRouter();
    const unrated = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      reputationScore: undefined,
      onChainChannelCount: undefined,
    });

    const selected = router.selectPeer(makeRequest(), [unrated]);
    expect(selected?.peerId).toBe(unrated.peerId);
  });

  it('filters missing reputation when minimum is raised', () => {
    const router = new LocalRouter({ minReputation: 1 });
    const unrated = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      reputationScore: undefined,
      onChainChannelCount: undefined,
    });

    expect(router.selectPeer(makeRequest(), [unrated])).toBeNull();
  });

  it('treats on-chain zero reputation with zero sessions as unrated', () => {
    const router = new LocalRouter();
    const newSeller = makePeer({
      peerId: '3'.repeat(40) as PeerInfo['peerId'],
      reputationScore: undefined,
      onChainChannelCount: 0,
      onChainGhostCount: 0,
    });

    const selected = router.selectPeer(makeRequest(), [newSeller]);
    expect(selected?.peerId).toBe(newSeller.peerId);
  });

  it('ignores empty provider entries when selecting a peer provider', () => {
    const router = new LocalRouter();
    const malformedProviders = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      providers: ['', 'anthropic'],
    });

    const selected = router.selectPeer(makeRequest(), [malformedProviders]);
    expect(selected?.peerId).toBe(malformedProviders.peerId);
  });

  it('selects correct provider for pricing on multi-provider peer', () => {
    const router = new LocalRouter({
      maxPricing: {
        defaults: { inputUsdPerMillion: 50, outputUsdPerMillion: 50 },
      },
    });

    // Peer has two providers: anthropic (expensive) and openai (cheap)
    const multiPeer = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      providers: ['anthropic', 'openai'],
      providerPricing: {
        anthropic: {
          defaults: { inputUsdPerMillion: 100, outputUsdPerMillion: 100 },
          services: { 'claude-sonnet-4-5-20250929': { inputUsdPerMillion: 100, outputUsdPerMillion: 100 } },
        },
        openai: {
          defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 },
          services: { 'gpt-4o': { inputUsdPerMillion: 10, outputUsdPerMillion: 10 } },
        },
      },
      defaultInputUsdPerMillion: 100,
      defaultOutputUsdPerMillion: 100,
    });

    // Requesting gpt-4o should use openai pricing (10), not anthropic (100 > max 50)
    const selected = router.selectPeer(makeRequest('gpt-4o'), [multiPeer]);
    expect(selected?.peerId).toBe(multiPeer.peerId);
  });

  it('applies a provider price cap in any letter case', () => {
    const at = (usd: number) => ({ defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd } });
    const capped = (name: string) => new LocalRouter({ maxPricing: { ...at(100), providers: { [name]: at(1) } } });
    const seller = (name: string, usd: number) => makePeer({ providers: [name], providerPricing: { [name]: at(usd) } });
    for (const [cap, announced] of [['openai', 'OpenAI'], ['OpenAI', 'openai'], ['openai', 'openai']] as const) {
      const named = { ...makeRequest('model-a'), headers: { ...makeRequest().headers, 'x-antseed-provider': 'openai' } };
      for (const request of [makeRequest('model-a'), named]) {
        expect(capped(cap).allowsPeerForPolicy(request, seller(announced, 50))).toBe(false);
        expect(capped(cap).allowsPeerForPolicy(request, seller(announced, 1))).toBe(true);
      }
    }
    expect(capped('other').allowsPeerForPolicy(makeRequest('model-a'), seller('OpenAI', 50))).toBe(true);
  });

  it('merges case-differing provider price caps and ignores prototype keys', () => {
    const at = (usd: number) => ({ defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd } });
    const seller = (name: string, usd: number) => makePeer({ providers: [name], providerPricing: { [name]: at(usd) } });
    const named = (provider: string) => ({ ...makeRequest('model-a'), headers: { ...makeRequest().headers, 'x-antseed-provider': provider } });

    const servicesAndDefaults = new LocalRouter({
      maxPricing: {
        ...at(100),
        providers: {
          OpenAI: { services: { 'other-model': { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } } },
          openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
        },
      },
    });
    expect(servicesAndDefaults.allowsPeerForPolicy(named('openai'), seller('OpenAI', 50))).toBe(false);
    expect(servicesAndDefaults.allowsPeerForPolicy(named('openai'), seller('OPENAI', 50))).toBe(false);
    expect(servicesAndDefaults.allowsPeerForPolicy(named('openai'), seller('OpenAI', 1))).toBe(true);

    const defaultsAndService = new LocalRouter({
      maxPricing: {
        ...at(100),
        providers: {
          openai: { defaults: { inputUsdPerMillion: 50, outputUsdPerMillion: 50 } },
          OpenAI: { services: { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
        },
      },
    });
    expect(defaultsAndService.allowsPeerForPolicy(named('openai'), seller('openai', 25))).toBe(false);

    // The strictest of each price counts; a cached-input cap left out is the entry's input cap.
    const mixed = new LocalRouter({
      maxPricing: {
        ...at(100),
        providers: {
          openai: { defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 50 } },
          OpenAI: { defaults: { inputUsdPerMillion: 50, outputUsdPerMillion: 3, cachedInputUsdPerMillion: 10 } },
        },
      },
    });
    const priced = (input: number, output: number) => makePeer({ providers: ['openai'], providerPricing: { openai: { defaults: { inputUsdPerMillion: input, outputUsdPerMillion: output } } } });
    expect(mixed.explainPolicyRejection(named('openai'), priced(2, 3))).toBeNull();
    expect(mixed.explainPolicyRejection(named('openai'), priced(3, 3))).toBe('input price $3 over buyer cap $2');
    expect(mixed.explainPolicyRejection(named('openai'), priced(2, 4))).toBe('output price $4 over buyer cap $3');

    // A model named like an object's built-in property has no cap of its own.
    const service = { ...makeRequest('constructor'), headers: named('openai').headers };
    expect(servicesAndDefaults.allowsPeerForPolicy(service, seller('openai', 50))).toBe(false);

    const protoShadow = new LocalRouter({
      maxPricing: {
        ...at(100),
        providers: { Constructor: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
      },
    });
    expect(protoShadow.allowsPeerForPolicy(named('constructor'), seller('constructor', 50))).toBe(false);
    expect(protoShadow.allowsPeerForPolicy(named('constructor'), seller('constructor', 1))).toBe(true);
  });

  it('prices the service a request is billed as, also when only `service` or a form names it', () => {
    const at = (usd: number) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd });
    const router = new LocalRouter({ maxPricing: { defaults: at(5) } });
    const seller = withEstablishedHistory(makePeer({ providers: ['OpenAI'], providerPricing: { OpenAI: { defaults: at(1), services: { 'model-a': at(50) } } } }));
    const json = (body: Record<string, unknown>) => ({ ...makeRequest(), body: new TextEncoder().encode(JSON.stringify(body)) });
    const form = {
      ...makeRequest(), path: '/v1/images/edits', headers: { 'content-type': 'multipart/form-data; boundary=x' },
      body: new TextEncoder().encode('--x\r\nContent-Disposition: form-data; name="model"\r\n\r\nmodel-a\r\n--x--\r\n'),
    };
    for (const request of [json({ model: 'model-a' }), json({ service: 'model-a' }), json({ service: 'model-a', model: 'model-b' }), form]) {
      expect(router.explainPolicyRejection(request, seller)).toBe('input price $50 over buyer cap $5');
      expect(router.selectPeer(request, [seller])).toBeNull();
    }
    expect(router.allowsPeerForPolicy(json({ service: 'model-b', model: 'model-a' }), seller)).toBe(true);
    // A native video create is billed by its `model` alone.
    const video = { ...json({ service: 'model-b', model: 'model-a' }), path: '/fal/v1/video/queue' };
    expect(router.allowsPeerForPolicy(video, seller)).toBe(false);
  });

  it('caps the price a request is billed at, not only the price of the provider it names', () => {
    const at = (usd: number) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd });
    const router = new LocalRouter({ maxPricing: { defaults: at(10) } });
    // `openai` has no service list, so the buyer pays the price of the provider that offers the model.
    const seller = (usd: number) => withEstablishedHistory(makePeer({
      providers: ['openai', 'other'],
      providerPricing: { openai: { defaults: at(1) }, other: { defaults: at(usd) } },
      providerServiceCapabilities: { openai: { services: { 'model-a': { contextWindow: 1000 } } } },
      providerServiceApiProtocols: { other: { services: { 'model-a': ['openai-chat-completions'] } } },
    }));
    const request = { ...makeRequest('model-a'), path: '/v1/chat/completions' };
    const named = { ...request, headers: { ...request.headers, 'x-antseed-provider': 'openai' } };
    for (const sent of [request, named]) {
      expect(router.explainPolicyRejection(sent, seller(1000))).toBe('input price $1000 over buyer cap $10');
      expect(router.selectPeer(sent, [seller(1000)])).toBeNull();
      expect(router.allowsPeerForPolicy(sent, seller(2))).toBe(true);
      expect(router.selectPeer(sent, [seller(2)])).not.toBeNull();
    }
  });

  it('holds the billed price to the caps of the provider and service it is billed under', () => {
    const at = (usd: number) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd });
    const seller = withEstablishedHistory(makePeer({
      providers: ['openai', 'other'],
      providerPricing: { openai: { defaults: at(1) }, other: { defaults: at(20) } },
      providerServiceCapabilities: { openai: { services: { 'model-a': { contextWindow: 1000 } } } },
      providerServiceApiProtocols: { other: { services: { 'model-a': ['openai-chat-completions'] } } },
    }));
    const rejection = (providers: BuyerMaxPricingConfig['providers'], named?: string) => {
      const router = new LocalRouter({ maxPricing: { defaults: at(100), providers } });
      const request = { ...makeRequest('model-a'), path: '/v1/chat/completions' };
      const sent = named ? { ...request, headers: { ...request.headers, 'x-antseed-provider': named } } : request;
      const reason = router.explainPolicyRejection(sent, seller);
      expect(router.selectPeer(sent, [seller]) === null).toBe(reason !== null);
      return reason;
    };
    // `openai` only describes the model, so `other` is billed.
    expect(rejection({ openai: { defaults: at(50) }, other: { defaults: at(10) } })).toBe('input price $20 over buyer cap $10');
    expect(rejection({ other: { defaults: at(50), services: { 'model-a': at(10) } } })).toBe('input price $20 over buyer cap $10');
    expect(rejection({ openai: { defaults: at(10) }, other: { defaults: at(50) } })).toBeNull();
    expect(rejection({ openai: { defaults: at(0.5) } })).toBeNull();
    // Named, `openai` keeps the request while the price is read from `other`: both caps count.
    expect(rejection({ openai: { defaults: at(50) }, other: { defaults: at(10) } }, 'openai')).toBe('input price $20 over buyer cap $10');
    expect(rejection({ openai: { defaults: at(10) }, other: { defaults: at(50) } }, 'openai')).toBe('input price $20 over buyer cap $10');
    expect(rejection({ openai: { defaults: at(50) }, other: { defaults: at(50) } }, 'openai')).toBeNull();
  });

  it('holds cached input without a price of its own to the cached cap, at the input price it is billed at', () => {
    const at = (usd: number, cached?: number) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd, ...(cached !== undefined ? { cachedInputUsdPerMillion: cached } : {}) });
    const request = { ...makeRequest('model-a'), path: '/v1/chat/completions' };
    const rejection = (peer: PeerInfo, provider: string) => {
      const router = new LocalRouter({ maxPricing: { defaults: at(10), providers: { [provider]: { services: { 'model-a': at(30, 2) } } } } });
      const reason = router.explainPolicyRejection(request, peer);
      expect(router.selectPeer(request, [peer]) === null).toBe(reason !== null);
      return reason;
    };
    const single = (cached?: number) => withEstablishedHistory(makePeer({ providers: ['openai'], providerPricing: { openai: { defaults: at(20, cached) } } }));
    // `described` only describes the model, so `billed` is billed.
    const second = (cached?: number) => withEstablishedHistory(makePeer({
      providers: ['described', 'billed'],
      providerPricing: { described: { defaults: at(15) }, billed: { defaults: at(20, cached) } },
      providerServiceCapabilities: { described: { services: { 'model-a': { contextWindow: 1000 } } } },
      providerServiceApiProtocols: { billed: { services: { 'model-a': ['openai-chat-completions'] } } },
    }));
    for (const [peer, provider] of [[single, 'openai'], [second, 'billed']] as const) {
      expect(rejection(peer(), provider)).toBe('cached input price $20 over buyer cap $2');
      expect(rejection(peer(20), provider)).toBe('cached input price $20 over buyer cap $2');
      expect(rejection(peer(1), provider)).toBeNull();
    }
  });

  it('finds the price of a provider the price list spells in another letter case', () => {
    const at = (usd: number) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd });
    const plain = { ...makeRequest('model-a'), path: '/v1/chat/completions' };
    const request = { ...plain, headers: { ...plain.headers, 'x-antseed-provider': 'a' } };
    for (const extra of [
      { defaultInputUsdPerMillion: undefined, defaultOutputUsdPerMillion: undefined },
      { defaultInputUsdPerMillion: 1, defaultOutputUsdPerMillion: 1, providerServiceApiProtocols: { a: { services: { 'model-a': ['openai-chat-completions' as const] } } } },
    ]) {
      const peer = withEstablishedHistory(makePeer({ providers: ['a', 'b'], providerPricing: { A: { defaults: at(5), services: { 'model-a': at(20) } }, b: { defaults: at(1) } }, ...extra }));
      const router = (cap: number) => new LocalRouter({ maxPricing: { defaults: at(cap) } });
      expect(router(30).explainPolicyRejection(request, peer)).toBeNull();
      expect(router(30).selectPeer(request, [peer])).toBe(peer);
      expect(router(10).explainPolicyRejection(request, peer)).toBe('input price $20 over buyer cap $10');
      expect(router(10).selectPeer(request, [peer])).toBeNull();
    }
  });

  it('keeps price caps for names like __proto__ from the JSON config', async () => {
    const router = async (providers: string) => (await plugin.createRouter({
      ANTSEED_MAX_PRICING_JSON: `{"defaults":{"inputUsdPerMillion":100,"outputUsdPerMillion":100},"providers":${providers}}`,
    })) as LocalRouter;
    const cap = '{"inputUsdPerMillion":1,"outputUsdPerMillion":1}';
    const allows = (local: LocalRouter, provider: string, model: string, usd: number) => local.allowsPeerForPolicy(
      { ...makeRequest(model), headers: { ...makeRequest(model).headers, 'x-antseed-provider': provider } },
      makePeer({ providers: [provider], providerPricing: Object.fromEntries([[provider, { defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd } }]]) }),
    );
    for (const others of ['', ',"openai":{}']) {
      const byProvider = await router(`{"__proto__":{"defaults":${cap}}${others}}`);
      expect([allows(byProvider, '__proto__', 'model-a', 50), allows(byProvider, '__proto__', 'model-a', 1)]).toEqual([false, true]);
    }
    for (const others of ['', `,"model-a":${cap}`]) {
      const byService = await router(`{"openai":{"services":{"__proto__":${cap}${others}}}}`);
      expect([allows(byService, 'openai', '__proto__', 50), allows(byService, 'openai', '__proto__', 1)]).toEqual([false, true]);
      // The cap is for that service alone.
      expect(allows(byService, 'openai', 'model-b', 50)).toBe(true);
    }
  });

  it('keeps a provider default cap when another spelling caps only the service, and higher', () => {
    const at = (usd: number) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd });
    const allows = (providers: Record<string, { defaults?: ReturnType<typeof at>; services?: Record<string, ReturnType<typeof at>> }>) =>
      new LocalRouter({ maxPricing: { defaults: at(100), providers } })
        .allowsPeerForPolicy(makeRequest('model-a'), makePeer({ providers: ['openai'], providerPricing: { openai: { defaults: at(25) } } }));
    expect(allows({ openai: { defaults: at(1) }, OpenAI: { services: { 'model-a': at(50) } } })).toBe(false);
    // Within one entry, a service cap still replaces the default.
    expect(allows({ openai: { defaults: at(1), services: { 'model-a': at(50) } } })).toBe(true);
  });

  it('returns null when no peers are available', () => {
    const router = new LocalRouter();
    expect(router.selectPeer(makeRequest(), [])).toBeNull();
  });
});
