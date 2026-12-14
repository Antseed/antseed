import { describe, it, expect } from 'vitest';
import type { PeerInfo, SerializedHttpRequest } from '@antseed/node';
import { LocalRouter } from './router.js';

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

/** The `flights` data service of `provider` at `priceUsd` a call. */
function dataServiceOf(provider: string, priceUsd = 0.005): Pick<PeerInfo, 'providerServiceApiProtocols' | 'providerServiceUnitBillingModels'> {
  return {
    providerServiceApiProtocols: { [provider]: { services: { flights: ['http-402'] } } },
    providerServiceUnitBillingModels: { [provider]: { services: { flights: { 'http-402': { version: 1, components: [{ unit: 'completed_requests', priceUsd }] } } } } },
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

  it('still lets a pinned video or data request reach its seller when every matching provider reports failing', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } } });
    const price = { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'video-x': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, flights: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } };
    const peer = makePeer({
      providers: ['fal', 'api402'],
      providerPricing: { fal: price, api402: price },
      providerServiceApiProtocols: { fal: { services: { 'video-x': ['fal-video'] } }, api402: { services: { flights: ['http-402'] } } },
      providerServiceUnitBillingModels: dataServiceOf('api402').providerServiceUnitBillingModels,
      providerServiceHealth: {
        fal: { services: { 'video-x': { status: 'failing', reason: 'timeout' } } },
        api402: { services: { flights: { status: 'failing', reason: 'timeout' } } },
      },
    });
    const videoRequest: SerializedHttpRequest = { ...makeRequest('video-x'), path: '/fal/v1/video/queue' };
    const dataRequest: SerializedHttpRequest = { ...makeRequest('flights'), path: '/v1/data/flights/search' };
    // Automatic routing skips the failing service.
    expect(router.selectPeer(videoRequest, [peer])).toBeNull();
    expect(router.selectPeer(dataRequest, [peer])).toBeNull();
    // A pinned request is checked against policy only, so it still reaches its seller.
    expect(router.allowsPeerForPolicy(videoRequest, peer)).toBe(true);
    expect(router.allowsPeerForPolicy(dataRequest, peer)).toBe(true);
  });

  it('judges a data request by the service in its path, not by a `model` field in its body', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } } });
    const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
    const peer = makePeer({
      providers: ['api402'],
      providerPricing: { api402: { defaults: free, services: { flights: free, 'dear-chat': { inputUsdPerMillion: 50, outputUsdPerMillion: 50 } } } },
      ...dataServiceOf('api402'),
    });
    // The operation's own `model` field happens to name a chat model priced over the buyer's cap.
    const dataRequest: SerializedHttpRequest = { ...makeRequest('dear-chat'), path: '/v1/data/flights/search' };
    expect(router.allowsPeerForPolicy(dataRequest, peer)).toBe(true);
    expect(router.selectPeer(dataRequest, [peer])?.peerId).toBe(peer.peerId);
    expect(router.allowsPeerForPolicy(makeRequest('dear-chat'), peer)).toBe(false);
  });

  it('never refuses a data request for its token prices: the caps are per million tokens', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } } });
    const dear = { inputUsdPerMillion: 50, outputUsdPerMillion: 50 };
    const peer = makePeer({
      providers: ['api402'],
      providerPricing: { api402: { defaults: dear, services: { flights: dear } } },
      ...dataServiceOf('api402'),
    });
    const dataRequest: SerializedHttpRequest = { ...makeRequest('flights'), path: '/v1/data/flights/search' };
    expect(router.allowsPeerForPolicy(dataRequest, peer)).toBe(true);
    expect(router.selectPeer(dataRequest, [peer])?.peerId).toBe(peer.peerId);
  });

  it('prices a data request through the provider that serves it on http-402', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } } });
    const peer = makePeer({
      providers: ['chat', 'api402'],
      providerPricing: {
        chat: { defaults: { inputUsdPerMillion: 50, outputUsdPerMillion: 50 }, services: { flights: { inputUsdPerMillion: 50, outputUsdPerMillion: 50 } } },
        api402: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { flights: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      },
      providerServiceApiProtocols: {
        chat: { services: { flights: ['openai-chat-completions'] } },
        api402: { services: { flights: ['http-402'] } },
      },
      providerServiceUnitBillingModels: dataServiceOf('api402').providerServiceUnitBillingModels,
    });
    const dataRequest: SerializedHttpRequest = { ...makeRequest('flights'), path: '/v1/data/flights/search' };
    expect(router.allowsPeerForPolicy(dataRequest, peer)).toBe(true);
    expect(router.selectPeer(dataRequest, [peer])?.peerId).toBe(peer.peerId);
    // A chat request for the same name is still priced through the chat provider.
    expect(router.allowsPeerForPolicy(makeRequest('flights'), peer)).toBe(false);
  });

  it("routes a data service named after an object's own property through the provider announcing it", () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } } });
    const announced: PeerInfo = JSON.parse(JSON.stringify(makePeer({
      providers: ['other', 'api402'],
      providerPricing: { other: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }, api402: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      providerServiceApiProtocols: { other: { services: { hotels: ['http-402'] } }, api402: { services: { constructor: ['http-402'] } } },
      providerServiceUnitBillingModels: { api402: { services: { constructor: { 'http-402': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.005 }] } } } } },
    })));
    const dataRequest: SerializedHttpRequest = { ...makeRequest('constructor'), path: '/v1/data/constructor/search' };
    expect(router.selectPeer(dataRequest, [announced])?.peerId).toBe(announced.peerId);
    // A seller whose only provider does not announce it has no route for it.
    const unannounced: PeerInfo = JSON.parse(JSON.stringify({ ...announced, providers: ['other'] }));
    expect(router.selectPeer(dataRequest, [unannounced])).toBeNull();
  });

  it('never sends a data request to a seller that offers its name only as a model', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } } });
    const chatOnly = makePeer({
      providers: ['chat'],
      providerPricing: { chat: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { flights: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } },
      providerServiceApiProtocols: { chat: { services: { flights: ['openai-chat-completions'] } } },
    });
    const dataRequest: SerializedHttpRequest = { ...makeRequest('flights'), path: '/v1/data/flights/search' };
    expect(router.selectPeer(dataRequest, [chatOnly])).toBeNull();
    expect(router.allowsPeerForPolicy(dataRequest, chatOnly)).toBe(false);
    expect(router.selectPeer(makeRequest('flights'), [chatOnly])?.peerId).toBe(chatOnly.peerId);
  });

  it('sends a data request naming its provider only through that provider, and prices it there', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } } });
    // One seller with the name as a chat model and as a data service, under two providers.
    const mixed = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      providers: ['chat', 'api402'],
      providerPricing: { chat: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { flights: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } },
      providerServiceApiProtocols: {
        chat: { services: { flights: ['openai-chat-completions'] } },
        api402: { services: { flights: ['http-402'] } },
      },
      providerServiceUnitBillingModels: dataServiceOf('api402', 0.01).providerServiceUnitBillingModels,
    });
    const other = makePeer({ peerId: '2'.repeat(40) as PeerInfo['peerId'], providers: ['api402'], ...dataServiceOf('api402', 0.02) });
    const naming = (provider: string): SerializedHttpRequest => {
      const request = { ...makeRequest('flights'), path: '/v1/data/flights/search' };
      return { ...request, headers: { ...request.headers, 'x-antseed-provider': provider } };
    };
    // The seller never sends a data call named to its chat provider to another provider.
    expect(router.allowsPeerForPolicy(naming('chat'), mixed)).toBe(false);
    expect(router.selectPeer(naming('chat'), [mixed])).toBeNull();
    // Nor does a seller that does not announce the named provider: it would refuse the call.
    expect(router.selectPeer(naming('chat'), [mixed, other])).toBeNull();
    expect(router.allowsPeerForPolicy(naming('chat'), other)).toBe(false);
    expect(router.selectPeer(naming('elsewhere'), [other])).toBeNull();
    // Named to its data provider, it goes there, priced at that provider's price per call.
    expect(router.allowsPeerForPolicy(naming('api402'), mixed)).toBe(true);
    expect(router.selectPeer(naming('api402'), [other, mixed])?.peerId).toBe(mixed.peerId);
  });

  it('never checks a chat request against a data-only offer of the same name, listed first or named', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } } });
    const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
    const dear = { inputUsdPerMillion: 50, outputUsdPerMillion: 50 };
    // The data provider comes first and lists a zero token price for the name; the chat provider is over the cap.
    const peer = makePeer({
      providers: ['api402', 'chat'],
      providerPricing: { api402: { defaults: free, services: { flights: free } }, chat: { defaults: dear, services: { flights: dear } } },
      providerServiceApiProtocols: {
        api402: { services: { flights: ['http-402'] } },
        chat: { services: { flights: ['openai-chat-completions'] } },
      },
      providerServiceUnitBillingModels: dataServiceOf('api402').providerServiceUnitBillingModels,
    });
    expect(router.allowsPeerForPolicy(makeRequest('flights'), peer)).toBe(false);
    expect(router.selectPeer(makeRequest('flights'), [peer])).toBeNull();
    const namingData = { ...makeRequest('flights'), headers: { ...makeRequest('flights').headers, 'x-antseed-provider': 'api402' } };
    expect(router.allowsPeerForPolicy(namingData, peer)).toBe(false);
    // A seller that offers the name only as a data service has no provider for a chat request.
    const dataOnly = makePeer({ providers: ['api402'], providerPricing: { api402: { defaults: free, services: { flights: free } } }, ...dataServiceOf('api402') });
    expect(router.allowsPeerForPolicy(makeRequest('flights'), dataOnly)).toBe(false);
    expect(router.selectPeer(makeRequest('flights'), [dataOnly])).toBeNull();
    // A provider that announces no protocols still serves as before.
    const legacy = makePeer({ providers: ['chat'], providerPricing: { chat: { defaults: free, services: { flights: free } } } });
    expect(router.selectPeer(makeRequest('flights'), [legacy])?.peerId).toBe(legacy.peerId);
  });

  it('skips a seller reporting a named data provider failing in automatic routing, and still lets a pin reach it', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } } });
    // The cheaper seller reports the named provider's service failing.
    const failing = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      providers: ['api402'],
      ...dataServiceOf('api402', 0.01),
      providerServiceHealth: { api402: { services: { flights: { status: 'failing', reason: 'timeout' } } } },
    });
    const healthy = makePeer({ peerId: '2'.repeat(40) as PeerInfo['peerId'], providers: ['api402'], ...dataServiceOf('api402', 0.05) });
    const request = { ...makeRequest('flights'), path: '/v1/data/flights/search' };
    const named = { ...request, headers: { ...request.headers, 'x-antseed-provider': 'api402' } };
    expect(router.selectPeer(named, [failing, healthy])?.peerId).toBe(healthy.peerId);
    expect(router.selectPeer(named, [failing])).toBeNull();
    // A pinned call is checked against policy only, and still reaches the named provider on its seller.
    expect(router.allowsPeerForPolicy(named, failing)).toBe(true);
  });

  it('prices a data call that names no provider at the provider the seller will serve it through', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } } });
    // The seller serves it through its first healthy provider on http-402 ($0.10). Its second ($0.01)
    // lists a token price for the service, which must not make it the one the seller is ranked by.
    const twoProviders = makePeer({
      peerId: '1'.repeat(40) as PeerInfo['peerId'],
      providers: ['first', 'second'],
      providerPricing: { second: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { flights: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } } },
      providerServiceApiProtocols: { first: { services: { flights: ['http-402'] } }, second: { services: { flights: ['http-402'] } } },
      providerServiceUnitBillingModels: {
        ...dataServiceOf('first', 0.1).providerServiceUnitBillingModels,
        ...dataServiceOf('second', 0.01).providerServiceUnitBillingModels,
      },
    });
    const single = makePeer({ peerId: '2'.repeat(40) as PeerInfo['peerId'], providers: ['api402'], ...dataServiceOf('api402', 0.05) });
    const dataRequest: SerializedHttpRequest = { ...makeRequest('flights'), path: '/v1/data/flights/search' };
    expect(router.selectPeer(dataRequest, [twoProviders, single])?.peerId).toBe(single.peerId);
    expect(router.selectPeer(dataRequest, [single, twoProviders])?.peerId).toBe(single.peerId);
  });

  it('ranks data sellers by their price per call, not by the token prices they list', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1_000, outputUsdPerMillion: 1_000 } } });
    const tokens = (usd: number) => ({ api402: { defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd }, services: { flights: { inputUsdPerMillion: usd, outputUsdPerMillion: usd } } } });
    // Token prices favour the first seller; the price per call, the only one a data call pays, the second.
    const dearer = makePeer({ peerId: '1'.repeat(40) as PeerInfo['peerId'], providers: ['api402'], providerPricing: tokens(0), ...dataServiceOf('api402', 0.01) });
    const cheaper = makePeer({ peerId: '2'.repeat(40) as PeerInfo['peerId'], providers: ['api402'], providerPricing: tokens(500), ...dataServiceOf('api402', 0.001) });
    const dataRequest: SerializedHttpRequest = { ...makeRequest('flights'), path: '/v1/data/flights/search' };
    expect(router.selectPeer(dataRequest, [dearer, cheaper])?.peerId).toBe(cheaper.peerId);
    expect(router.selectPeer(dataRequest, [cheaper, dearer])?.peerId).toBe(cheaper.peerId);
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
