import { describe, it, expect } from 'vitest';
import type { PeerInfo, SerializedHttpRequest } from '@antseed/node';
import { CACHE_WRITE_CAP_INPUT_MULTIPLE as NODE_CACHE_WRITE_CAP_INPUT_MULTIPLE } from '@antseed/node';
import { CACHE_WRITE_CAP_INPUT_MULTIPLE, LocalRouter } from './router.js';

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

  it('selects a peer by the prices of the provider a request names, not of its other one', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } } });
    const price = (usd: number, extra: object = {}) => ({ defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd }, services: { 'model-x': { inputUsdPerMillion: usd, outputUsdPerMillion: usd, ...extra } } });
    const peer = makePeer({
      providers: ['tiered', 'flat'],
      providerPricing: { tiered: price(1, { contextTiers: [{ aboveInputTokens: 1_000, inputUsdPerMillion: 9, outputUsdPerMillion: 9 }] }), flat: price(2) },
    });
    const named = (provider: string): SerializedHttpRequest => ({ ...makeRequest('model-x'), headers: { 'content-type': 'application/json', 'x-antseed-provider': provider } });
    expect(router.selectPeer(named('flat'), [peer])).toBe(peer);
    expect(router.selectPeer(named('Tiered'), [peer])).toBeNull();
    // A name the seller doesn't announce states no preference, as when the request is priced for policy.
    expect(router.selectPeer(named('other'), [peer])).toBeNull();
  });

  it('judges a named provider that lacks the model by the one that has it, which serves and bills it, in both checks', () => {
    const router = new LocalRouter({ minReputation: 0, maxPricing: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 10 } } });
    const named = (service: string, field = 'model'): SerializedHttpRequest => ({ ...makeRequest(), headers: { 'content-type': 'application/json', 'x-antseed-provider': 'first' }, body: new TextEncoder().encode(JSON.stringify({ [field]: service })) });
    const both = (service: string, input: number, field?: string) => {
      const peer = makePeer({
        providers: ['first', 'second'],
        providerPricing: {
          first: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'model-y': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
          second: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'model-x': { inputUsdPerMillion: input, outputUsdPerMillion: 2 * input } } },
        },
      });
      return [router.selectPeer(named(service, field), [peer]) === peer, router.allowsPeerForPricing(named(service, field), peer)];
    };
    expect(both('model-x', 50)).toEqual([false, false]);
    // Named as a service, which is what the seller bills by too.
    expect(both('model-x', 50, 'service')).toEqual([false, false]);
    expect(both('model-x', 5)).toEqual([true, true]);
    // The named provider has this one, whatever the other asks for its own.
    expect(both('model-y', 50)).toEqual([true, true]);
  });

  it('judges a named provider with two spellings by the one that has the model, which bills it', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 } } });
    const price = (usd: number) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd });
    const named = { ...makeRequest('model-x'), headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' } };
    const seller = (defaults: number, model: object, extra: Partial<PeerInfo> = {}) => makePeer({
      providers: ['OpenAI', 'openai'],
      providerPricing: { OpenAI: { defaults: price(defaults) }, openai: { defaults: price(1), services: { 'model-x': { ...price(1), ...model } } } },
      ...extra,
    });
    const dearTier = { contextTiers: [{ aboveInputTokens: 1_000, ...price(50) }] };
    const judged = (peer: PeerInfo) => [router.allowsPeerForPolicy(named, peer), router.selectPeer(named, [peer]) !== null];
    expect(judged(seller(50, { cacheWriteUsdPerMillion: 1.25 }))).toEqual([true, true]);
    expect(judged(seller(1, dearTier))).toEqual([false, false]);
    // When both have the model, the first bills it, also while it reports the model failing.
    const both = { providerServiceApiProtocols: { OpenAI: { services: { 'model-x': ['openai-chat-completions' as const] } } } };
    expect(judged(seller(50, {}, both))).toEqual([false, false]);
    expect(router.allowsPeerForPolicy(named, seller(50, {}, { ...both, providerServiceHealth: { OpenAI: { services: { 'model-x': { status: 'failing', reason: 'timeout' } } } } }))).toBe(false);
  });

  it('caps the prices of every context tier, and cache writes at a multiple of the input cap', () => {
    expect(CACHE_WRITE_CAP_INPUT_MULTIPLE).toBe(NODE_CACHE_WRITE_CAP_INPUT_MULTIPLE);
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 1 } } });
    const base = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
    const tier = { aboveInputTokens: 200_000, inputUsdPerMillion: 4, outputUsdPerMillion: 18 };
    const reason = (pricing: object) => router.explainPolicyRejection(makeRequest('model-x'), makePeer({
      providerPricing: { anthropic: { defaults: base, services: { 'model-x': { ...base, ...pricing } } } },
    }));
    const cached = { cachedInputUsdPerMillion: 0.3 };
    expect(reason({ ...cached, cacheWriteUsdPerMillion: 10, contextTiers: [{ ...tier, ...cached }] })).toBeNull();
    expect(reason({ ...cached, cacheWriteUsdPerMillion: 10.5 })).toBe('cache-write price $10.5 over buyer cap $10 (2x the input cap)');
    expect(reason({ ...cached, contextTiers: [{ ...tier, inputUsdPerMillion: 6 }] })).toBe('input price $6 over buyer cap $5');
    expect(reason({ ...cached, contextTiers: [{ ...tier, outputUsdPerMillion: 25 }] })).toBe('output price $25 over buyer cap $20');
    // A level that names no cached price bills cache hits at its input price; flat prices are judged as before.
    expect(reason({ ...cached, contextTiers: [tier] })).toBe('cached input price $4 over buyer cap $1');
    expect(reason({ contextTiers: [tier] })).toBe('cached input price $3 over buyer cap $1');
    expect(reason({ cacheWriteUsdPerMillion: 4 })).toBe('cached input price $3 over buyer cap $1');
    expect(reason({})).toBeNull();
    expect(reason({ cachedInputUsdPerMillion: 0.3, contextTiers: [{ ...tier, cachedInputUsdPerMillion: 0.6 }] })).toBeNull();
  });

  it('scores a seller at the context tier the request reaches, and by a cache-write price above its input price', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 } } });
    const seller = (seed: string, pricing: object) => makePeer({ peerId: seed.repeat(40) as PeerInfo['peerId'], providerPricing: {
      anthropic: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'model-x': { inputUsdPerMillion: 1, outputUsdPerMillion: 1, ...pricing } } },
    } });
    const flat = seller('b', { inputUsdPerMillion: 2 });
    const tiered = seller('c', { contextTiers: [{ aboveInputTokens: 1_000, inputUsdPerMillion: 9, outputUsdPerMillion: 1 }] });
    const request = makeRequest('model-x');
    const long = { ...request, body: new TextEncoder().encode(JSON.stringify({ model: 'model-x', messages: [{ role: 'user', content: 'Hello there. '.repeat(2_000) }] })) };
    expect(router.selectPeer(request, [flat, tiered])).toBe(tiered);
    expect(router.selectPeer(long, [flat, tiered])).toBe(flat);
    // An image counts as an image, whether its link is short or it is sent inline.
    const image = { ...request, body: new TextEncoder().encode(JSON.stringify({ model: 'model-x', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] })) };
    expect(router.selectPeer(image, [flat, tiered])).toBe(flat);
    expect(router.selectPeer(request, [flat, seller('d', { cacheWriteUsdPerMillion: 5 })])).toBe(flat);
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

  it('returns null when no peers are available', () => {
    const router = new LocalRouter();
    expect(router.selectPeer(makeRequest(), [])).toBeNull();
  });
});
