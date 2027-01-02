import { describe, it, expect, vi } from 'vitest';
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

  it.each([
    ['venice-video', '/api/v1/video/queue', '/api/v1/video/retrieve', 'queue_id'],
    ['fal-video', '/fal/v1/video/queue', '/fal/v1/video/retrieve', 'request_id'],
  ])('reads the service of a %s retrieve from its header, and of its create from the body', (protocol, createPath, retrievePath, jobField) => {
    const router = new LocalRouter({ minReputation: 0 });
    const valid = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
    // A cached-input price over the input price is no valid price, so a request judged by it is refused.
    const invalid = { ...valid, cachedInputUsdPerMillion: 5 };
    const seller = (defaults: typeof valid, service: typeof valid) => makePeer({
      providers: ['other', 'video'],
      providerPricing: { other: { defaults: invalid }, video: { defaults, services: { 'vid-model': service } } },
      providerServiceApiProtocols: { video: { services: { 'vid-model': [protocol as 'fal-video'] } } },
    });
    const post = (path: string, body: Uint8Array, service?: string): SerializedHttpRequest => ({
      requestId: 'req-1',
      method: 'POST',
      path,
      headers: { 'content-type': 'application/json', 'x-antseed-provider': 'video', ...(service ? { 'x-antseed-service': service } : {}) },
      body,
    });
    const json = (fields: object) => new TextEncoder().encode(JSON.stringify(fields));
    const job = json({ [jobField]: 'job-1' });
    const judged = (req: SerializedHttpRequest, peer: PeerInfo) => [
      router.allowsPeerForPolicy(req, peer),
      router.allowsPeerForPricing(req, peer),
      router.explainPolicyRejection(req, peer) === null,
      router.selectPeer(req, [peer]) === peer,
    ];

    for (const [peer, allowed] of [[seller(invalid, valid), true], [seller(valid, invalid), false]] as const) {
      expect(judged(post(createPath, json({ model: 'vid-model', prompt: 'An ant' })), peer)).toEqual(Array(4).fill(allowed));
      expect(judged(post(retrievePath, job, 'vid-model'), peer)).toEqual(Array(4).fill(allowed));
    }

    // The same array and request ID under another service or path is read again.
    const peer = seller(invalid, valid);
    expect(router.allowsPeerForPolicy(post(retrievePath, job, 'other-model'), peer)).toBe(false);
    expect(router.allowsPeerForPolicy(post(retrievePath, job, 'vid-model'), peer)).toBe(true);
    expect(router.allowsPeerForPolicy(post(createPath, job, 'vid-model'), peer)).toBe(false);
  });

  it('holds only requests billed by tokens to the token caps, and every request to the minimum reputation', () => {
    const price = { inputUsdPerMillion: 9, outputUsdPerMillion: 9 };
    const unpriced = makePeer({
      providers: ['mixed'],
      providerPricing: { mixed: { defaults: price, services: { 'model-x': price } } },
      providerServiceApiProtocols: { mixed: { services: { 'model-x': ['openai-chat-completions', 'openai-audio-speech', 'fal-video', 'venice-video', 'openai-images'] } } },
    });
    const perUnit = (unit: 'input_characters' | 'video_seconds' | 'output_images') => ({ version: 1 as const, components: [{ unit, priceUsd: 0.001 }] });
    const peer = {
      ...unpriced,
      providerServiceUnitBillingModels: { mixed: { services: { 'model-x': {
        'openai-audio-speech': perUnit('input_characters'), 'fal-video': perUnit('video_seconds'), 'venice-video': perUnit('video_seconds'), 'openai-images': perUnit('output_images'),
      } } } },
    };
    // Each API needs its own unit price: speech and video have only each other's here.
    const wrongUnit = (path: string) => ({
      ...unpriced,
      providerServiceUnitBillingModels: { mixed: { services: { 'model-x': path === '/v1/audio/speech' ? { 'fal-video': perUnit('video_seconds') } : { 'openai-audio-speech': perUnit('input_characters') } } } },
    });
    const caps = [
      { inputUsdPerMillion: 10, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 1 },
      { inputUsdPerMillion: 1, outputUsdPerMillion: 10 },
      { inputUsdPerMillion: 10, outputUsdPerMillion: 1 },
    ];
    for (const [path, allowed] of [
      ['/v1/audio/speech', true],
      ['/fal/v1/video/queue', true],
      ['/fal/v1/video/retrieve', true],
      ['/api/v1/video/queue', true],
      ['/api/v1/video/retrieve', true],
      ['/v1/chat/completions', false],
      ['/v1/messages', false],
      ['/v1/images/generations', false],
    ] as const) {
      const body = new TextEncoder().encode(JSON.stringify({ model: 'model-x', input: 'Hi', prompt: 'An ant', duration: 5 }));
      const req: SerializedHttpRequest = { ...makeRequest('model-x'), body, path, headers: { 'content-type': 'application/json', 'x-antseed-provider': 'mixed', 'x-antseed-service': 'model-x' } };
      for (const defaults of caps) {
        const router = new LocalRouter({ minReputation: 0, maxPricing: { defaults } });
        // Without a unit price for it, a request is not billed per unit, so the token caps hold. Nor can the buyer send a video retrieve then.
        for (const [seller, expected] of [[peer, allowed], [unpriced, false], [wrongUnit(path), false]] as const) {
          const judged = [router.allowsPeerForPolicy(req, seller), router.allowsPeerForPricing(req, seller), router.explainPolicyRejection(req, seller) === null, router.selectPeer(req, [seller]) === seller];
          expect(judged, `${path} ${JSON.stringify(defaults)}`).toEqual(Array(4).fill(expected));
        }
      }
      const strict = new LocalRouter({ minReputation: 90 });
      expect([strict.allowsPeerForPolicy(req, peer), strict.selectPeer(req, [peer])], path).toEqual([false, null]);
    }
  });

  it('judges a request that names a provider by that provider alone, also when it selects a seller', () => {
    const price = { inputUsdPerMillion: 9, outputUsdPerMillion: 9 };
    const peer = makePeer({
      providers: ['speech', 'chat'],
      providerPricing: { speech: { defaults: price }, chat: { defaults: price } },
      providerServiceApiProtocols: { speech: { services: { 'model-x': ['openai-audio-speech'] } }, chat: { services: { 'model-x': ['openai-chat-completions'] } } },
      providerServiceUnitBillingModels: { speech: { services: { 'model-x': { 'openai-audio-speech': { version: 1, components: [{ unit: 'input_characters', priceUsd: 0.001 }] } } } } },
    });
    const router = new LocalRouter({ minReputation: 0, maxPricing: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } } });
    const speech = (headers: Record<string, string>): SerializedHttpRequest => ({
      ...makeRequest(), path: '/v1/audio/speech', headers: { 'content-type': 'application/json', ...headers }, body: new TextEncoder().encode(JSON.stringify({ model: 'model-x', input: 'Hi' })),
    });
    for (const [headers, allowed] of [
      [{}, true],
      [{ 'x-antseed-provider': ' ' }, true],
      [{ 'x-antseed-provider': 'speech' }, true],
      [{ 'X-Antseed-Provider': ' Speech ' }, true],
      [{ 'x-antseed-provider': 'chat' }, false],
      [{ 'x-antseed-provider': 'unknown' }, false],
    ] as Array<[Record<string, string>, boolean]>) {
      const req = speech(headers);
      expect([router.selectPeer(req, [peer]) === peer, router.allowsPeerForPricing(req, peer), router.allowsPeerForPolicy(req, peer)], JSON.stringify(headers)).toEqual(Array(3).fill(allowed));
    }
  });

  it('holds speech and video to the token caps when the unit prices do not cover the request', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } });
    const price = { inputUsdPerMillion: 9, outputUsdPerMillion: 9 };
    const seller = (protocol: 'fal-video' | 'venice-video' | 'openai-audio-speech', component: { unit: 'video_seconds' | 'input_characters'; match: Record<string, string> }) => makePeer({
      providers: ['media'],
      providerPricing: { media: { defaults: price } },
      providerServiceApiProtocols: { media: { services: { 'media-x': [protocol] } } },
      providerServiceCapabilities: { media: { services: { 'media-x': { video: { aspectRatios: ['16:9'] } } } } },
      providerServiceUnitBillingModels: { media: { services: { 'media-x': { [protocol]: { version: 1, components: [{ ...component, priceUsd: 0.1 }] } } } } },
    });
    const judged = (path: string, peer: PeerInfo, fields: object) => {
      const req = { ...makeRequest(), path, headers: { 'content-type': 'application/json', 'x-antseed-service': 'media-x' }, body: new TextEncoder().encode(JSON.stringify({ model: 'media-x', ...fields })) };
      return [router.allowsPeerForPolicy(req, peer), router.allowsPeerForPricing(req, peer), router.selectPeer(req, [peer]) === peer];
    };
    const yes = [true, true, true];
    const no = [false, false, false];
    const sharp = { unit: 'video_seconds' as const, match: { resolution: '1080p' } };
    for (const [protocol, path] of [['fal-video', '/fal/v1/video/queue'], ['venice-video', '/api/v1/video/queue']] as const) {
      expect(judged(path, seller(protocol, sharp), { prompt: 'An ant', duration: 5 })).toEqual(no);
      expect(judged(path, seller(protocol, sharp), { prompt: 'An ant', duration: 5, resolution: '480p' })).toEqual(no);
      expect(judged(path, seller(protocol, sharp), { prompt: 'An ant', duration: 5, resolution: '1080p' })).toEqual(yes);
      // The retrieve of an accepted video is free to send, whatever its create was priced by.
      expect(judged(path.replace('/queue', '/retrieve'), seller(protocol, sharp), { request_id: 'job-1', queue_id: 'job-1' })).toEqual(yes);
      // Priced per second, so a video needs a length. An unreadable one is left to billing, which says why.
      expect(judged(path, seller(protocol, sharp), { prompt: 'An ant', resolution: '1080p' })).toEqual(no);
      expect(judged(path, seller(protocol, sharp), { prompt: 'An ant', duration: 0 })).toEqual(yes);
    }
    // Only Venice prices a video without an aspect ratio at the seller's first one, as billing does.
    const wide = { unit: 'video_seconds' as const, match: { aspect_ratio: '16:9' } };
    expect(judged('/api/v1/video/queue', seller('venice-video', wide), { prompt: 'An ant', duration: 5 })).toEqual(yes);
    expect(judged('/fal/v1/video/queue', seller('fal-video', wide), { prompt: 'An ant', duration: 5 })).toEqual(no);
    expect(judged('/v1/audio/speech', seller('openai-audio-speech', { unit: 'input_characters', match: { model: 'other' } }), { input: 'Hi' })).toEqual(no);
    expect(judged('/v1/audio/speech', seller('openai-audio-speech', { unit: 'input_characters', match: { model: 'media-x' } }), { input: 'Hi' })).toEqual(yes);
  });

  it('judges a video request that names no provider by the provider serving its protocol', () => {
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } });
    const price = { inputUsdPerMillion: 9, outputUsdPerMillion: 9 };
    const peer = makePeer({
      providers: ['chat', 'fal'],
      providerPricing: { chat: { defaults: price, services: { 'video-x': price } }, fal: { defaults: price } },
      providerServiceApiProtocols: { chat: { services: { 'video-x': ['openai-chat-completions'] } }, fal: { services: { 'video-x': ['fal-video'] } } },
      providerServiceUnitBillingModels: { fal: { services: { 'video-x': { 'fal-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.1 }] } } } } },
      // A pinned request still reaches a provider whose own health check fails.
      providerServiceHealth: { fal: { services: { 'video-x': { status: 'failing', reason: 'timeout' } } } },
    });
    const body = new TextEncoder().encode(JSON.stringify({ model: 'video-x', prompt: 'An ant', duration: 5 }));
    expect(router.allowsPeerForPolicy({ ...makeRequest('video-x'), body, path: '/fal/v1/video/queue' }, peer)).toBe(true);
    expect(router.allowsPeerForPolicy(makeRequest('video-x'), peer)).toBe(false);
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

  it('holds a seller without a cached input price to the buyer cached max at its input price, which it bills', () => {
    const maxPricing = { defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 2 } };
    const router = new LocalRouter({ maxPricing });
    const priced = (inputUsdPerMillion: number) => makePeer({
      providerPricing: { anthropic: { defaults: { inputUsdPerMillion, outputUsdPerMillion: 5 } } },
    });

    expect(router.selectPeer(makeRequest(), [priced(5)])).toBeNull();
    expect(router.allowsPeerForPricing(makeRequest(), priced(5))).toBe(false);
    expect(router.explainPolicyRejection(makeRequest(), priced(5))).toBe('cached input price $5 over buyer cap $2');

    expect(router.allowsPeerForPricing(makeRequest(), priced(2))).toBe(true);
    const withoutCachedMax = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 20 } } });
    expect(withoutCachedMax.allowsPeerForPricing(makeRequest(), priced(5))).toBe(true);
  });

  it('reads a form once however many sellers it is judged for, and again when its body, boundary or request changes', () => {
    const prices = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
    const over = { inputUsdPerMillion: 9, outputUsdPerMillion: 9 };
    const router = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 2 } } });
    const sellers = ['1', '2', '3'].map((seed) => makePeer({
      peerId: seed.repeat(40) as PeerInfo['peerId'],
      providerPricing: { anthropic: { defaults: over, services: { cheap: prices, dear: over } } },
    }));
    const form = (model: string, boundary = 'b'): SerializedHttpRequest => ({
      ...makeRequest(),
      path: '/v1/images/edits',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: new TextEncoder().encode(`--b\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n--b--\r\n`),
    });
    const judge = (req: SerializedHttpRequest) => sellers.flatMap((seller) =>
      [router.allowsPeerForPolicy({ ...req }, seller), router.allowsPeerForPricing({ ...req }, seller)]);
    const decode = vi.spyOn(TextDecoder.prototype, 'decode');
    try {
      const request = form('cheap');
      expect(judge(request)).toEqual(Array(6).fill(true));
      const reads = decode.mock.contexts.filter((decoder) => (decoder as TextDecoder).encoding === 'windows-1252').length;
      expect(reads).toBe(1);
      expect(judge({ ...request, body: form('dear').body })).toEqual(Array(6).fill(false));
      // Under another boundary the same bytes name no model, so the provider's default price is judged.
      expect(judge({ ...request, headers: form('cheap', 'other').headers })).toEqual(Array(6).fill(false));
      // The next request may be written into the same array.
      expect(judge(request)).toEqual(Array(6).fill(true));
      request.body.set(form('dear ').body);
      expect(judge({ ...request, requestId: 'req-2' })).toEqual(Array(6).fill(false));
    } finally {
      decode.mockRestore();
    }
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

  it('judges the price of the model a JSON or multipart body names, in either field', async () => {
    const pricing = { anthropic: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'img-model': { inputUsdPerMillion: 9, outputUsdPerMillion: 9 } } } };
    const peer = makePeer({ providerPricing: pricing });
    const form = async (fields: Record<string, string>): Promise<SerializedHttpRequest> => {
      const data = new FormData();
      for (const [name, value] of Object.entries(fields)) data.set(name, value);
      data.set('image', new Blob([new Uint8Array([0x89, 0x50, 0xff, 0x00])], { type: 'image/png' }), 'ant.png');
      const encoded = new Response(data);
      return {
        ...makeRequest(),
        path: '/v1/images/edits',
        headers: { 'content-type': encoded.headers.get('content-type')! },
        body: new Uint8Array(await encoded.arrayBuffer()),
      };
    };
    const json = (fields: Record<string, string>): SerializedHttpRequest => ({ ...makeRequest(), body: new TextEncoder().encode(JSON.stringify(fields)) });
    const capped = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 2 } } });
    const open = new LocalRouter({ maxPricing: { defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 } } });
    for (const request of [
      await form({ model: 'img-model' }), await form({ service: 'img-model' }), await form({ model: ' img-model ' }),
      json({ model: 'img-model' }), json({ service: 'img-model' }),
    ]) {
      expect(capped.allowsPeerForPricing(request, peer)).toBe(false);
      expect(capped.explainPolicyRejection(request, peer)).toBe('input price $9 over buyer cap $2');
      expect(capped.selectPeer(request, [peer])).toBeNull();
      expect(open.allowsPeerForPricing(request, peer)).toBe(true);
    }
    // A body that names no model is judged at the provider's own price.
    for (const request of [await form({ prompt: 'An ant' }), json({ model: ' ' }), { ...makeRequest(), body: new Uint8Array() }]) {
      expect(capped.allowsPeerForPricing(request, peer)).toBe(true);
    }
  });

  it('reads a JSON or form request with headers in any case, with a node that exports no helper for it', async () => {
    vi.resetModules();
    vi.doMock('@antseed/node', async (original) => {
      const { headerValue: _header, requestBodyFields: _fields, ...released } = await original<typeof import('@antseed/node')>();
      return released;
    });
    try {
      const { LocalRouter: Router } = await import('./router.js');
      const router = new Router({ maxPricing: { defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 2 } } });
      const price = (usd: number) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd });
      const peer = makePeer({
        providers: ['dear', 'cheap'],
        providerPricing: { dear: { defaults: price(9) }, cheap: { defaults: price(1), services: { 'model-x': price(9), 'model-y': price(1) } } },
      });
      const json = (model: string) => JSON.stringify({ model });
      const form = (model: string) => `--b\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n--b--\r\n`;
      for (const [mime, encode] of [['application/json', json], ['multipart/form-data; boundary=b', form]] as const) {
        const allowed = (headers: Record<string, string>, model: string) =>
          router.allowsPeerForPricing({ ...makeRequest(), headers, body: new TextEncoder().encode(encode(model)) }, peer);
        for (const [type, provider] of [['content-type', 'x-antseed-provider'], ['Content-Type', 'X-Antseed-Provider'], ['CONTENT-TYPE', 'X-ANTSEED-PROVIDER']] as const) {
          expect(allowed({ [type]: mime, [provider]: 'cheap' }, 'model-y')).toBe(true);
          expect(allowed({ [type]: mime, [provider]: 'cheap' }, 'model-x')).toBe(false);
          expect(allowed({ [type]: mime, [provider]: 'dear' }, 'model-y')).toBe(false);
        }
      }
    } finally {
      vi.doUnmock('@antseed/node');
      vi.resetModules();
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
