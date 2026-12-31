import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { WORKER_E2E_CAPABILITY } from '../src/colony-pool/worker-crypto.js';
import type { FreeRouteLimiter } from '../src/free-route-limiter.js';
import { SellerBuyerLimiter } from '../src/payments/seller-buyer-limiter.js';
import { SellerFreeTierLimiter } from '../src/payments/seller-free-tier-limiter.js';
import { SellerRequestHandler, assertSingleRoutingService } from '../src/seller-request-handler.js';
import { BuyerRequestHandler, type BuyerRequestHandlerConfig } from '../src/buyer-request-handler.js';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { ConnectionState } from '../src/types/connection.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import type { PeerInfo } from '../src/types/peer.js';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import { decodeHttpRequest, decodeHttpResponse, encodeHttpRequest, encodeHttpResponseChunk } from '../src/proxy/request-codec.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { MessageType, PAYMENT_CODE_CHANNEL_EXHAUSTED } from '../src/types/protocol.js';
import { ANTSEED_ATTEST_PATH, type Prover, type SellerRequest } from '../src/interfaces/plugin.js';
import { ResourceOwnershipStore } from '../src/resources/resource-ownership-store.js';
import { captureUnitBillingContext, estimateUnitRequestCost } from '../src/billing/unit.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ATTEST_ID = 'antseed-verifier';
/** A free-tier screen that serves every request. */
const serveAll = () => ({ refusal: null, wouldRefuse: null, served: () => {} });
const ATTEST_ROUTE = `${ANTSEED_ATTEST_PATH}/${ATTEST_ID}`;

describe('completed-request seller payments', () => {
  const candidate = { id: 'model-a@a', model: 'model-a', pricing: { input: 1, cache_read: 1, output: 3 } };
  const body = { request: { messages: [{ role: 'user', content: 'Help with code' }] }, routing: { cost_quality_tradeoff: 5, candidates: [candidate] } };
  const routingHeaders = {};
  const result = { id: 'rank-1', object: 'routing.ranking', created: 1, router: { id: 'alpha', version: '1' }, ranked: [{ candidate_id: candidate.id }] };
  function setup(overrides: Record<string, unknown> = {}, routing = true, protocol = 'irp-suggest', others: Provider[] = []) {
    let spend = 0n;
    const provider = makeProvider(10, 10, { name: 'alpha', services: ['alpha-route', 'image'] });
    provider.serviceApiProtocols = routing ? { 'alpha-route': [protocol as 'irp-suggest'] } : {};
    provider.serviceUnitBillingModels = { 'alpha-route': { 'irp-suggest': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.001 }] } } };
    provider.pricing = { defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 }, services: { 'alpha-route': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } };
    provider.handleRequest = vi.fn(async request => ({ requestId: request.requestId, statusCode: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(result)) }));
    delete (provider as Partial<Provider>).handleRequestStream;
    const spm = makeSpmMock({
      recordSpend: vi.fn((_channel: string, amount: bigint) => { spend += amount; }),
      getCumulativeSpend: () => spend, getAcceptedCumulative: () => spend, ...overrides,
    });
    const frames: Uint8Array[] = [];
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() };
    const handler = makeSellerRequestHandler({ providers: [provider, ...others], sellerPaymentManager: spm, sessionTracker: null, channelsClient: {} as any, announcer: null, emit: () => false });
    const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), paymentMux as any);
    const send = async (requestId = 'fixed', patch: Partial<SerializedHttpRequest> = {}) => {
      await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
        requestId, method: 'POST', path: '/v1/routing/rank',
        headers: { 'content-type': 'application/json', ...routingHeaders },
        body: new TextEncoder().encode(JSON.stringify(body)), ...patch,
      }) });
      return responseFor(frames, requestId);
    };
    return { provider, spm, paymentMux, send };
  }
  it('charges exactly the fee for a well-formed ranking, with zero tokens', async () => {
    const harness = setup();
    expect((await harness.send()).statusCode).toBe(200);
    expect(harness.spm.recordSpend).toHaveBeenCalledWith('session-1', 1000n, undefined);
    expect(harness.paymentMux.sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({ lastRequestCost: '1000', inputTokens: '0', outputTokens: '0', billingUsage: { version: 1, units: { completed_requests: '1' } } }));
  });
  it('sends the reserve ceiling, not the stored accepted amount, as the NeedAuth deposit', async () => {
    const harness = setup({ getReserveMax: () => 5_000_000n });
    expect((await harness.send()).statusCode).toBe(200);
    expect(harness.paymentMux.sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({ deposit: '5000000' }));
  });
  it('serves the routing model list for free through the provider, under the authenticated buyer id', async () => {
    const harness = setup();
    const headers = { ...routingHeaders, 'X-Antseed-Buyer-Peer-Id': 'f'.repeat(40), 'X-Antseed-Free-Tier-Delegations': 'delegations' };
    expect((await harness.send('models', { method: 'GET', path: '/v1/routing/models', headers, body: new Uint8Array() })).statusCode).toBe(200);
    const forwarded = vi.mocked(harness.provider.handleRequest).mock.calls[0]![0];
    expect(forwarded.path).toBe('/v1/routing/models');
    // The buyer-sent copy (any casing) is replaced by the id from the authenticated connection.
    expect(forwarded.headers['x-antseed-buyer-peer-id']).toBe('b'.repeat(40));
    expect(Object.keys(forwarded.headers).filter(key => key.toLowerCase() === 'x-antseed-buyer-peer-id')).toEqual(['x-antseed-buyer-peer-id']);
    // Free-tier delegations are for the seller only and never reach a plugin.
    expect(Object.keys(forwarded.headers).map(key => key.toLowerCase())).not.toContain('x-antseed-free-tier-delegations');
    expect(harness.spm.recordSpend).not.toHaveBeenCalled();
    expect(harness.paymentMux.sendPaymentRequired).not.toHaveBeenCalled();
  });
  it('answers routing model-list requests with a 404 problem when the seller offers no router', async () => {
    const harness = setup({}, false);
    const response = await harness.send('none', { method: 'GET', path: '/v1/routing/models', headers: {}, body: new Uint8Array() });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toBe('application/problem+json');
    expect(JSON.parse(new TextDecoder().decode(response.body))).toMatchObject({ type: 'urn:irp:problem:invalid-request', status: 404 });
    expect(harness.provider.handleRequest).not.toHaveBeenCalled();
  });
  it('refuses routing requests, unpaid, while a provider has two services of the protocol', async () => {
    const harness = setup();
    harness.provider.services.unshift('added ');
    harness.provider.serviceApiProtocols!['added '] = ['irp-suggest'];
    expect((await harness.send('rank')).statusCode).toBe(400);
    expect((await harness.send('models', { method: 'GET', path: '/v1/routing/models', body: new Uint8Array() })).statusCode).toBe(404);
    expect(harness.provider.handleRequest).not.toHaveBeenCalled();
    expect(harness.spm.recordSpend).not.toHaveBeenCalled();
    expect(harness.paymentMux.sendPaymentRequired).not.toHaveBeenCalled();
  });
  it('refuses routing requests, unpaid, once the service or its price is no longer the one it started with', async () => {
    const at = (priceUsd: number) => ({ 'irp-suggest': { version: 1 as const, components: [{ unit: 'completed_requests' as const, priceUsd }] } });
    const changes: Array<(provider: Provider) => void> = [
      (provider) => { provider.serviceUnitBillingModels!['alpha-route'] = at(0.02); },
      (provider) => { provider.pricing.services!['alpha-route'] = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }; },
      (provider) => {
        provider.services.splice(0, 1, 'replacement ');
        provider.serviceApiProtocols!['replacement '] = ['irp-suggest'];
        provider.serviceUnitBillingModels!['replacement '] = at(0.02);
      },
    ];
    for (const change of changes) {
      const harness = setup();
      const headers = { 'content-type': 'application/json', 'x-antseed-provider': 'alpha' };
      expect((await harness.send('before', { headers })).statusCode).toBe(200);
      change(harness.provider);
      expect((await harness.send('after', { headers })).statusCode).toBe(400);
      expect((await harness.send('models', { method: 'GET', path: '/v1/routing/models', body: new Uint8Array() })).statusCode).toBe(404);
      expect(vi.mocked(harness.spm.recordSpend).mock.calls.map(([, amount]) => amount)).toEqual([1000n]);
      expect(harness.provider.handleRequest).toHaveBeenCalledOnce();
    }
  });
  it('refuses routing requests, unpaid, once buyers could take its provider for another', async () => {
    const harness = setup({}, true, 'irp-suggest', [makeProvider(1, 1, { name: 'beta', services: ['model-a'] })]);
    const headers = { 'content-type': 'application/json', 'x-antseed-provider': 'alpha' };
    expect((await harness.send('before', { headers })).statusCode).toBe(200);
    (harness.provider as { name: string }).name = 'BETA';
    expect((await harness.send('after', { headers })).statusCode).toBe(400);
    expect((await harness.send('models', { method: 'GET', path: '/v1/routing/models', body: new Uint8Array() })).statusCode).toBe(404);
    expect(vi.mocked(harness.spm.recordSpend).mock.calls.map(([, amount]) => amount)).toEqual([1000n]);
    expect(harness.provider.handleRequest).toHaveBeenCalledOnce();
  });
  it('serves a routing service in any spelling of its protocol, as it is listed', async () => {
    const harness = setup({}, true, ' IRP-SUGGEST ');
    expect((await harness.send('rank')).statusCode).toBe(200);
    expect(harness.spm.recordSpend).toHaveBeenCalledWith('session-1', 1000n, undefined);
  });
  it('allows at most one routing service per seller', () => {
    const routing = (name: string, service: string) => Object.assign(makeProvider(0, 0, { name, services: [service] }), { serviceApiProtocols: { [service]: ['irp-suggest'] } }) as Provider;
    expect(() => assertSingleRoutingService([routing('alpha', 'route')])).not.toThrow();
    expect(() => assertSingleRoutingService([routing('alpha', 'route'), routing('beta', 'other')])).toThrow('at most one irp-suggest routing service');
    // Counted as buyers count it: in any spelling, and a service that is only described.
    const spelled = Object.assign(routing('beta', 'other'), { serviceApiProtocols: { other: [' IRP-SUGGEST '] } }) as unknown as Provider;
    const described = Object.assign(routing('beta', 'other'), { services: [] }) as Provider;
    for (const second of [spelled, described]) expect(() => assertSingleRoutingService([routing('alpha', 'route'), second])).toThrow('at most one irp-suggest routing service');
  });
  it('does not rate limit routing model-list requests; the router limits its own list', async () => {
    const harness = setup();
    const statuses: number[] = [];
    for (let index = 0; index < 12; index += 1) {
      statuses.push((await harness.send(`models-${index}`, { method: 'GET', path: '/v1/routing/models', headers: routingHeaders, body: new Uint8Array() })).statusCode);
    }
    expect(statuses.every(status => status === 200)).toBe(true);
    expect(harness.provider.handleRequest).toHaveBeenCalledTimes(12);
  });
  it('negotiates once before execution and allows retrying that request ID', async () => {
    let hasSession = false;
    const harness = setup({ hasSession: () => hasSession });
    expect((await harness.send()).statusCode).toBe(402);
    expect(harness.provider.handleRequest).not.toHaveBeenCalled();
    expect(harness.paymentMux.sendPaymentRequired).toHaveBeenCalledOnce();
    hasSession = true;
    expect((await harness.send()).statusCode).toBe(200);
    expect(harness.provider.handleRequest).toHaveBeenCalledOnce();
  });
  it('rejects the next request after the confirmed reserve is spent', async () => {
    const harness = setup({ getReserveMax: () => 1000n });
    expect((await harness.send('first')).statusCode).toBe(200);
    expect((await harness.send('second')).statusCode).toBe(402);
    expect(harness.provider.handleRequest).toHaveBeenCalledOnce();
    expect(harness.spm.recordSpend).toHaveBeenCalledWith('session-1', 1000n, undefined);
  });
  it('does not charge a malformed ranking, so the buyer and seller stay in agreement', async () => {
    const harness = setup();
    vi.mocked(harness.provider.handleRequest).mockImplementation(async request => ({ requestId: request.requestId, statusCode: 200, headers: {}, body: new TextEncoder().encode('{}') }));
    expect((await harness.send('opaque')).statusCode).toBe(200);
    expect(harness.spm.recordSpend).toHaveBeenCalledWith('session-1', 0n, undefined);
    expect(harness.paymentMux.sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({ lastRequestCost: '0', billingUsage: { version: 1, units: { completed_requests: '0' } } }));
  });
  it('uses ordinary concurrent dispatch for paid routing requests', async () => {
    const harness = setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(harness.provider.handleRequest).mockImplementation(async request => {
      await gate;
      return { requestId: request.requestId, statusCode: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(result)) };
    });
    const first = harness.send('active');
    const second = harness.send('concurrent');
    try {
      await vi.waitFor(() => expect(harness.provider.handleRequest).toHaveBeenCalledTimes(2));
    } finally {
      release();
      await Promise.all([first, second]);
    }
    expect((await first).statusCode).toBe(200);
    expect((await second).statusCode).toBe(200);
    expect(harness.spm.recordSpend).toHaveBeenCalledTimes(2);
  });
  it('does not charge requests rejected by the provider', async () => {
    const harness = setup();
    vi.mocked(harness.provider.handleRequest).mockImplementation(async request => ({ requestId: request.requestId, statusCode: 400, headers: {}, body: new TextEncoder().encode('{}') }));
    expect((await harness.send()).statusCode).toBe(400);
    expect(harness.spm.recordSpend).toHaveBeenCalledWith('session-1', 0n, undefined);
    expect(harness.paymentMux.sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({ lastRequestCost: '0', billingUsage: { version: 1, units: { completed_requests: '0' } } }));
  });
  it('preserves concurrent inference after a completed-request purchase', async () => {
    const harness = setup();
    expect((await harness.send('route-attempt')).statusCode).toBe(200);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const handleRequestStream = vi.fn(async (request: SerializedHttpRequest) => {
      await gate;
      return { requestId: request.requestId, statusCode: 200, headers: {}, body: new TextEncoder().encode('{}') };
    });
    harness.provider.handleRequestStream = handleRequestStream;
    const request = { path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'image' })) };
    const first = harness.send('first', request);
    const second = harness.send('second', request);
    try {
      await vi.waitFor(() => expect(handleRequestStream).toHaveBeenCalledTimes(2));
    } finally {
      release();
      await Promise.all([first, second]);
    }
  });
  it('reports each paid charge to the provider that served it', async () => {
    const harness = setup({}, false);
    const onRequestCharged = vi.fn();
    harness.provider.onRequestCharged = onRequestCharged;
    vi.mocked(harness.provider.handleRequest).mockImplementation(async request => ({
      requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } })),
    }));
    const response = await harness.send('chat-1', {
      path: '/v1/chat/completions', headers: { 'content-type': 'application/json', 'x-antseed-provider': 'alpha' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'image', messages: [{ role: 'user', content: 'hi' }] })),
    });
    expect(response.statusCode).toBe(200);
    // 1000 × $10/M + 500 × $10/M = $0.015
    expect(onRequestCharged).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'chat-1', service: 'image', costUsdc: 15_000n, inputTokens: 1000, outputTokens: 500,
    }));
  });
  it('keeps legacy image charges and v1 reports unchanged on a mixed seller', async () => {
    const harness = setup();
    harness.provider.pricing = { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } };
    harness.provider.serviceApiProtocols = { ...harness.provider.serviceApiProtocols, image: ['openai-images'] };
    harness.provider.serviceUnitBillingModels = { ...harness.provider.serviceUnitBillingModels, image: { 'openai-images': {
      version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }],
    } } };
    harness.provider.handleRequestStream = undefined;
    vi.mocked(harness.provider.handleRequest).mockImplementation(async request => ({
      requestId: request.requestId, statusCode: 200, headers: {},
      body: new TextEncoder().encode(JSON.stringify({ data: [{ b64_json: 'aGVsbG8=' }, { b64_json: 'd29ybGQ=' }] })),
    }));
    const response = await harness.send('legacy-image', {
      path: '/v1/images/generations', headers: { 'content-type': 'application/json', 'x-antseed-provider': 'alpha' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'image', prompt: 'A tree', n: 2 })),
    });
    expect(response.statusCode).toBe(200);
    expect(harness.spm.recordSpend).toHaveBeenCalledWith('session-1', 80_000n, expect.anything());
    expect(harness.paymentMux.sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({
      lastRequestCost: '80000', billingUsage: { version: 1, units: { output_images: '2' } },
    }));
  });
  describe('streamed image and speech answers', () => {
    const encoder = new TextEncoder();
    function unitHarness() {
      const harness = setup();
      harness.provider.services = ['alpha-route', 'image', 'speech'];
      harness.provider.pricing = { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } };
      harness.provider.serviceApiProtocols = { ...harness.provider.serviceApiProtocols, image: ['openai-images'], speech: ['openai-audio-speech'] };
      harness.provider.serviceUnitBillingModels = {
        ...harness.provider.serviceUnitBillingModels,
        image: { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] } },
        speech: { 'openai-audio-speech': { version: 1, components: [{ unit: 'input_characters', priceUsd: 0.000015 }] } },
      };
      harness.provider.handleRequestStream = undefined;
      return harness;
    }
    /** An answer the upstream streams as server-sent events, as OpenAI streams images and speech. */
    const streamed = (events: Array<Record<string, unknown>>) => async (request: SerializedHttpRequest) => ({
      requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' },
      body: encoder.encode(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('')),
    });
    const imageStream = (prefix: string, images: number) => streamed([
      { type: `${prefix}.partial_image`, b64_json: 'cGFydA==', partial_image_index: 0 },
      ...Array.from({ length: images }, () => ({ type: `${prefix}.completed`, b64_json: 'aW1hZ2U=' })),
    ]);
    const json = (body: unknown) => encoder.encode(JSON.stringify(body));
    const headers = { 'content-type': 'application/json', 'x-antseed-provider': 'alpha' };
    function multipart(fields: Array<[string, string]>) {
      const parts = fields.map(([name, value]) => `--b0undary\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
      const file = '--b0undary\r\nContent-Disposition: form-data; name="image"; filename="in.png"\r\nContent-Type: image/png\r\n\r\nPNG\r\n';
      return { body: encoder.encode(`${parts.join('')}${file}--b0undary--\r\n`), headers: { 'content-type': 'multipart/form-data; boundary=b0undary', 'x-antseed-provider': 'alpha' } };
    }
    async function expectBilled(harness: ReturnType<typeof unitHarness>, request: Partial<SerializedHttpRequest>, images: number) {
      const response = await harness.send('streamed', request);
      expect(response.statusCode).toBe(200);
      expect(harness.spm.recordSpend).toHaveBeenCalledWith('session-1', BigInt(images * 40_000), expect.anything());
      expect(harness.paymentMux.sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({ billingUsage: { version: 1, units: { output_images: String(images) } } }));
    }

    it('bills a streamed image request for the final images it delivered, from the chunks it streamed', async () => {
      const harness = unitHarness();
      // As a relay streams it: chunks cut mid-event, then the whole body once the stream is done.
      harness.provider.handleRequestStream = vi.fn(async (request: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
        const answer = await imageStream('image_generation', 2)(request);
        callbacks.onResponseStart({ ...answer, body: new Uint8Array(0) });
        const half = Math.floor(answer.body.length / 2);
        for (const data of [answer.body.subarray(0, half), answer.body.subarray(half)]) callbacks.onResponseChunk({ requestId: request.requestId, data, done: false });
        callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
        return answer;
      });
      await expectBilled(harness, { path: '/v1/images/generations', headers, body: json({ model: 'image', prompt: 'A tree', n: 2, stream: true, partial_images: 1 }) }, 2);
      expect(harness.provider.handleRequest).not.toHaveBeenCalled();
    });

    it('bills a streamed image edit for the final images it delivered', async () => {
      const harness = unitHarness();
      vi.mocked(harness.provider.handleRequest).mockImplementation(imageStream('image_edit', 2));
      await expectBilled(harness, { path: '/v1/images/edits', ...multipart([['model', 'image'], ['prompt', 'A tree'], ['n', '2'], ['stream', 'true']]) }, 2);
    });

    it('bills no more streamed images than the request asked for', async () => {
      const harness = unitHarness();
      vi.mocked(harness.provider.handleRequest).mockImplementation(imageStream('image_generation', 3));
      await expectBilled(harness, { path: '/v1/images/generations', headers, body: json({ model: 'image', prompt: 'A tree', stream: true }) }, 1);
    });

    /** An MP3: three 417-byte MPEG-1 layer III frames (128 kbps, 44.1 kHz). */
    const mp3 = new Uint8Array(417 * 3);
    for (let frame = 0; frame < 3; frame++) mp3.set([0xff, 0xfb, 0x90, 0x00], frame * 417);
    /** OpenAI's speech events: the audio in base64 deltas, cut mid-frame, then the done event with the usage. */
    const speechEvents = [mp3.subarray(0, 100), mp3.subarray(100, 700), mp3.subarray(700)]
      .map((bytes): Record<string, unknown> => ({ type: 'speech.audio.delta', audio: Buffer.from(bytes).toString('base64') }))
      .concat({ type: 'speech.audio.done', usage: { input_tokens: 3, output_tokens: 40, total_tokens: 43 } });
    const speechSse = { path: '/v1/audio/speech', headers, body: json({ model: 'speech', input: 'Hello there', voice: 'alloy', stream_format: 'sse' }) };

    it('bills a speech request streamed as events for its characters, from the chunks it streamed', async () => {
      const harness = unitHarness();
      harness.provider.handleRequestStream = vi.fn(async (request: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
        const answer = await streamed(speechEvents)(request);
        callbacks.onResponseStart({ ...answer, body: new Uint8Array(0) });
        const third = Math.floor(answer.body.length / 3);
        for (const data of [answer.body.subarray(0, third), answer.body.subarray(third, 2 * third), answer.body.subarray(2 * third)]) {
          callbacks.onResponseChunk({ requestId: request.requestId, data, done: false });
        }
        callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
        return answer;
      });
      const response = await harness.send('speech', speechSse);
      expect(response.statusCode).toBe(200);
      expect(harness.provider.handleRequest).not.toHaveBeenCalled();
      // 11 characters at $0.000015: 165 micro-USDC.
      expect(harness.spm.recordSpend).toHaveBeenCalledWith('session-1', 165n, undefined);
      expect(harness.paymentMux.sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({ billingUsage: { version: 1, units: { input_characters: '11' } } }));
    });

    it('bills nothing for a speech stream that ends before its done event', async () => {
      const harness = unitHarness();
      vi.mocked(harness.provider.handleRequest).mockImplementation(streamed(speechEvents.slice(0, -1)));
      const response = await harness.send('speech', speechSse);
      expect(response.statusCode).toBe(200);
      expect(vi.mocked(harness.spm.recordSpend).mock.calls.map(([, amount]) => amount)).toEqual([0n]);
    });

    it('serves and bills a speech request that asks for the audio itself', async () => {
      const harness = unitHarness();
      vi.mocked(harness.provider.handleRequest).mockImplementation(async (request) => ({
        requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'audio/mpeg' }, body: mp3,
      }));
      const response = await harness.send('speech', { path: '/v1/audio/speech', headers, body: json({ model: 'speech', input: 'Hello there', voice: 'alloy', stream_format: 'audio' }) });
      expect(response.statusCode).toBe(200);
      expect(harness.paymentMux.sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({ billingUsage: { version: 1, units: { input_characters: '11' } } }));
    });
  });
});

function makeProvider(inputUsdPerMillion: number, outputUsdPerMillion: number, opts: {
  name: string;
  services: string[];
  servicePricing?: Record<string, { inputUsdPerMillion: number; outputUsdPerMillion: number; cachedInputUsdPerMillion?: number }>;
  serviceApiProtocols?: Provider['serviceApiProtocols'];
  serviceUnitBillingModels?: Provider['serviceUnitBillingModels'];
}): Provider {
  return {
    name: opts.name,
    services: opts.services,
    pricing: {
      defaults: { inputUsdPerMillion, outputUsdPerMillion },
      ...(opts.servicePricing ? { services: opts.servicePricing } : {}),
    },
    ...(opts.serviceApiProtocols ? { serviceApiProtocols: opts.serviceApiProtocols } : {}),
    ...(opts.serviceUnitBillingModels ? { serviceUnitBillingModels: opts.serviceUnitBillingModels } : {}),
    maxConcurrency: 1,
    async handleRequest(_req) {
      return {
        requestId: 'test',
        statusCode: 200,
        headers: {},
        body: new Uint8Array(0),
      };
    },
    getCapacity() {
      return { current: 0, max: 1 };
    },
  };
}

function makeSpmMock(overrides: Record<string, unknown> = {}): any {
  let inFlight = 0;
  return {
    hasSession: () => true,
    getChannelByPeer: () => ({ sessionId: 'session-1', authMax: '1000000' }),
    recordSpend: vi.fn(),
    getCumulativeSpend: () => 0n,
    getAcceptedCumulative: () => 0n,
    getEffectiveReserveMax() {
      return this.getReserveMax();
    },
    async refreshReserveMaxFromChain() {
      return this.getEffectiveReserveMax();
    },
    isChannelBlocked: () => false,
    getPaymentRequirements: () => ({ minBudgetPerRequest: '10000', suggestedAmount: '1000000' }),
    waitForPendingAuths: async () => {},
    awaitAcceptedAtLeast: async () => false,
    settleSession: vi.fn(async () => {}),
    beginBillableRequest: vi.fn(() => { inFlight += 1; }),
    endBillableRequest: vi.fn(() => { inFlight -= 1; }),
    hasInFlightRequests: () => inFlight > 0,
    hasClosingChannel: () => false,
    waitForClosingChannel: async () => false,
    isTopUpRunning: () => false,
    isTopUpPendingFor: () => false,
    waitForTopUp: async () => true,
    askAfterRestart: () => false,
    // The real one waits for in-flight requests, then settles.
    closeSessionWhenIdle(buyerPeerId: string) {
      return this.settleSession(buyerPeerId);
    },
    ...oneOffSpmMock(),
    ...overrides,
  };
}

/**
 * One-off channel state for a seller payment manager mock. By default every
 * video create already has its own open channel covering 10 USDC; pass
 * `{ opened: false }` to get the 402 + plan path first.
 */
function oneOffSpmMock(options: { opened?: boolean; reserve?: bigint } = {}) {
  const opened = options.opened ?? true;
  const channels = new Map<string, { sessionId: string; requestCount: number; reserve: bigint }>();
  const plans = new Map<string, unknown>();
  const key = (buyer: string, requestId: string) => `${buyer}:${requestId}`;
  const open = (buyer: string, requestId: string, reserve = options.reserve ?? 10_000_000n) => {
    const channel = { sessionId: `one-off-${requestId}`, requestCount: 0, reserve };
    channels.set(key(buyer, requestId), channel);
    return channel;
  };
  const byId = (channelId: string) => [...channels.values()].find((channel) => channel.sessionId === channelId);
  return {
    oneOffPlans: plans,
    openOneOff: open,
    registerOneOffPlan: vi.fn((buyer: string, requestId: string, plan: unknown): number | null => { plans.set(key(buyer, requestId), plan); return null; }),
    oneOffRetryAfterSeconds: vi.fn((): number | null => null),
    videoJobHold: vi.fn((): { code: string; retryAfterSeconds: number; limit?: number } | null => null),
    markOneOffCreateAccepted: vi.fn(),
    getOneOffChannelForRequest: (buyer: string, requestId: string) => channels.get(key(buyer, requestId))
      ?? (opened ? open(buyer, requestId) : null),
    claimOneOffChannel: (channelId: string) => {
      const channel = byId(channelId);
      if (!channel || channel.requestCount > 0) return false;
      channel.requestCount = 1;
      return true;
    },
    isOneOffChannel: (channelId: string) => byId(channelId) != null,
    closeOneOffChannel: vi.fn(async () => true),
    getChannel: (channelId: string) => {
      const channel = byId(channelId);
      return channel ? { sessionId: channelId, status: 'active', previousConsumption: channel.reserve.toString() } : null;
    },
    getReserveMax(channelId: string) {
      return byId(channelId)?.reserve ?? 1_000_000n;
    },
    oneOffChannelCovers(channelId: string, amount: bigint) {
      return (byId(channelId)?.reserve ?? 1_000_000n) >= amount;
    },
    fundOneOffCreate: vi.fn(async () => true),
    oneOffCreateAcceptable: (channelId: string) => byId(channelId) != null,
  };
}

function makeConn(sentFrames: Uint8Array[]): any {
  return {
    send(frame: Uint8Array) {
      sentFrames.push(frame);
    },
    on: () => {},
    hasRemoteCapability: () => false,
    remoteAddress: '203.0.113.7',
  };
}

/** Every response sent for `requestId`, oldest first. A streamed answer's chunks are their own frames; its start is the response. */
function responsesFor(frames: Uint8Array[], requestId: string) {
  return frames.flatMap((frame) => {
    const message = decodeFrame(frame).message;
    return message?.type === MessageType.HttpResponse ? [decodeHttpResponse(message.payload)] : [];
  }).filter(response => response.requestId === requestId);
}

/** The latest response sent for `requestId`, if any. */
function responseFor(frames: Uint8Array[], requestId: string) {
  return responsesFor(frames, requestId).at(-1);
}

const formBoundary = 'form-boundary';
type Part = [headers: string, content: string];
const text = (name: string, value: string): Part => [`Content-Disposition: form-data; name="${name}"`, value];
/** A multipart form request's headers and body. */
const form = (parts: Part[]) => ({
  headers: { 'content-type': `multipart/form-data; boundary=${formBoundary}` },
  body: new TextEncoder().encode(`${parts.map(([headers, content]) => `--${formBoundary}\r\n${headers}\r\n\r\n${content}\r\n`).join('')}--${formBoundary}--\r\n`),
});

function makeSellerRequestHandler(
  deps: Omit<ConstructorParameters<typeof SellerRequestHandler>[0], 'identity'>,
): SellerRequestHandler {
  return new SellerRequestHandler({
    identity: { peerId: 's'.repeat(40), privateKey: new Uint8Array(32).fill(7) } as any,
    ...deps,
  });
}

it('does not charge a native video on acceptance or JSON status, preserves buyer ownership, and serves follow-ups without budget', async () => {
  const provider = makeProvider(0, 0, {
    name: 'venice', services: ['video'], serviceApiProtocols: { video: ['venice-video'] },
    serviceUnitBillingModels: { video: { 'venice-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.1 }] } } },
  });
  const owners = new Map<string, string>();
  provider.handleRequest = vi.fn(async request => {
    expect(request.headers['X-Antseed-Buyer-Peer-Id']).toBeUndefined();
    const buyer = request.headers['x-antseed-buyer-peer-id']!;
    const isCreate = request.path.endsWith('/queue');
    if (isCreate) owners.set('task', buyer);
    const statusCode = owners.get('task') === buyer ? 200 : 403;
    return { requestId: request.requestId, statusCode, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(isCreate ? { queue_id: 'task', status: 'QUEUED' } : { status: 'COMPLETED' })) };
  });
  let paid = true;
  const recordSpend = vi.fn();
  const sendNeedAuth = vi.fn();
  const handler = makeSellerRequestHandler({
    providers: [provider], sellerPaymentManager: makeSpmMock({ recordSpend, hasSession: () => paid }),
    channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false,
    resourceOwnershipStore: new ResourceOwnershipStore(join(mkdtempSync(join(tmpdir(), 'antseed-resources-')), 'metering.db')),
  });
  const frames: Uint8Array[] = [];
  const payment = { sendNeedAuth, sendPaymentRequired: vi.fn() } as any;
  const buyer = 'b'.repeat(40);
  const { mux } = handler.handleConnection(makeConn(frames), buyer, payment);
  const request = (method: string, path: string): SerializedHttpRequest => ({ requestId: `${method}-${frames.length}`, method, path,
    headers: { 'content-type': 'application/json', 'x-antseed-service': 'video', 'X-Antseed-Buyer-Peer-Id': 'spoofed', 'x-antseed-buyer-peer-id': 'spoofed' }, body: Buffer.from(JSON.stringify(path.endsWith('/queue') ? { model: 'video', duration: '8s' } : { model: 'video', queue_id: 'task' })) });
  await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest(request('POST', '/api/v1/video/queue')) });
  // Acceptance charges nothing; the price is charged when the video is delivered.
  expect(recordSpend.mock.calls.every(([, cost]) => cost === 0n)).toBe(true);
  expect(sendNeedAuth.mock.calls.some(([payload]) => payload.billingUsage)).toBe(false);
  recordSpend.mockClear();
  sendNeedAuth.mockClear();
  paid = false;
  for (const method of ['POST', 'POST']) {
    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: frames.length + 1, payload: encodeHttpRequest(request(method, '/api/v1/video/retrieve')) });
    expect(decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload).statusCode).toBe(200);
  }
  // A JSON COMPLETED status is not a delivery; only a checked MP4 stream is
  // (covered end to end in video-reserve-flow.test.ts).
  expect(recordSpend.mock.calls.every(([, cost]) => cost === 0n)).toBe(true);
  expect(sendNeedAuth.mock.calls.some(([payload]) => payload.billingUsage)).toBe(false);
  expect(payment.sendPaymentRequired).not.toHaveBeenCalled();
  const other = handler.handleConnection(makeConn(frames), 'c'.repeat(40), payment);
  await other.mux.handleFrame({ type: MessageType.HttpRequest, messageId: 10, payload: encodeHttpRequest(request('POST', '/api/v1/video/retrieve')) });
  expect(decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload).statusCode).toBe(404);
  expect(owners.get('task')).toBe(buyer);
  expect(provider.handleRequest).toHaveBeenCalledTimes(3);
});

it('charges a multipart request the price of its own service, and nothing for a free one on a paid provider', async () => {
  const boundary = 'form-boundary';
  const provider = makeProvider(10, 20, {
    name: 'images',
    services: ['priced', 'at-default', 'free'],
    servicePricing: { priced: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, free: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
  });
  provider.handleRequest = vi.fn(async request => ({
    requestId: request.requestId,
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 1000 } })),
  }));
  const recordSpend = vi.fn();
  const handler = makeSellerRequestHandler({ providers: [provider], sellerPaymentManager: makeSpmMock({ recordSpend, getReserveMax: () => 1_000_000n }), channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false });
  const frames: Uint8Array[] = [];
  const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
  const serve = async (model: string) => {
    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: frames.length + 1,
      payload: encodeHttpRequest({
        requestId: model,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: new TextEncoder().encode(`--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n--${boundary}--\r\n`),
      }),
    });
    return frames
      .map(frame => decodeFrame(frame)!.message)
      .filter(message => message.type === MessageType.HttpResponse)
      .map(message => decodeHttpResponse(message.payload))
      .find(answer => answer.requestId === model)!.statusCode;
  };

  expect(await serve('priced')).toBe(200);
  expect(recordSpend.mock.calls.map(([channel, amount]) => [channel, amount])).toEqual([['session-1', 3000n]]);
  expect(await serve('at-default')).toBe(200);
  expect(recordSpend.mock.calls.map(([channel, amount]) => [channel, amount])).toEqual([['session-1', 3000n], ['session-1', 30000n]]);
  expect(await serve('free')).toBe(200);
  expect(recordSpend.mock.calls.map(([channel, amount]) => [channel, amount])).toEqual([['session-1', 3000n], ['session-1', 30000n]]);
  expect(vi.mocked(provider.handleRequest).mock.calls.map(([request]) => request.headers['x-antseed-service'])).toEqual(['priced', 'at-default', 'free']);
});

describe('charges for requests whose fields every reader reads alike', () => {

  /** An image seller priced per image by quality, on top of token prices, with every charge and provider call recorded. */
  function imageSeller() {
    const provider = makeProvider(0, 0, {
      name: 'images',
      services: ['image-model', 'chat-model'],
      servicePricing: { 'chat-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
      serviceApiProtocols: { 'image-model': ['openai-images'], 'chat-model': ['openai-chat-completions'] },
      serviceUnitBillingModels: { 'image-model': { 'openai-images': { version: 1, components: [
        { unit: 'output_images', priceUsd: 0.01, match: { quality: 'low' } },
        { unit: 'output_images', priceUsd: 0.04, match: { quality: 'high' } },
        { unit: 'output_images', priceUsd: 0.02, match: { quality: 'auto' } },
        { unit: 'output_images', priceUsd: 0.012, match: { input_images: '1' } },
        { unit: 'output_images', priceUsd: 0.024, match: { input_images: '2' } },
      ] } } },
    });
    const received: Array<{ headers: Record<string, string>; body: Uint8Array }> = [];
    provider.handleRequest = vi.fn(async request => {
      received.push({ headers: { ...request.headers }, body: request.body });
      const answer = request.headers['x-antseed-service'] === 'image-model'
        ? { data: [{ b64_json: 'a' }, { b64_json: 'b' }] }
        : { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 1000 } };
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(answer)) };
    });
    const recordSpend = vi.fn();
    const handler = makeSellerRequestHandler({ providers: [provider], sellerPaymentManager: makeSpmMock({ recordSpend, getReserveMax: () => 1_000_000n }), channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false });
    const frames: Uint8Array[] = [];
    const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
    let sent = 0;
    const serve = async (path: string, request: { headers: Record<string, string>; body: Uint8Array }) => {
      const requestId = `request-${sent += 1}`;
      await mux.handleFrame({ type: MessageType.HttpRequest, messageId: sent, payload: encodeHttpRequest({ requestId, method: 'POST', path, ...request }) });
      const response = frames.map(frame => decodeFrame(frame)!.message)
        .filter(message => message.type === MessageType.HttpResponse)
        .map(message => decodeHttpResponse(message.payload))
        .find(answer => answer.requestId === requestId)!;
      return { status: response.statusCode, code: response.statusCode === 200 ? undefined : JSON.parse(new TextDecoder().decode(response.body)).error.code as string };
    };
    return { serve, received, charges: () => recordSpend.mock.calls.map(([, amount]) => amount as bigint) };
  }

  it('charges a multipart image request by its one quality and count, the values its provider receives', async () => {
    const { serve, received, charges } = imageSeller();
    const upload: Part = ['Content-Disposition: form-data; name="audio"; filename="voice.wav"\r\nContent-Type: audio/wav', 'RIFF'];

    expect(await serve('/v1/images/edits', form([text('model', 'image-model'), text('quality', 'high'), text('n', '2'), upload]))).toEqual({ status: 200 });
    expect(charges()).toEqual([80_000n]);
    expect(await serve('/v1/images/edits', form([text('model', 'image-model'), text('quality', 'low'), text('n', '2')]))).toEqual({ status: 200 });
    expect(charges()).toEqual([80_000n, 20_000n]);

    // What the provider was handed, read by a parser the seller does not share: the values that were charged.
    const read = await Promise.all(received.map(async ({ headers, body }) => {
      const fields = await new Response(body, { headers: { 'content-type': headers['content-type']! } }).formData();
      return Object.fromEntries(['model', 'quality', 'n'].map(name => [name, fields.getAll(name)]));
    }));
    expect(read).toEqual([
      { model: ['image-model'], quality: ['high'], n: ['2'] },
      { model: ['image-model'], quality: ['low'], n: ['2'] },
    ]);
  });

  it('charges an edit for the image files it sends, and calls no provider for a count it does not price', async () => {
    const { serve, received, charges } = imageSeller();
    const image = (name: string): Part => [`Content-Disposition: form-data; name="${name}"; filename="a.png"\r\nContent-Type: image/png`, 'PNG'];

    expect(await serve('/v1/images/edits', form([text('model', 'image-model'), text('quality', 'high'), text('n', '2'), image('image')]))).toEqual({ status: 200 });
    expect(await serve('/v1/images/edits', form([text('model', 'image-model'), text('quality', 'high'), text('n', '2'), image('image[]'), image('mask')]))).toEqual({ status: 200 });
    expect(charges()).toEqual([104_000n, 128_000n]);

    expect(await serve('/v1/images/edits', form([text('model', 'image-model'), text('quality', 'high'), image('image[]'), image('image[]'), image('image[]')])))
      .toEqual({ status: 400, code: 'invalid_billing_request' });
    expect(charges()).toHaveLength(2);
    expect(received).toHaveLength(2);

    // The provider reads the path in any letter case, so billing does too.
    expect(await serve('/v1/IMAGES/EDITS', form([text('model', 'image-model'), text('quality', 'high'), text('n', '2'), image('image')]))).toEqual({ status: 200 });
    expect(await serve('/v1/IMAGES/EDITS', form([text('model', 'image-model'), text('quality', 'high'), image('image[]'), image('image[]'), image('image[]')])))
      .toEqual({ status: 400, code: 'invalid_billing_request' });
    expect(charges()).toEqual([104_000n, 128_000n, 104_000n]);
    expect(received).toHaveLength(3);
  });

  it.each<[string, string]>([
    ['an unquoted name', 'Content-Disposition: form-data; name=image; filename="a.png"'],
    ['upper-case parameter names', 'Content-Disposition: form-data; NAME="image"; FILENAME="a.png"'],
    ['an extended filename', "Content-Disposition: form-data; name=\"image\"; filename*=UTF-8''a.png"],
  ])('counts an edit image with %s alike on buyer and seller', async (_name, disposition) => {
    const { serve, charges } = imageSeller();
    const request = form([text('model', 'image-model'), text('quality', 'high'), [`${disposition}\r\nContent-Type: image/png`, 'PNG']]);
    // What the buyer prices from the body it sends, before the seller writes it again.
    const buyer = captureUnitBillingContext({
      sellerPeerId: 'a'.repeat(40), provider: 'images', service: 'image-model', serviceApiProtocol: 'openai-images',
      request: { requestId: 'buyer', method: 'POST', path: '/v1/images/edits', ...request },
    });
    expect(buyer.context.attributes?.input_images).toBe('1');
    const model = { version: 1 as const, components: [
      { unit: 'output_images' as const, priceUsd: 0.04, match: { quality: 'high' } },
      { unit: 'output_images' as const, priceUsd: 0.012, match: { input_images: '1' } },
    ] };
    expect(estimateUnitRequestCost(model, buyer.context, buyer.requestUsage)).toBe(52_000n);
    expect(await serve('/v1/images/edits', request)).toEqual({ status: 200 });
    expect(charges()).toEqual([52_000n]);
  });

  it.each<[string, Part[], string]>([
    ['a quality sent twice, the higher one last', [text('quality', 'low'), text('quality', 'high')], 'repeated_field'],
    ['a quality sent twice, the higher one first', [text('quality', 'high'), text('quality', 'low')], 'repeated_field'],
    ['a count sent twice', [text('quality', 'low'), text('n', '1'), text('n', '2')], 'repeated_field'],
    ['a quality billing would not read, sent as a file', [['Content-Disposition: form-data; name="quality"; filename=""', 'high']], 'invalid_billing_field'],
    ['a quality billing would not read, over the field limit', [text('quality', `high${' '.repeat(4096)}`)], 'invalid_billing_field'],
    ['a quality under another spelling', [text('Quality', 'high')], 'invalid_billing_field'],
    ['a quality under two spellings', [text('quality', 'low'), text('Quality', 'high')], 'invalid_billing_field'],
    ['a count billing would not read', [text('quality', 'low'), text('n', '4abc')], 'invalid_billing_field'],
    ['a parameter key padded with a control byte', [text('quality', 'low'), ['Content-Disposition: form-data; name="decoy"; name\x1f="quality"', 'high']], 'unsupported_multipart_body'],
  ])('charges nothing and calls no provider for a multipart image request with %s', async (_name, parts, code) => {
    const { serve, received, charges } = imageSeller();
    expect(await serve('/v1/images/edits', form([text('model', 'image-model'), ...parts]))).toEqual({ status: 400, code });
    expect(charges()).toEqual([]);
    expect(received).toEqual([]);
  });

  // Some form parser reads each of these parts as the field in brackets; the seller writes only the name it read.
  it.each<[string, Part[], bigint, Record<string, string[]>]>([
    ['a part billing reads as "user" (quality)', [['Content-Disposition: form-data; filenamename="quality"; name="user"', 'low'], text('quality', 'high')], 40_000n, { quality: ['high'], user: ['low'] }],
    ['a part whose other header quotes a disposition line (quality)', [text('quality', 'low'), ['X-Note: content-disposition: form-data; name="quality"\r\nContent-Disposition: form-data; name="prompt"', 'high']], 10_000n, { quality: ['low'], prompt: ['high'] }],
    ['an escaped quote hiding a name (quality)', [text('quality', 'low'), ['Content-Disposition: form-data; name="decoy"; foo="a\\\\"; bar="x; name=quality; y"', 'high']], 10_000n, { quality: ['low'], decoy: ['high'] }],
    ['an extra parameter on the quality', [['Content-Disposition: form-data; name="quality"; x=a/b', 'low']], 10_000n, { quality: ['low'] }],
  ])('charges a multipart image request with %s by the value its provider receives', async (_name, parts, charge, expected) => {
    const { serve, received, charges } = imageSeller();
    expect(await serve('/v1/images/edits', form([text('model', 'image-model'), ...parts]))).toEqual({ status: 200 });
    expect(charges()).toEqual([charge]);
    const fields = await new Response(received[0]!.body, { headers: { 'content-type': received[0]!.headers['content-type']! } }).formData();
    expect(Object.fromEntries(Object.keys(expected).map((name) => [name, fields.getAll(name)]))).toEqual(expected);
  });

  it.each(['/v1/images/./generations', '/v1/chat/completions/../../images/generations', '//v1/images/generations', '/v1/images/generations/'])(
    'charges nothing and calls no provider for an image request on the path %s, which billing would not price',
    async (path) => {
      const { serve, received, charges } = imageSeller();
      const body = new TextEncoder().encode('{"model":"image-model"}');
      expect(await serve(path, { headers: { 'content-type': 'application/json' }, body })).toEqual({ status: 400, code: 'invalid_request_path' });
      expect(charges()).toEqual([]);
      expect(received).toEqual([]);
      expect(await serve('/v1/images/generations', { headers: { 'content-type': 'application/json' }, body })).toEqual({ status: 200 });
      expect(charges()).toEqual([20_000n]);
    },
  );

  it('charges a JSON image request with a count sent twice by the one count its provider receives', async () => {
    const { serve, received, charges } = imageSeller();
    const body = new TextEncoder().encode('{"model":"image-model","quality":"low","n":1,"n":2}');
    expect(await serve('/v1/images/generations', { headers: { 'content-type': 'application/json' }, body })).toEqual({ status: 200 });
    expect(charges()).toEqual([20_000n]);
    expect(JSON.parse(new TextDecoder().decode(received[0]!.body))).toEqual({ model: 'image-model', quality: 'low', n: 2 });
  });

  it.each<[string, string]>([
    ['a count sent in two letter cases', '{"model":"image-model","quality":"low","n":1,"N":2}'],
    ['a quality sent in two letter cases', '{"model":"image-model","Quality":"high","quality":"low","n":2}'],
    ['a quality only in another letter case', '{"model":"image-model","Quality":"high","n":2}'],
    ['a count only in another letter case', '{"model":"image-model","quality":"low","N":8}'],
    ['a quality in a list', '{"model":"image-model","quality":["high"],"n":2}'],
    ['a count billing would not read', '{"model":"image-model","quality":"low","n":"4abc"}'],
  ])('charges nothing and calls no provider for a JSON image request with %s', async (_name, body) => {
    const { serve, received, charges } = imageSeller();
    const json = (text: string) => ({ headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(text) });
    expect(await serve('/v1/images/generations', json(body))).toEqual({ status: 400, code: 'invalid_billing_field' });
    expect(charges()).toEqual([]);
    expect(received).toEqual([]);
    expect(await serve('/v1/images/generations', json('{"model":"image-model","quality":"low","n":2}'))).toEqual({ status: 200 });
    expect(charges()).toEqual([20_000n]);
  });

  it.each<[string, Record<string, string>]>([
    ['text, as a browser fetch sends', { 'content-type': 'text/plain;charset=UTF-8' }],
    ['a form, as curl -d sends', { 'content-type': 'application/x-www-form-urlencoded' }],
    ['JSON', { 'content-type': 'application/json' }],
  ])('charges a JSON request labelled %s the price of its service, and hands it to the provider as JSON', async (_name, headers) => {
    const { serve, received, charges } = imageSeller();
    const body = new TextEncoder().encode(JSON.stringify({ model: 'chat-model', messages: [{ role: 'user', content: '&model=image-model&' }] }));
    expect(await serve('/v1/chat/completions', { headers, body })).toEqual({ status: 200 });
    expect(charges()).toEqual([3000n]);
    expect(received.map(request => [request.headers['content-type'], request.headers['x-antseed-service'], request.body])).toEqual([['application/json', 'chat-model', body]]);
  });
});

describe('native video job ownership', () => {
  it('authorizes Venice downloads against the queue owner without charging for bytes', async () => {
    const provider = makeProvider(0, 0, {
      name: 'venice', services: ['video'], serviceApiProtocols: { video: ['venice-video'] },
      serviceUnitBillingModels: { video: { 'venice-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.1 }] } } },
    });
    provider.handleRequest = vi.fn(async request => ({ requestId: request.requestId, statusCode: 206, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('video') }));
    const dbPath = join(mkdtempSync(join(tmpdir(), 'antseed-video-download-')), 'metering.db');
    let store = new ResourceOwnershipStore(dbPath);
    store.recordAcceptedCreate('venice-video', 'job', 'b'.repeat(40));
    store.close();
    store = new ResourceOwnershipStore(dbPath);
    const recordSpend = vi.fn();
    const handler = makeSellerRequestHandler({ providers: [provider], sellerPaymentManager: makeSpmMock({ recordSpend, hasSession: () => false }), channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false, resourceOwnershipStore: store });
    try {
      for (const buyer of ['b'.repeat(40), 'c'.repeat(40)]) {
        const frames: Uint8Array[] = [];
        const payment = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
        const { mux } = handler.handleConnection(makeConn(frames), buyer, payment);
        const request = { requestId: buyer, method: 'POST', path: '/api/v1/video/retrieve', headers: { 'content-type': 'application/json', 'x-antseed-service': 'video' }, body: new TextEncoder().encode(JSON.stringify({ model: 'video', queue_id: 'job' })) };
        await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest(request) });
        expect(decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload).statusCode).toBe(buyer.startsWith('b') ? 206 : 404);
        expect(payment.sendNeedAuth).not.toHaveBeenCalled();
        expect(payment.sendPaymentRequired).not.toHaveBeenCalled();
      }
      expect(provider.handleRequest).toHaveBeenCalledTimes(1);
      expect(recordSpend).not.toHaveBeenCalled();
    } finally { store.close(); }
  });
  it('keeps video polls and downloads outside token-based buyer limits', async () => {
    const provider = makeProvider(0, 0, {
      name: 'venice', services: ['video'], serviceApiProtocols: { video: ['venice-video'] },
      serviceUnitBillingModels: { video: { 'venice-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.1 }] } } },
    });
    provider.handleRequest = vi.fn(async request => ({ requestId: request.requestId, statusCode: 206, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('video') }));
    const store = new ResourceOwnershipStore(join(mkdtempSync(join(tmpdir(), 'antseed-video-limits-')), 'metering.db'));
    store.recordAcceptedCreate('venice-video', 'job', 'b'.repeat(40));
    const handler = makeSellerRequestHandler({
      providers: [provider], sellerPaymentManager: makeSpmMock({ hasSession: () => false }), channelsClient: {} as any,
      sessionTracker: null, announcer: null, emit: () => false, resourceOwnershipStore: store,
      sellerBuyerLimiter: new SellerBuyerLimiter({ maxTokensPerBuyer: 1_000 }, () => null),
    });
    try {
      const frames: Uint8Array[] = [];
      const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
      for (let i = 1; i <= 4; i++) {
        const request = { requestId: `poll-${i}`, method: 'POST', path: '/api/v1/video/retrieve', headers: { 'content-type': 'application/json', 'x-antseed-service': 'video' }, body: new TextEncoder().encode(JSON.stringify({ model: 'video', queue_id: 'job' })) };
        await mux.handleFrame({ type: MessageType.HttpRequest, messageId: i, payload: encodeHttpRequest(request) });
        expect(decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload).statusCode).toBe(206);
      }
    } finally { store.close(); }
  });
  const buyer = 'b'.repeat(40);
  const other = 'c'.repeat(40);
  const pricing = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.1 }] };

  function setup(
    dbPath = join(mkdtempSync(join(tmpdir(), 'antseed-resources-')), 'metering.db'),
    taskIds = ['task-1', 'task-2'],
    spmOverrides: Record<string, unknown> = {},
  ) {
    const provider = makeProvider(0, 0, {
      name: 'venice', services: ['video'], serviceApiProtocols: { video: ['venice-video'] },
      serviceUnitBillingModels: { video: { 'venice-video': pricing } },
    });
    const creates: string[] = [];
    provider.handleRequest = vi.fn(async request => {
      const id = request.method === 'POST' && request.path.endsWith('/queue') ? taskIds[creates.push(request.requestId) - 1]! : 'task-1';
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ queue_id: id, status: 'PENDING' })) };
    });
    const recordSpend = vi.fn();
    const store = new ResourceOwnershipStore(dbPath);
    // One channel per buyer: accepted videos keep their price reserved on it.
    const spm = makeSpmMock({
      recordSpend,
      getChannelByPeer: (peer: string) => ({ sessionId: peer === buyer ? 'session-1' : `session-${peer.slice(0, 8)}`, authMax: '1000000' }),
      ...spmOverrides,
    });
    const handler = makeSellerRequestHandler({
      providers: [provider], sellerPaymentManager: spm,
      channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false,
      resourceOwnershipStore: store,
    });
    const frames: Uint8Array[] = [];
    const payment = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
    const connections = new Map<string, ReturnType<SellerRequestHandler['handleConnection']>>();
    let messageId = 0;
    const send = async (peer: string, method: string, path: string, body: object = {}, headers: Record<string, string> = {}) => {
      const connection = connections.get(peer) ?? handler.handleConnection(makeConn(frames), peer, payment);
      connections.set(peer, connection);
      messageId += 1;
      const request: SerializedHttpRequest = { requestId: `r-${messageId}`, method, path, headers: { 'content-type': 'application/json', 'x-antseed-service': 'video', ...headers }, body: Buffer.from(JSON.stringify(body)) };
      await connection.mux.handleFrame({ type: MessageType.HttpRequest, messageId, payload: encodeHttpRequest(request) });
      return decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload);
    };
    const create = (peer: string, headers: Record<string, string> = {}, body: object = { model: 'video', duration: '8s' }) => send(peer, 'POST', '/api/v1/video/queue', body, headers);
    return { provider, recordSpend, store, send, create, payment, dbPath, settleSession: spm.settleSession };
  }

  it('rejects polls from buyers that did not create the job, without calling upstream', async () => {
    const { provider, send, create, store } = setup();
    expect((await create(buyer)).statusCode).toBe(200);
    const denied = await send(other, 'POST', '/api/v1/video/retrieve', { model: 'video', queue_id: 'task-1' });
    expect(denied.statusCode).toBe(404);
    expect(JSON.parse(new TextDecoder().decode(denied.body)).error.code).toBe('resource_not_found');
    expect((await send(other, 'POST', '/api/v1/video/retrieve', { model: 'video', queue_id: 'unknown' })).statusCode).toBe(404);
    expect(provider.handleRequest).toHaveBeenCalledTimes(1);
    expect((await send(buyer, 'POST', '/api/v1/video/retrieve', { model: 'video', queue_id: 'task-1' })).statusCode).toBe(200);
    store.close();
  });

  it('does not charge for a video whose owner cannot be saved', async () => {
    const { create, send, recordSpend, store } = setup();
    vi.spyOn(store, 'recordAcceptedCreate').mockImplementation(() => { throw new Error('disk full'); });
    const response = await create(buyer);
    expect(response.statusCode).toBe(503);
    expect(JSON.parse(new TextDecoder().decode(response.body)).error.code).toBe('resource_ownership_unavailable');
    expect(recordSpend.mock.calls.every(([, cost]) => cost === 0n)).toBe(true);
    expect((await send(buyer, 'POST', '/api/v1/video/retrieve', { model: 'video', queue_id: 'task-1' })).statusCode).toBe(404);
    store.close();
  });

  it('keeps ownership across a seller restart', async () => {
    const first = setup();
    await first.create(buyer);
    first.store.close();
    const restarted = setup(first.dbPath);
    expect((await restarted.send(buyer, 'POST', '/api/v1/video/retrieve', { model: 'video', queue_id: 'task-1' })).statusCode).toBe(200);
    expect((await restarted.send(other, 'POST', '/api/v1/video/retrieve', { model: 'video', queue_id: 'task-1' })).statusCode).toBe(404);
    restarted.store.close();
  });

  it.each([[false, false], [false, true], [true, false], [true, true]])('fetches a video from the provider that made it when names change, creator first: %s, provider IDs: %s', async (creatorFirst, announceProviderIds) => {
    const video = (name: string) => {
      const upstream = makeProvider(0, 0, { name, services: ['video'], serviceApiProtocols: { video: ['venice-video'] }, serviceUnitBillingModels: { video: { 'venice-video': pricing } } });
      upstream.handleRequest = vi.fn(async request => ({
        requestId: request.requestId, statusCode: name === 'alpha' ? 200 : 404, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"queue_id":"task-1","status":"PENDING"}'),
      }));
      return upstream as { name: string } & Provider;
    };
    const [creator, second] = [video('alpha'), video('beta')];
    const store = new ResourceOwnershipStore(join(mkdtempSync(join(tmpdir(), 'antseed-resources-')), 'metering.db'));
    const handler = makeSellerRequestHandler({
      providers: creatorFirst ? [creator, second] : [second, creator], announceProviderIds, sellerPaymentManager: makeSpmMock(),
      channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false, resourceOwnershipStore: store,
    });
    const alpha = handler.announcedProviderName('alpha');
    const frames: Uint8Array[] = [];
    let messageId = 0;
    const send = async (path: string, body: object, peer = buyer) => {
      const { mux } = handler.handleConnection(makeConn(frames), peer, { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
      const requestId = `r-${++messageId}`;
      await mux.handleFrame({ type: MessageType.HttpRequest, messageId, payload: encodeHttpRequest({
        requestId, method: 'POST', path, headers: { 'content-type': 'application/json', 'x-antseed-service': 'video', 'x-antseed-provider': alpha }, body: Buffer.from(JSON.stringify({ model: 'video', ...body })),
      }) });
      return responseFor(frames, requestId)!.statusCode;
    };
    const create = () => send('/api/v1/video/queue', { duration: '8s' });
    const retrieve = (peer?: string) => send('/api/v1/video/retrieve', { queue_id: 'task-1' }, peer);
    try {
      expect([await create(), await retrieve()]).toEqual([200, 200]);
      second.name = 'alpha';
      expect([await retrieve(), await create()]).toEqual([200, 400]);
      creator.name = 'gamma';
      expect([await retrieve(), await retrieve(other)]).toEqual([200, 404]);
      expect(second.handleRequest).not.toHaveBeenCalled();
      expect(creator.handleRequest).toHaveBeenCalledTimes(4);
    } finally { store.close(); }
  });

  it.each([false, true])('refuses a create whose upstream returns the ID of an earlier job, and keeps that job with its buyer and provider, provider IDs: %s', async (announceProviderIds) => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'antseed-resources-')), 'metering.db');
    const video = (name: string) => {
      const upstream = makeProvider(0, 0, { name, services: ['video'], serviceApiProtocols: { video: ['venice-video'] }, serviceUnitBillingModels: { video: { 'venice-video': pricing } } });
      upstream.handleRequest = vi.fn(async request => ({
        requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"queue_id":"task-1","status":"PENDING"}'),
      }));
      return upstream;
    };
    let messageId = 0;
    const start = () => {
      const [alpha, beta] = [video('AlPhA'), video('beta')];
      const store = new ResourceOwnershipStore(dbPath);
      const spm = makeSpmMock();
      const handler = makeSellerRequestHandler({
        providers: [alpha, beta], announceProviderIds, sellerPaymentManager: spm,
        channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false, resourceOwnershipStore: store,
      });
      const frames: Uint8Array[] = [];
      const send = async (peer: string, named: Provider, path: string, body: object) => {
        const { mux } = handler.handleConnection(makeConn(frames), peer, { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
        const requestId = `r-${++messageId}`;
        await mux.handleFrame({ type: MessageType.HttpRequest, messageId, payload: encodeHttpRequest({
          requestId, method: 'POST', path,
          headers: { 'content-type': 'application/json', 'x-antseed-service': 'video', 'x-antseed-provider': handler.announcedProviderName(named.name).toUpperCase() },
          body: Buffer.from(JSON.stringify({ model: 'video', ...body })),
        }) });
        return responseFor(frames, requestId)!.statusCode;
      };
      return {
        alpha, beta, store, spm,
        create: (peer: string, named: Provider) => send(peer, named, '/api/v1/video/queue', { duration: '8s' }),
        retrieve: (peer: string, named: Provider) => send(peer, named, '/api/v1/video/retrieve', { queue_id: 'task-1' }),
      };
    };
    const first = start();
    expect(await first.create(buyer, first.alpha)).toBe(200);
    expect(first.spm.markOneOffCreateAccepted.mock.calls).toEqual([['one-off-r-1']]);
    first.store.close();
    const { alpha, beta, store, spm, create, retrieve } = start();
    try {
      expect(await retrieve(buyer, alpha)).toBe(200);
      expect(await create(other, beta)).toBe(503);
      expect(spm.markOneOffCreateAccepted).not.toHaveBeenCalled();
      expect(spm.closeOneOffChannel.mock.calls).toEqual([['one-off-r-3', 'duplicate video job']]);
      expect(store.getPendingCharge('venice-video', 'task-1', buyer)?.channelId).toBe('one-off-r-1');
      expect(store.getPendingCharge('venice-video', 'task-1', other)).toBeNull();
      expect([await retrieve(buyer, alpha), await retrieve(other, beta)]).toEqual([200, 404]);
      expect(alpha.handleRequest).toHaveBeenCalledTimes(2);
      expect(beta.handleRequest).toHaveBeenCalledOnce();
    } finally { store.close(); }
  });

  it.each(['its unit price', 'its service'])('delivers a job after the provider drops %s, and accepts no new one', async (dropped) => {
    const { provider, send, create, store } = setup();
    try {
      expect((await create(buyer)).statusCode).toBe(200);
      Object.assign(provider, { serviceUnitBillingModels: {} }, dropped === 'its service' ? { services: ['other-model'], serviceApiProtocols: { 'other-model': ['openai-chat-completions'] } } : {});
      const retrieve = (peer: string) => send(peer, 'POST', '/api/v1/video/retrieve', { model: 'video', queue_id: 'task-1' });
      expect([(await retrieve(buyer)).statusCode, (await retrieve(other)).statusCode]).toEqual([200, 404]);
      expect((await create(buyer)).statusCode).toBeGreaterThanOrEqual(400);
      expect(provider.handleRequest).toHaveBeenCalledTimes(2);
    } finally { store.close(); }
  });

  it('does not charge or remember upstream rejections as accepted jobs', async () => {
    const { provider, recordSpend, create, store } = setup();
    provider.handleRequest = vi.fn(async request => ({
      requestId: request.requestId, statusCode: 400, headers: {}, body: Buffer.from('{"error":{"message":"Invalid parameters"}}'),
    }));
    try {
      expect((await create(buyer)).statusCode).toBe(400);
      expect(provider.handleRequest).toHaveBeenCalledTimes(1);
      expect(recordSpend.mock.calls.every(([, amount]) => amount === 0n)).toBe(true);
      expect(store.getPendingCharge('venice-video', 'task-1', buyer)).toBeNull();
    } finally {
      store.close();
    }
  });

  describe('one-off video channels', () => {
    const newDbPath = () => join(mkdtempSync(join(tmpdir(), 'antseed-resources-')), 'metering.db');
    const bigVideo = { model: 'video', duration: '20s' };
    const bodyOf = (response: { body: Uint8Array }) => JSON.parse(new TextDecoder().decode(response.body));
    const channelsClient = {
      getFirstSignCap: async () => 1_000_000n,
      getTopUpSettledThresholdBps: async () => 6_500n,
    } as any;

    function setupOneOff(spmOverrides: Record<string, unknown> = {}, opened = false) {
      const oneOff = oneOffSpmMock({ opened });
      const provider = makeProvider(0, 0, {
        name: 'venice', services: ['video'], serviceApiProtocols: { video: ['venice-video'] },
        serviceUnitBillingModels: { video: { 'venice-video': pricing } },
      });
      let jobs = 0;
      provider.handleRequest = vi.fn(async request => ({
        requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ queue_id: `task-${++jobs}`, status: 'PENDING' })),
      }));
      const store = new ResourceOwnershipStore(newDbPath());
      const settleSession = vi.fn(async () => {});
      const recordSpend = vi.fn();
      const spm = makeSpmMock({ recordSpend, settleSession, ...oneOff, ...spmOverrides });
      const handler = makeSellerRequestHandler({
        providers: [provider], sellerPaymentManager: spm, channelsClient,
        sessionTracker: null, announcer: null, emit: () => false, resourceOwnershipStore: store,
      });
      const frames: Uint8Array[] = [];
      const payment = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
      const { mux } = handler.handleConnection(makeConn(frames), buyer, payment);
      let messageId = 0;
      const create = async (requestId: string, body: object = { model: 'video', duration: '8s' }) => {
        messageId += 1;
        await mux.handleFrame({ type: MessageType.HttpRequest, messageId, payload: encodeHttpRequest({
          requestId, method: 'POST', path: '/api/v1/video/queue',
          headers: { 'content-type': 'application/json', 'x-antseed-service': 'video' },
          body: Buffer.from(JSON.stringify(body)),
        }) });
        return decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload);
      };
      return { provider, store, spm, oneOff, create, payment, recordSpend, settleSession };
    }

    it('offers a one-off channel plan without starting the job or touching the session channel', async () => {
      const { provider, create, spm, recordSpend, settleSession, store } = setupOneOff({ getCumulativeSpend: () => 100_000n });
      try {
        const response = await create('video-1', bigVideo);
        expect(response.statusCode).toBe(402);
        expect(bodyOf(response)).toMatchObject({
          error: 'payment_required',
          code: 'one_off_channel_required',
          oneOffPlan: {
            openingReserveAmount: '1000000',
            requiredCumulativeAmount: '650000',
            requestCost: '2000000',
          },
        });
        expect(spm.registerOneOffPlan).toHaveBeenCalledWith(buyer, 'video-1', expect.objectContaining({ requestCost: '2000000' }));
        expect(provider.handleRequest).not.toHaveBeenCalled();
        expect(recordSpend).not.toHaveBeenCalled();
        expect(settleSession).not.toHaveBeenCalled();
      } finally { store.close(); }
    });

    it('answers a create the provider refuses before offering a channel, so it costs nothing', async () => {
      const { provider, create, spm, recordSpend, store } = setupOneOff();
      provider.checkRequest = vi.fn(request => JSON.parse(new TextDecoder().decode(request.body)).duration === '20s'
        ? { statusCode: 422, code: 'invalid_video_duration', message: 'duration must be the source length in whole seconds, rounded down: 12' }
        : null);
      try {
        const refused = await create('video-1', bigVideo);
        expect(refused.statusCode).toBe(422);
        expect(bodyOf(refused)).toEqual({ error: { code: 'invalid_video_duration', message: 'duration must be the source length in whole seconds, rounded down: 12' } });
        expect(spm.registerOneOffPlan).not.toHaveBeenCalled();
        expect(provider.handleRequest).not.toHaveBeenCalled();
        expect(recordSpend).not.toHaveBeenCalled();
        // An accepted create is priced by its duration as usual.
        const accepted = await create('video-2', { model: 'video', duration: '12s' });
        expect(accepted.statusCode).toBe(402);
        expect(bodyOf(accepted).oneOffPlan.requestCost).toBe('1200000');
      } finally { store.close(); }
    });

    it('answers 500 when the provider check throws, without offering a channel', async () => {
      const { provider, create, spm, store } = setupOneOff();
      provider.checkRequest = () => { throw new Error('boom'); };
      try {
        const response = await create('video-1', bigVideo);
        expect(response.statusCode).toBe(500);
        expect(bodyOf(response).error.code).toBe('request_check_failed');
        expect(spm.registerOneOffPlan).not.toHaveBeenCalled();
      } finally { store.close(); }
    });

    it('needs no serious fee when the video fits under the first-sign cap', async () => {
      const { create, store } = setupOneOff();
      try {
        const response = await create('video-small', { model: 'video', duration: '5s' });
        expect(bodyOf(response).oneOffPlan).toEqual({
          openingReserveAmount: '500000',
          requiredCumulativeAmount: '0',
          requestCost: '500000',
        });
      } finally { store.close(); }
    });

    it('offers a one-off channel even without a session, and ignores the session reserve', async () => {
      const { create, store } = setupOneOff({ hasSession: () => false, getEffectiveReserveMax: () => 0n });
      try {
        const response = await create('video-1', bigVideo);
        expect(response.statusCode).toBe(402);
        expect(bodyOf(response).code).toBe('one_off_channel_required');
      } finally { store.close(); }
    });

    it('starts the create once its one-off channel is open, and records the charge against it', async () => {
      const { provider, create, oneOff, store, payment } = setupOneOff();
      try {
        expect((await create('video-1', bigVideo)).statusCode).toBe(402);
        oneOff.openOneOff(buyer, 'video-1');
        const response = await create('video-1', bigVideo);
        expect(response.statusCode).toBe(200);
        expect(provider.handleRequest).toHaveBeenCalledOnce();
        expect(store.getPendingCharge('venice-video', 'task-1', buyer)).toMatchObject({ channelId: 'one-off-video-1', amount: 2_000_000n });
        expect(payment.sendNeedAuth).not.toHaveBeenCalled();
      } finally { store.close(); }
    });

    it('refuses to reuse a one-off channel for a second create', async () => {
      const { provider, create, oneOff, store } = setupOneOff();
      try {
        oneOff.openOneOff(buyer, 'video-1');
        expect((await create('video-1')).statusCode).toBe(200);
        const replay = await create('video-1');
        expect(replay.statusCode).toBe(409);
        expect(bodyOf(replay).error.code).toBe('one_off_channel_used');
        expect(provider.handleRequest).toHaveBeenCalledOnce();
      } finally { store.close(); }
    });

    it('refuses a one-off channel whose reserve does not cover the price', async () => {
      const { provider, create, oneOff, store } = setupOneOff();
      try {
        oneOff.openOneOff(buyer, 'video-1', 1_999_999n);
        const response = await create('video-1', bigVideo);
        expect(response.statusCode).toBe(409);
        expect(bodyOf(response).error.code).toBe('one_off_channel_mismatch');
        expect(provider.handleRequest).not.toHaveBeenCalled();
      } finally { store.close(); }
    });

    it('closes the one-off channel when the provider does not accept the create', async () => {
      const { provider, create, spm, store } = setupOneOff({}, true);
      provider.handleRequest = vi.fn(async request => ({
        requestId: request.requestId, statusCode: 400, headers: {}, body: Buffer.from('{"error":{"message":"Invalid parameters"}}'),
      }));
      try {
        expect((await create('video-1')).statusCode).toBe(400);
        expect(spm.closeOneOffChannel).toHaveBeenCalledWith('one-off-video-1', 'video not accepted');
      } finally { store.close(); }
    });

    it('closes the one-off channel when the provider throws', async () => {
      const { provider, create, spm, store } = setupOneOff({}, true);
      provider.handleRequest = vi.fn(async () => { throw new Error('upstream down'); });
      try {
        expect((await create('video-1')).statusCode).toBe(500);
        expect(spm.closeOneOffChannel).toHaveBeenCalledWith('one-off-video-1', 'video create failed');
      } finally { store.close(); }
    });

    it.each([undefined, 'auto', '0s', '-1s'])('rejects an unbillable video with duration %s before offering a channel', async (duration) => {
      const { provider, create, spm, store } = setupOneOff();
      try {
        const response = await create('video-1', { model: 'video', duration });
        expect(response.statusCode).toBe(400);
        expect(bodyOf(response).error.code).toBe('invalid_billing_request');
        expect(spm.registerOneOffPlan).not.toHaveBeenCalled();
        expect(provider.handleRequest).not.toHaveBeenCalled();
      } finally { store.close(); }
    });

    it('holds back a buyer with too many unproven channels: a 429 with Retry-After, no plan and no chain reads', async () => {
      const firstSignCap = vi.spyOn(channelsClient, 'getFirstSignCap');
      const { provider, create, spm, store } = setupOneOff({ oneOffRetryAfterSeconds: vi.fn(() => 120) });
      try {
        const response = await create('video-1', bigVideo);
        expect(response.statusCode).toBe(429);
        expect(response.headers['retry-after']).toBe('120');
        expect(bodyOf(response).error.code).toBe('one_off_channel_backoff');
        expect(bodyOf(response).error.message).toContain('retry in 120 seconds');
        expect(bodyOf(response).oneOffPlan).toBeUndefined();
        expect(spm.registerOneOffPlan).not.toHaveBeenCalled();
        expect(firstSignCap).not.toHaveBeenCalled();
        expect(provider.handleRequest).not.toHaveBeenCalled();
      } finally { firstSignCap.mockRestore(); store.close(); }
    });

    it('answers a 409 that says what to do when the buyer\'s own jobs hold it back, with no plan and no chain reads', async () => {
      const firstSignCap = vi.spyOn(channelsClient, 'getFirstSignCap');
      const holds = {
        video_payment_pending: 'A video you downloaded from this seller is not paid for yet. New videos start here once it is paid. Its job ID is in error.jobs.',
        video_jobs_open_limit: 'You have 16 videos on this seller that are not downloaded yet. Download one before starting another here. Their job IDs are in error.jobs.',
      };
      try {
        for (const [code, message] of Object.entries(holds)) {
          const { provider, create, spm, store } = setupOneOff({ videoJobHold: vi.fn(() => ({ code, retryAfterSeconds: 60, limit: 16, channelIds: [] })) });
          try {
            const response = await create('video-1', bigVideo);
            expect(response.statusCode).toBe(409);
            expect(response.headers['retry-after']).toBe('60');
            expect(bodyOf(response).error).toEqual({ code, message, jobs: [] });
            expect(spm.registerOneOffPlan).not.toHaveBeenCalled();
            expect(provider.handleRequest).not.toHaveBeenCalled();
          } finally { store.close(); }
        }
        expect(firstSignCap).not.toHaveBeenCalled();
      } finally { firstSignCap.mockRestore(); }
    });

    it('holds back a create that loses the last offer to a parallel one during the chain reads', async () => {
      const { provider, create, store } = setupOneOff({ registerOneOffPlan: vi.fn(() => 60) });
      try {
        const response = await create('video-1', bigVideo);
        expect(response.statusCode).toBe(429);
        expect(response.headers['retry-after']).toBe('60');
        expect(bodyOf(response).oneOffPlan).toBeUndefined();
        expect(provider.handleRequest).not.toHaveBeenCalled();
      } finally { store.close(); }
    });

    it('still runs a create whose channel is already open while its buyer is held back', async () => {
      const { provider, create, store } = setupOneOff({ oneOffRetryAfterSeconds: vi.fn(() => 120) }, true);
      try {
        expect((await create('video-1')).statusCode).toBe(200);
        expect(provider.handleRequest).toHaveBeenCalledOnce();
      } finally { store.close(); }
    });

    it('stops counting a channel against its buyer when its paid create is accepted', async () => {
      const { create, spm, store } = setupOneOff({}, true);
      try {
        expect((await create('video-1')).statusCode).toBe(200);
        expect(spm.markOneOffCreateAccepted).toHaveBeenCalledOnce();
        expect(spm.markOneOffCreateAccepted).toHaveBeenCalledWith('one-off-video-1');
      } finally { store.close(); }
    });

    it('keeps counting the channel when the provider refuses the create', async () => {
      const { provider, create, spm, store } = setupOneOff({}, true);
      provider.handleRequest = vi.fn(async request => ({
        requestId: request.requestId, statusCode: 429, headers: {}, body: Buffer.from('{"error":{"message":"busy"}}'),
      }));
      try {
        await create('video-1');
        expect(spm.markOneOffCreateAccepted).not.toHaveBeenCalled();
      } finally { store.close(); }
    });

    it('keeps counting the channel when the accepted job cannot be recorded', async () => {
      const { create, spm, store } = setupOneOff({}, true);
      vi.spyOn(store, 'recordAcceptedCreate').mockImplementation(() => { throw new Error('database is locked'); });
      try {
        expect((await create('video-1')).statusCode).toBe(503);
        expect(spm.markOneOffCreateAccepted).not.toHaveBeenCalled();
      } finally { store.close(); }
    });

    it('has no channel to mark for a free create', async () => {
      const { provider, create, spm, store } = setupOneOff({}, true);
      provider.serviceUnitBillingModels = { video: { 'venice-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0 }] } } };
      try {
        expect((await create('video-1')).statusCode).toBe(200);
        expect(provider.handleRequest).toHaveBeenCalledOnce();
        expect(spm.markOneOffCreateAccepted).not.toHaveBeenCalled();
      } finally { store.close(); }
    });

    it('runs several creates from the same buyer in parallel, each on its own channel', async () => {
      const { provider, create, store } = setupOneOff({}, true);
      const releases: Array<() => void> = [];
      provider.handleRequest = vi.fn(request => new Promise(resolve => {
        releases.push(() => resolve({
          requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ queue_id: `task-${request.requestId}` })),
        }));
      }));
      try {
        const first = create('video-a');
        const second = create('video-b');
        for (let attempt = 0; attempt < 100 && releases.length < 2; attempt += 1) await new Promise(resolve => setTimeout(resolve, 5));
        expect(provider.handleRequest).toHaveBeenCalledTimes(2);
        releases.forEach(release => release());
        expect((await first).statusCode).toBe(200);
        expect((await second).statusCode).toBe(200);
        expect(store.getPendingCharge('venice-video', 'task-video-a', buyer)?.channelId).toBe('one-off-video-a');
        expect(store.getPendingCharge('venice-video', 'task-video-b', buyer)?.channelId).toBe('one-off-video-b');
      } finally {
        releases.forEach(release => release());
        store.close();
      }
    });
  });

  it('refuses video when ownership storage is unavailable', async () => {
    const provider = makeProvider(0, 0, { name: 'venice', services: ['video'], serviceApiProtocols: { video: ['venice-video'] }, serviceUnitBillingModels: { video: { 'venice-video': pricing } } });
    provider.handleRequest = vi.fn(provider.handleRequest);
    const handler = makeSellerRequestHandler({ providers: [provider], sellerPaymentManager: makeSpmMock(), channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false });
    const frames: Uint8Array[] = [];
    const { mux } = handler.handleConnection(makeConn(frames), buyer, { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'r', method: 'POST', path: '/api/v1/video/retrieve', headers: { 'x-antseed-service': 'video' }, body: Buffer.from('{"model":"video","queue_id":"task"}') }) });
    expect(decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload).statusCode).toBe(503);
    expect(provider.handleRequest).not.toHaveBeenCalled();
  });
});

function makeAttestHarness(channelBinding: string | null = null) {
  const provider = makeProvider(1, 1, { name: 'openai', services: ['gpt-5.5'] });
  provider.handleRequest = vi.fn(provider.handleRequest);
  const prove = vi.fn(async (req: SellerRequest) => ({
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ ok: true, path: req.path })),
  }));
  const prover: Prover = {
    type: 'prover',
    name: ATTEST_ID,
    displayName: 'Refound verifier',
    version: '0.1.0',
    description: 'test prover',
    prove,
  };
  const sendPaymentRequired = vi.fn();
  const handler = makeSellerRequestHandler({
    providers: [provider],
    provers: [prover],
    sellerPaymentManager: makeSpmMock({ hasSession: () => false }),
    sessionTracker: null,
    channelsClient: {} as any,
    announcer: null,
    emit: () => false,
  });
  const sentFrames: Uint8Array[] = [];
  const { mux } = handler.handleConnection(
    { ...makeConn(sentFrames), channelBinding },
    'b'.repeat(40),
    { sendNeedAuth: vi.fn(), sendPaymentRequired } as any,
  );
  return {
    provider,
    prove,
    sendPaymentRequired,
    sendAttest: (i = 0, body = new Uint8Array([1]), headers: Record<string, string> = {}) => mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: i + 1,
      payload: encodeHttpRequest({
        requestId: `req-attest-${i}`,
        method: 'POST',
        path: ATTEST_ROUTE,
        headers,
        body,
      }),
    }),
    responses: () => sentFrames.map((f) => decodeHttpResponse(decodeFrame(f)!.message.payload)),
  };
}

describe('SellerRequestHandler payment pricing selection', () => {
  it('routes GET /v1/models to the local handler even when a query string is appended', async () => {
    const provider = makeProvider(1, 1, {
      name: 'openai',
      services: ['gpt-5.4', 'gpt-5.5'],
    });
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: null,
      sessionTracker: null,
      channelsClient: null,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: 1,
      payload: encodeHttpRequest({
        requestId: 'req-models-list',
        method: 'GET',
        path: '/v1/models?client_version=0.125.0',
        headers: {},
        body: new Uint8Array(0),
      }),
    });

    const decoded = decodeFrame(sentFrames[0]!);
    expect(decoded?.message.type).toBe(MessageType.HttpResponse);
    const response = decodeHttpResponse(decoded!.message.payload);
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(new TextDecoder().decode(response.body));
    expect(body.object).toBe('list');
    expect(body.data.map((m: { id: string }) => m.id).sort()).toEqual(['gpt-5.4', 'gpt-5.5']);
  });

  it('routes GET /v1/models/:id to the local handler even when a query string is appended', async () => {
    const provider = makeProvider(1, 1, {
      name: 'openai',
      services: ['gpt-5.5'],
    });
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: null,
      sessionTracker: null,
      channelsClient: null,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: 1,
      payload: encodeHttpRequest({
        requestId: 'req-models-single',
        method: 'GET',
        path: '/v1/models/gpt-5.5?client_version=0.125.0',
        headers: {},
        body: new Uint8Array(0),
      }),
    });

    const decoded = decodeFrame(sentFrames[0]!);
    const response = decodeHttpResponse(decoded!.message.payload);
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(new TextDecoder().decode(response.body));
    expect(body.id).toBe('gpt-5.5');
  });

  it('dispatches attestation requests before provider and payment logic', async () => {
    const { provider, prove, sendPaymentRequired, sendAttest, responses } = makeAttestHarness();
    await sendAttest(0, new Uint8Array([1, 2, 3]));

    expect(responses()[0]!.statusCode).toBe(200);
    expect(prove).toHaveBeenCalledOnce();
    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(sendPaymentRequired).not.toHaveBeenCalled();
  });

  it('never passes free-tier delegations to a prover', async () => {
    const { prove, sendAttest } = makeAttestHarness();
    await sendAttest(0, new Uint8Array([1]), { 'X-Antseed-Free-Tier-Delegations': 'delegations' });
    const headers = prove.mock.calls[0]![0].headers;
    expect(Object.keys(headers).map((key) => key.toLowerCase())).not.toContain('x-antseed-free-tier-delegations');
  });

  it('hands the prover the session hash of the connection the request arrived on, never a buyer-sent one', async () => {
    const binding = 'c'.repeat(64);
    const { prove, sendAttest } = makeAttestHarness(binding);
    await sendAttest(0, new Uint8Array([1]), { 'X-Antseed-Channel-Binding': 'd'.repeat(64) });
    const headers: Record<string, string> = prove.mock.calls[0]![0].headers;
    const sent = Object.entries(headers).filter(([key]) => key.toLowerCase() === 'x-antseed-channel-binding');
    expect(sent).toEqual([['x-antseed-channel-binding', binding]]);
  });

  it('drops a buyer-sent session hash on a connection without one', async () => {
    const { prove, sendAttest } = makeAttestHarness();
    await sendAttest(0, new Uint8Array([1]), { 'x-antseed-channel-binding': 'd'.repeat(64) });
    const headers: Record<string, string> = prove.mock.calls[0]![0].headers;
    expect(Object.keys(headers).map((key) => key.toLowerCase())).not.toContain('x-antseed-channel-binding');
  });

  it('rate-limits the free attestation route per buyer', async () => {
    const { prove, sendAttest, responses } = makeAttestHarness();

    for (let i = 0; i < 11; i++) {
      await sendAttest(i);
    }

    const statuses = responses().map((r) => r.statusCode);
    expect(statuses.filter((s) => s === 200)).toHaveLength(10);
    expect(statuses[10]).toBe(429);
    expect(prove).toHaveBeenCalledTimes(10);
  });

  it('keeps serving new buyers once throwaway peers fill the attestation limiter', () => {
    const handler = makeSellerRequestHandler({
      providers: [],
      sellerPaymentManager: null,
      sessionTracker: null,
      channelsClient: null,
      announcer: null,
      emit: () => false,
    }) as unknown as { _attestLimiter: FreeRouteLimiter };

    // Throwaway peers from one address use up that address, not the slots other buyers need.
    let served = 0;
    for (let i = 0; i < 5000; i++) if (handler._attestLimiter.allow(`peer-${i}`, '203.0.113.7')) served++;
    expect(served).toBe(100);
    expect(handler._attestLimiter.allow('peer-new', '198.51.100.1')).toBe(true);
  });

  it('matches the requested provider and service pricing instead of using the first provider defaults', () => {
    const anthropic = makeProvider(3, 15, {
      name: 'anthropic',
      services: ['claude-sonnet'],
    });
    const openai = makeProvider(3, 15, {
      name: 'openai',
      services: ['local-test'],
      servicePricing: {
        'local-test': {
          inputUsdPerMillion: 0.05,
          outputUsdPerMillion: 0.1,
        },
      },
    });

    const handler = makeSellerRequestHandler({
      providers: [anthropic, openai],
      sellerPaymentManager: null,
      sessionTracker: null,
      channelsClient: null,
      announcer: null,
      emit: () => false,
    });

    const request: SerializedHttpRequest = {
      requestId: 'req-pricing',
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'content-type': 'application/json',
        'x-antseed-provider': 'openai',
      },
      body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })),
    };

    const matched = handler.matchProvider(request);
    const pricing = matched ? handler.resolveProviderPricing(matched, request) : undefined;

    expect(matched?.name).toBe('openai');
    expect(pricing).toEqual({ inputUsdPerMillion: 0.05, outputUsdPerMillion: 0.1 });
  });

  it.each(['venice-video'] as const)('never replaces an explicitly selected %s provider that lost its service', (protocol) => {
    const recorded = makeProvider(0, 0, { name: 'recorded', services: ['other'] });
    const replacement = makeProvider(0, 0, { name: 'replacement', services: ['video-model'], serviceApiProtocols: { 'video-model': [protocol] } });
    const handler = makeSellerRequestHandler({ providers: [recorded, replacement], sellerPaymentManager: null, sessionTracker: null, channelsClient: null, announcer: null, emit: () => false });
    const request: SerializedHttpRequest = { requestId: 'video', method: 'POST', path: '/api/v1/video/retrieve', headers: { 'x-antseed-provider': 'recorded', 'x-antseed-service': 'video-model' }, body: Buffer.from('{"model":"video-model","queue_id":"job"}') };
    expect(handler.matchProvider(request)).toBeUndefined();
    recorded.services = ['video-model'];
    expect(handler.matchProvider(request)).toBeUndefined();
    request.headers['x-antseed-provider'] = 'missing';
    expect(handler.matchProvider(request)).toBeUndefined();
    delete request.headers['x-antseed-provider'];
    expect(handler.matchProvider(request)).toBe(replacement);
    request.path = '/v1/chat/completions';
    request.method = 'POST';
    request.headers['x-antseed-provider'] = 'missing';
    request.body = Buffer.from('{"model":"video-model"}');
    expect(handler.matchProvider(request)).toBe(recorded);
  });

  it('refuses a request for a withdrawn provider before any payment step, and lists only what it serves', async () => {
    const [dear, cheap] = [makeProvider(50, 50, { name: 'beta', services: ['m'] }), makeProvider(1, 1, { name: 'alpha', services: ['m', 'n'] })];
    const other = makeProvider(9, 9, { name: 'gamma', services: ['m'] });
    for (const upstream of [dear, cheap, other]) upstream.handleRequest = vi.fn(upstream.handleRequest);
    const handler = makeSellerRequestHandler({ providers: [dear, cheap, other], sellerPaymentManager: makeSpmMock({ hasSession: () => false }), sessionTracker: null, channelsClient: {} as any, announcer: null, emit: () => false });
    const frames: Uint8Array[] = [];
    const payment = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
    const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), payment);
    const send = async (requestId: string, method = 'POST', path = '/v1/chat/completions') => {
      const body = method === 'POST' ? Buffer.from('{"model":"m","messages":[]}') : new Uint8Array();
      await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId, method, path, headers: { 'content-type': 'application/json', 'x-antseed-provider': 'alpha' }, body }) });
      return responseFor(frames, requestId);
    };
    (cheap as { name: string }).name = 'beta';
    const refused = await send('withdrawn');
    expect([refused?.statusCode, JSON.parse(Buffer.from(refused!.body).toString()).error.code]).toEqual([400, 'model_not_found']);
    expect(payment.sendPaymentRequired).not.toHaveBeenCalled();
    for (const { handleRequest } of [dear, cheap, other]) expect(handleRequest).not.toHaveBeenCalled();
    const models = await send('models', 'GET', '/v1/models');
    expect(JSON.parse(Buffer.from(models!.body).toString()).data.map(({ id }: { id: string }) => id)).toEqual(['m']);
    (cheap as { name: string }).name = 'alpha';
    await send('restored');
    expect(payment.sendPaymentRequired).toHaveBeenCalledOnce();
  });

  it.each([false, true].flatMap((announceProviderIds) => [false, true].flatMap((session) => [
    { how: 'failed to initialize', extra: { services: ['w'], healthCheckAvailable: false }, announceProviderIds, session },
    { how: 'is a pool without workers', extra: { services: [], peerCapabilities: [WORKER_E2E_CAPABILITY] }, announceProviderIds, session },
  ])))('refuses unpaid what a provider described at the start when the first one of its name $how, provider IDs: $announceProviderIds, session: $session', async ({ extra, announceProviderIds, session }) => {
    const first = Object.assign(makeProvider(1, 1, { name: 'AlPhA', services: [] }), extra, { services: [...extra.services] });
    const cheap = makeProvider(1, 1, { name: 'AlPhA', services: [], serviceApiProtocols: { m: ['openai-chat-completions'] } });
    const dear = makeProvider(50, 50, { name: 'beta', services: ['m'] });
    for (const upstream of [first, cheap, dear]) upstream.handleRequest = vi.fn(upstream.handleRequest);
    const sellerPaymentManager = makeSpmMock({ hasSession: () => session });
    const handler = makeSellerRequestHandler({ providers: [first, cheap, dear], announceProviderIds, sellerPaymentManager, sessionTracker: null, channelsClient: {} as any, announcer: null, emit: () => false });
    const frames: Uint8Array[] = [];
    const payment = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
    const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), payment);
    if (first.services.length === 0) first.services.push('w');
    (cheap as { serviceApiProtocols: object }).serviceApiProtocols = {};
    cheap.services.push('q');
    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
      requestId: 'pinned', method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', 'x-antseed-provider': handler.announcedProviderName('AlPhA').toUpperCase() }, body: Buffer.from('{"model":"m","messages":[]}'),
    }) });
    expect([first, cheap, dear].map(({ handleRequest }) => vi.mocked(handleRequest).mock.calls.length)).toEqual([0, 0, 0]);
    expect(sellerPaymentManager.recordSpend).not.toHaveBeenCalled();
    expect(payment.sendPaymentRequired).not.toHaveBeenCalled();
    const refused = responseFor(frames, 'pinned')!;
    expect([refused.statusCode, JSON.parse(Buffer.from(refused.body).toString() || '{}').error?.code]).toEqual([400, 'model_not_found']);
  });

  it.each([false, true])('remembers a service it never listed once a request for it was sent upstream, not when it was refused, provider IDs: %s', async (announceProviderIds) => {
    const upstream = (name: string, services: string[]) => {
      const provider = makeProvider(0, 0, { name, services });
      provider.handleRequest = vi.fn(async (request) => ({ requestId: request.requestId, statusCode: 200, headers: {}, body: new Uint8Array() }));
      delete (provider as Partial<Provider>).handleRequestStream;
      return provider;
    };
    const [first, second] = [upstream('AlPhA', ['q']), upstream('beta', ['m'])];
    const handler = makeSellerRequestHandler({ providers: [first, second], announceProviderIds, sellerPaymentManager: null, sessionTracker: null, channelsClient: null, announcer: null, emit: () => false });
    const frames: Uint8Array[] = [];
    const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
    const ask = async (requestId: string) => {
      await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
        requestId, method: 'POST', path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': handler.announcedProviderName('AlPhA').toUpperCase() }, body: Buffer.from('{"model":"m","messages":[]}'),
      }) });
      return [responseFor(frames, requestId)!.statusCode, vi.mocked(first.handleRequest).mock.calls.length, vi.mocked(second.handleRequest).mock.calls.length];
    };
    /** `first` offers m for one request. */
    const briefly = async (requestId: string) => {
      first.services.push('m');
      const answer = await ask(requestId);
      first.services.pop();
      return answer;
    };
    first.checkRequest = () => ({ statusCode: 400, code: 'declined', message: 'no' });
    expect(await briefly('declined')).toEqual([400, 0, 0]);
    expect(await ask('after a refusal')).toEqual([200, 0, 1]);
    delete first.checkRequest;
    expect(await briefly('served')).toEqual([200, 1, 1]);
    expect(await ask('after an answer')).toEqual([400, 1, 1]);
  });

  it('still hands out a paid video job after its provider is withdrawn, but takes no new one', () => {
    const video = (name: string, usd: number) => makeProvider(usd, usd, { name, services: ['video-model'], serviceApiProtocols: { 'video-model': ['venice-video'] } });
    const [accepted, other] = [video('alpha', 1), video('beta', 2)];
    const handler = makeSellerRequestHandler({ providers: [accepted, other], sellerPaymentManager: null, sessionTracker: null, channelsClient: null, announcer: null, emit: () => false });
    const ask = (path: string, body: string) => handler.matchProvider({ requestId: 'v', method: 'POST', path, headers: { 'content-type': 'application/json', 'x-antseed-provider': 'alpha', 'x-antseed-service': 'video-model' }, body: Buffer.from(body) });
    const both = () => [ask('/api/v1/video/queue', '{"model":"video-model","duration":"8s"}'), ask('/api/v1/video/retrieve', '{"model":"video-model","queue_id":"job"}')];
    expect(both()).toEqual([accepted, accepted]);
    (other as { name: string }).name = 'alpha';
    expect(both()).toEqual([undefined, accepted]);
  });

  /**
   * A load change also refreshes the announced metadata, after a short debounce: run that timer
   * here, on a fake clock, so it never fires after the test has ended.
   */
  function expectLoadReported(adjust: () => void, refreshMetadata: ReturnType<typeof vi.fn>): void {
    vi.useFakeTimers();
    try {
      adjust();
      vi.runOnlyPendingTimers();
      expect(refreshMetadata).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  }

  it('routes by the provider ID it announces, keeps the provider name working, and reports load under the ID', () => {
    const venice = makeProvider(0, 0, { name: 'venice', services: ['m'] });
    const other = makeProvider(0, 0, { name: 'other', services: ['m'] });
    const updateLoad = vi.fn();
    const refreshMetadata = vi.fn(async () => {});
    const handler = makeSellerRequestHandler({ providers: [venice, other], sellerPaymentManager: null, sessionTracker: null, channelsClient: null, announcer: { updateLoad, refreshMetadata } as any, announceProviderIds: true, emit: () => false });
    const otherId = handler.announcedProviderId('other');
    expect(otherId).toMatch(/^[0-9a-f]{12}$/);
    expect(otherId).not.toBe(handler.announcedProviderId('venice'));
    const request: SerializedHttpRequest = { requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json', 'x-antseed-provider': otherId }, body: Buffer.from('{"model":"m"}') };
    expect(handler.matchProvider(request)).toBe(other);
    request.headers['x-antseed-provider'] = 'OTHER';
    expect(handler.matchProvider(request)).toBe(other);
    expectLoadReported(() => handler.adjustProviderLoad('other', 1), refreshMetadata);
    expect(updateLoad).toHaveBeenCalledWith(otherId, 1);
  });

  it('announces and reports load under the provider name unless provider IDs are on', () => {
    const updateLoad = vi.fn();
    const refreshMetadata = vi.fn(async () => {});
    const handler = makeSellerRequestHandler({ providers: [makeProvider(0, 0, { name: 'venice', services: ['m'] })], sellerPaymentManager: null, sessionTracker: null, channelsClient: null, announcer: { updateLoad, refreshMetadata } as any, emit: () => false });
    expect(handler.announcedProviderName('venice')).toBe('venice');
    expectLoadReported(() => handler.adjustProviderLoad('venice', 1), refreshMetadata);
    expect(updateLoad).toHaveBeenCalledWith('venice', 1);
  });

  it('does not touch payment state for free responses even when a paid session exists', async () => {
    const provider = makeProvider(0, 0, { name: 'free-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({
      requestId: req.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          prompt_tokens_details: { cached_tokens: 0 },
        },
      })),
    }));

    const sendNeedAuth = vi.fn();
    const recordSpend = vi.fn();
    const reportUsageRequest = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({ recordSpend, getPaymentRequirements: () => ({ minBudgetPerRequest: '0', suggestedAmount: '0' }) }),
      sellerFreeUsageManager: { reportUsageRequest } as any,
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth, sendPaymentRequired: vi.fn() } as any;

    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);
    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-zero-cost', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })) }) });

    expect(provider.handleRequest).toHaveBeenCalledOnce();
    expect(sentFrames.length).toBeGreaterThan(0);
    expect(recordSpend).not.toHaveBeenCalled();
    expect(sendNeedAuth).not.toHaveBeenCalled();
    expect(reportUsageRequest).toHaveBeenCalledOnce();
    expect(reportUsageRequest).toHaveBeenCalledWith('b'.repeat(40), paymentMux, {
      requestId: 'req-zero-cost',
      inputTokens: 0,
      outputTokens: 0,
      service: 'local-test',
      failed: false,
    });
  });

  const errorReply = { error: { message: 'upstream down' } };
  const failedChoice = { finish_reason: 'error' };
  it.each([
    { statusCode: 500, reply: errorReply, served: false },
    { statusCode: 200, reply: errorReply, served: false },
    { statusCode: 200, reply: { choices: [{ message: { content: '' } }, failedChoice] }, served: false },
    { statusCode: 200, reply: { choices: [{ message: { content: 'Hello' } }, failedChoice] }, served: true },
    { statusCode: 200, reply: { choices: [failedChoice, { message: { tool_calls: [{ id: 'call_1' }] } }] }, served: true },
  ])('reports free usage for a buffered HTTP $statusCode error ($reply)', async ({ statusCode, reply, served }) => {
    const provider = makeProvider(0, 0, { name: 'free-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({
      requestId: req.requestId,
      statusCode,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify(reply)),
    }));
    const record = vi.fn();
    const reportUsageRequest = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      servicePerformance: { record } as any,
      sellerPaymentManager: null,
      sellerFreeUsageManager: { reportUsageRequest } as any,
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
    const { mux } = handler.handleConnection(makeConn([]), 'b'.repeat(40), paymentMux);
    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-free-failed', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test', n: 2 })) }) });

    expect(reportUsageRequest).toHaveBeenCalledOnce();
    expect(reportUsageRequest).toHaveBeenCalledWith('b'.repeat(40), paymentMux, expect.objectContaining({ requestId: 'req-free-failed', failed: !served }));
    expect(record).toHaveBeenCalledOnce();
    expect(record.mock.calls[0][2].ok).toBe(false);
    expect(record.mock.calls[0][2]).not.toHaveProperty('firstTokenMs');
  });

  it.each([
    ['throws', [], true, true],
    ['sends an error event', ['event: error\ndata: {"error":{"message":"upstream down"}}\n\n'], false, true],
    ['delivers text alongside a failed choice', ['data: {"choices":[{"delta":{"content":"Hello"}},{"finish_reason":"error"}]}\n\n'], false, false],
    ['delivers text before it throws', [`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello' } }] })}\n\n`], true, false],
  ] as Array<[string, string[], boolean, boolean]>)('reports whether a free stream that started with 200 and %s failed', async (_case, events, thenThrow, failed) => {
    const provider = makeProvider(0, 0, { name: 'free-tier', services: ['local-test'] });
    provider.handleRequestStream = vi.fn(async (request: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
      const start = { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) };
      callbacks.onResponseStart(start);
      const body = new TextEncoder().encode(events.join(''));
      if (body.length > 0) callbacks.onResponseChunk({ requestId: request.requestId, data: body, done: false });
      if (thenThrow) throw new Error('upstream reset');
      callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
      return { ...start, body };
    });
    const reportUsageRequest = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: null,
      sellerFreeUsageManager: { reportUsageRequest } as any,
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
    const { mux } = handler.handleConnection(makeConn([]), 'b'.repeat(40), paymentMux);
    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-free-stream-failed', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test', stream: true })) }) });

    expect(provider.handleRequestStream).toHaveBeenCalledOnce();
    expect(reportUsageRequest).toHaveBeenCalledWith('b'.repeat(40), paymentMux, expect.objectContaining({ requestId: 'req-free-stream-failed', failed }));
  });

  it('uses cumulative spend as NeedAuth required amount without double-counting the latest request', async () => {
    const provider = makeProvider(1, 1, {
      name: 'openai-responses',
      services: ['gpt-5.3-codex-spark'],
      servicePricing: {
        'gpt-5.3-codex-spark': { inputUsdPerMillion: 5, outputUsdPerMillion: 30, cachedInputUsdPerMillion: 1 },
      },
    });
    provider.handleRequest = vi.fn(async (req) => ({
      requestId: req.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: 30426, completion_tokens: 108, prompt_tokens_details: { cached_tokens: 1920 } } })),
    }));

    const costUsdc = 147_690n;
    let cumulativeSpend = 0n;
    const sendNeedAuth = vi.fn();
    const recordSpend = vi.fn((_sessionId: string, cost: bigint) => { cumulativeSpend += cost; });
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({ recordSpend, getCumulativeSpend: () => cumulativeSpend, awaitAcceptedAtLeast: async () => true }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth, sendPaymentRequired: vi.fn() } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-codex-cost', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.3-codex-spark' })) }) });

    expect(sentFrames.length).toBeGreaterThan(0);
    expect(recordSpend).toHaveBeenCalledWith('session-1', costUsdc, { inputTokens: 30_426, outputTokens: 108 });
    expect(sendNeedAuth).toHaveBeenCalledOnce();
    expect(sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-codex-cost', lastRequestCost: costUsdc.toString(), requiredCumulativeAmount: costUsdc.toString(), inputTokens: '30426', cachedInputTokens: '1920', freshInputTokens: '28506', outputTokens: '108' }));
  });

  it('rejects a billable request with 503 while the channel is closing', async () => {
    const provider = makeProvider(1, 1, {
      name: 'openai-responses',
      services: ['gpt-5.3-codex-spark'],
    });
    provider.handleRequest = vi.fn(async (req) => ({
      requestId: req.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 10 } })),
    }));

    const recordSpend = vi.fn();
    const beginBillableRequest = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({ recordSpend, beginBillableRequest, hasClosingChannel: () => true }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-closing', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.3-codex-spark' })) }) });

    const decoded = decodeFrame(sentFrames[0]!);
    const response = decodeHttpResponse(decoded!.message.payload);
    expect(response.statusCode).toBe(503);
    const body = JSON.parse(new TextDecoder().decode(response.body));
    expect(body.error).toBe('channel_closing');
    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(beginBillableRequest).not.toHaveBeenCalled();
    expect(recordSpend).not.toHaveBeenCalled();
  });

  it('lets a closing channel finish closing, then asks the buyer for a new one instead of failing the request', async () => {
    const provider = makeProvider(1, 1, { name: 'openai', services: ['test-model'] });
    const handleRequest = vi.spyOn(provider, 'handleRequest');
    let open = true;
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({
        hasSession: () => open,
        hasClosingChannel: () => open,
        waitForClosingChannel: async () => { open = false; return true; },
      }),
      sessionTracker: null, channelsClient: {} as any, announcer: null, emit: () => false,
    });
    const frames: Uint8Array[] = [];
    const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
      requestId: 'req-after-close', method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ model: 'test-model', messages: [] })),
    }) });

    const response = decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload);
    expect(response.statusCode).toBe(402);
    expect(JSON.parse(new TextDecoder().decode(response.body)).error).toBe('payment_required');
    expect(handleRequest).not.toHaveBeenCalled();
  });

  it('adds image unit billing on top of existing token pricing', async () => {
    const provider = makeProvider(1, 1, {
      name: 'openai',
      services: ['gpt-image-1'],
      servicePricing: {
        'gpt-image-1': { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
      },
      serviceApiProtocols: {
        'gpt-image-1': ['openai-images'],
      },
      serviceUnitBillingModels: {
        'gpt-image-1': {
          'openai-images': {
            version: 1,
            components: [
              { unit: 'output_images', priceUsd: 0.04, match: { size: '1024x1024' } },
            ],
          },
        },
      },
    });
    provider.handleRequest = vi.fn(async (req) => ({
      requestId: req.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({
        usage: { input_tokens: 1000, output_tokens: 500 },
        data: [{ b64_json: 'a' }, { b64_json: 'b' }],
      })),
    }));

    const tokenCostUsdc = 4_000n;
    const unitCostUsdc = 80_000n;
    const totalCostUsdc = tokenCostUsdc + unitCostUsdc;
    let cumulativeSpend = 0n;
    const sendNeedAuth = vi.fn();
    const recordSpend = vi.fn((_sessionId: string, cost: bigint) => { cumulativeSpend += cost; });
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({ recordSpend, getCumulativeSpend: () => cumulativeSpend, awaitAcceptedAtLeast: async () => true }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth, sendPaymentRequired: vi.fn() } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: 1,
      payload: encodeHttpRequest({
        requestId: 'req-image-hybrid',
        method: 'POST',
        path: '/v1/images/generations',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-image-1', prompt: 'cube', size: '1024x1024', n: 2 })),
      }),
    });

    // Each delivered image counts as OUTPUT_IMAGE_TOKEN_EQUIVALENT output tokens, as the buyer signs it.
    expect(recordSpend).toHaveBeenCalledWith('session-1', totalCostUsdc, { inputTokens: 1000, outputTokens: 500 + 2 * 1290 });
    expect(sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'req-image-hybrid',
      lastRequestCost: totalCostUsdc.toString(),
      requiredCumulativeAmount: totalCostUsdc.toString(),
      inputTokens: '1000',
      outputTokens: '500',
      freshInputTokens: '1000',
      billingUsage: expect.objectContaining({
        units: { output_images: '2' },
      }),
    }));
  });

  it('keeps post-response NeedAuth below the reserve ceiling when cumulative spend is still covered', async () => {
    const provider = makeProvider(1, 1, {
      name: 'openai-responses',
      services: ['gpt-5.3-codex-spark'],
      servicePricing: {
        'gpt-5.3-codex-spark': { inputUsdPerMillion: 5, outputUsdPerMillion: 30, cachedInputUsdPerMillion: 1 },
      },
    });
    provider.handleRequest = vi.fn(async (req) => ({
      requestId: req.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: 32048, completion_tokens: 136, prompt_tokens_details: { cached_tokens: 1920 } } })),
    }));

    const existingSpend = 835_714n;
    const costUsdc = 156_640n;
    const cumulativeAfterRequest = existingSpend + costUsdc;
    const reserveMax = 1_000_000n;
    let cumulativeSpend = existingSpend;
    const sendNeedAuth = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({
        getChannelByPeer: () => ({ sessionId: 'session-1', authMax: reserveMax.toString() }),
        recordSpend: vi.fn((_sessionId: string, cost: bigint) => { cumulativeSpend += cost; }),
        getCumulativeSpend: () => cumulativeSpend,
        getAcceptedCumulative: () => existingSpend + 1n,
        getReserveMax: () => reserveMax,
        getPaymentRequirements: () => ({ minBudgetPerRequest: '10000', suggestedAmount: reserveMax.toString() }),
        awaitAcceptedAtLeast: async () => true,
      }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth, sendPaymentRequired: vi.fn() } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-near-reserve', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.3-codex-spark' })) }) });

    expect(cumulativeAfterRequest).toBeLessThan(reserveMax);
    expect(sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({ lastRequestCost: costUsdc.toString(), requiredCumulativeAmount: cumulativeAfterRequest.toString() }));
    expect(BigInt(sendNeedAuth.mock.calls[0]![0].requiredCumulativeAmount)).toBeLessThanOrEqual(reserveMax);
  });

  it('does not crash when PaymentRequired cannot be sent to a disconnected first-time buyer', async () => {
    const provider = makeProvider(10, 20, { name: 'paid-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));

    const sendPaymentRequired = vi.fn(() => {
      throw new Error('Cannot send to buyer: no writable transport');
    });
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({ hasSession: () => false, getChannelByPeer: () => undefined }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await expect(mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-closed-payment-required', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })) }) })).resolves.toBeUndefined();

    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(sendPaymentRequired).toHaveBeenCalledOnce();
    const response = decodeHttpResponse(decodeFrame(sentFrames[0]!)!.message.payload);
    expect(response.statusCode).toBe(402);
  });

  it('skips the 402 / ReserveAuth handshake when a first-time buyer requests a free service', async () => {
    const provider = makeProvider(0, 0, { name: 'free-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));

    const sendPaymentRequired = vi.fn();
    const sendNeedAuth = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({ hasSession: () => false, getChannelByPeer: () => undefined, getPaymentRequirements: () => ({ minBudgetPerRequest: '0', suggestedAmount: '0' }) }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth, sendPaymentRequired } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-free-service', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })) }) });

    expect(provider.handleRequest).toHaveBeenCalledOnce();
    expect(sendPaymentRequired).not.toHaveBeenCalled();
    expect(sendNeedAuth).not.toHaveBeenCalled();
    const responseFrames = sentFrames.map((f) => decodeFrame(f)).filter((d) => d?.message.type === MessageType.HttpResponse);
    expect(responseFrames).toHaveLength(1);
    const response = decodeHttpResponse(responseFrames[0]!.message.payload);
    expect(response.statusCode).toBe(200);
  });

  it('enforces the configured free tier before forwarding another free request', async () => {
    const provider = makeProvider(0, 0, { name: 'free-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));
    const stakeTiers = [{ minPower: 520_000, multiplier: 5 }];
    const program = { base: { maxRequestsPerAddress: 1, maxRequestsPerIp: 3, windowMs: 60_000 }, stakeTiers };
    const consume = vi.fn()
      .mockReturnValueOnce({ allowed: true, remaining: 0, retryAfterMs: 0, limitedBy: null, buyerAddress: `0x${'b'.repeat(40)}`, remoteIp: '203.0.113.7', standing: null, tier: null, limit: 1, program })
      .mockReturnValueOnce({ allowed: false, remaining: 0, retryAfterMs: 12_500, limitedBy: 'ip', buyerAddress: `0x${'b'.repeat(40)}`, remoteIp: '203.0.113.7', standing: null, tier: null, limit: 3, program });
    const resolveStanding = vi.fn(async () => null);
    const appliesTo = vi.fn(() => true);
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: null,
      sellerFreeTierLimiter: { appliesTo, screen: serveAll, consume, resolveStanding } as any,
      sessionTracker: null,
      channelsClient: null,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const { mux } = handler.handleConnection(
      makeConn(sentFrames),
      'b'.repeat(40),
      { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any,
    );
    for (const requestId of ['free-1', 'free-2']) {
      await mux.handleFrame({
        type: MessageType.HttpRequest,
        messageId: sentFrames.length + 1,
        payload: encodeHttpRequest({
          requestId,
          method: 'POST',
          path: '/v1/chat/completions',
          headers: { 'content-type': 'application/json', 'X-Antseed-Free-Tier-Delegations': 'delegations' },
          body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })),
        }),
      });
    }

    expect(provider.handleRequest).toHaveBeenCalledOnce();
    expect(appliesTo).toHaveBeenCalledWith('local-test');
    expect(resolveStanding).toHaveBeenCalledWith('b'.repeat(40), 'delegations');
    const forwarded = vi.mocked(provider.handleRequest).mock.calls[0]![0] as { headers: Record<string, string> };
    expect(Object.keys(forwarded.headers).map((name) => name.toLowerCase())).not.toContain('x-antseed-free-tier-delegations');
    expect(consume).toHaveBeenCalledTimes(2);
    expect(consume).toHaveBeenCalledWith({ buyerPeerId: 'b'.repeat(40), service: 'local-test', remoteIp: '203.0.113.7', standing: null });
    const responses = sentFrames.map((frame) => decodeHttpResponse(decodeFrame(frame)!.message.payload));
    expect(responses.map((response) => response.statusCode)).toEqual([200, 429]);
    expect(responses[1]!.headers['retry-after']).toBe('13');
    expect(JSON.parse(new TextDecoder().decode(responses[1]!.body))).toMatchObject({
      error: { code: 'free_tier_exhausted', message: expect.stringContaining('Stake ANTS on this seller') },
      limitedBy: 'ip',
      limit: 3,
      windowMs: 60_000,
      retryAfterSeconds: 13,
      stakeTiers,
      stakePower: 0,
    });
  });

  it('refuses free requests screened out before counting them', async () => {
    const provider = makeProvider(0, 0, { name: 'free-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));
    const limiter = new SellerFreeTierLimiter({
      maxRequestsPerAddress: 100,
      stakeTiers: [],
      newBuyerMaxInputTokens: 40_000,
      newBuyerRequests: 1,
      movedConversations: 'refuse',
    });
    const consume = vi.spyOn(limiter, 'consume');
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: null,
      sellerFreeTierLimiter: limiter,
      sessionTracker: null,
      channelsClient: null,
      announcer: null,
      emit: () => false,
    });
    // Six long turns after the opening ones: about 42,000 tokens.
    const history = {
      model: 'local-test',
      messages: Array.from({ length: 9 }, (_, index) => ({ role: index % 2 === 0 ? 'user' : 'assistant', content: `t${index}:${'x'.repeat(28_000)}` })),
    };
    const send = async (buyer: string, requestId: string, body: unknown) => {
      const sentFrames: Uint8Array[] = [];
      const { mux } = handler.handleConnection(makeConn(sentFrames), buyer, { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
      await mux.handleFrame({
        type: MessageType.HttpRequest,
        messageId: 1,
        payload: encodeHttpRequest({
          requestId,
          method: 'POST',
          path: '/v1/chat/completions',
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify(body)),
        }),
      });
      const response = decodeHttpResponse(decodeFrame(sentFrames[0]!)!.message.payload);
      return { status: response.statusCode, body: JSON.parse(new TextDecoder().decode(response.body)) };
    };

    // A new buyer's first request is over the new-buyer limit; after one small request it is not.
    expect(await send('b'.repeat(40), 'large-first', history)).toMatchObject({ status: 403, body: { error: { code: 'free_tier_new_buyer_context' } } });
    expect((await send('b'.repeat(40), 'small', { model: 'local-test', messages: [{ role: 'user', content: 'hi' }] })).status).toBe(200);
    expect((await send('b'.repeat(40), 'large', history)).status).toBe(200);
    // The same history from another buyer that has made its first request is a moved conversation.
    expect((await send('c'.repeat(40), 'small-other', { model: 'local-test', messages: [{ role: 'user', content: 'hi' }] })).status).toBe(200);
    expect(await send('c'.repeat(40), 'moved', history)).toMatchObject({ status: 403, body: { error: { code: 'free_tier_moved_conversation' } } });

    expect(provider.handleRequest).toHaveBeenCalledTimes(3);
    expect(consume).toHaveBeenCalledTimes(3);
  });

  it('refuses a buyer without stake on a stakers-only model with the program to stake for', async () => {
    const provider = makeProvider(0, 0, { name: 'free-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn();
    const stakeTiers = [{ minPower: 520_000, multiplier: 5 }];
    const program = { base: { maxRequestsPerAddress: 10, maxRequestsPerIp: null, windowMs: 86_400_000, stakersOnly: true }, stakeTiers };
    const consume = vi.fn(() => ({ allowed: false, remaining: 0, retryAfterMs: 0, limitedBy: 'stake_required', buyerAddress: `0x${'b'.repeat(40)}`, remoteIp: '203.0.113.7', standing: null, tier: null, limit: 0, program }));
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: null,
      sellerFreeTierLimiter: { appliesTo: () => true, screen: serveAll, consume, resolveStanding: async () => null } as any,
      sessionTracker: null,
      channelsClient: null,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const { mux } = handler.handleConnection(
      makeConn(sentFrames),
      'b'.repeat(40),
      { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any,
    );
    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: 1,
      payload: encodeHttpRequest({
        requestId: 'stakers-only-1',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })),
      }),
    });

    expect(provider.handleRequest).not.toHaveBeenCalled();
    const response = decodeHttpResponse(decodeFrame(sentFrames[0]!)!.message.payload);
    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe('86400');
    expect(JSON.parse(new TextDecoder().decode(response.body))).toMatchObject({
      error: { code: 'free_tier_exhausted', message: 'This model is free only for buyers staked on this seller.' },
      limitedBy: 'stake_required',
      limit: 0,
      stakersOnly: true,
      baseLimit: 10,
      stakeTiers,
      stakePower: 0,
    });
  });

  it('serves a free model no free-tier program applies to without counting it', async () => {
    const provider = makeProvider(0, 0, { name: 'free-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));
    const consume = vi.fn();
    const resolveStanding = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: null,
      sellerFreeTierLimiter: { appliesTo: () => false, screen: serveAll, consume, resolveStanding } as any,
      sessionTracker: null,
      channelsClient: null,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const { mux } = handler.handleConnection(
      makeConn(sentFrames),
      'b'.repeat(40),
      { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any,
    );
    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: 1,
      payload: encodeHttpRequest({
        requestId: 'unlimited-1',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })),
      }),
    });

    expect(provider.handleRequest).toHaveBeenCalledOnce();
    expect(consume).not.toHaveBeenCalled();
    expect(resolveStanding).not.toHaveBeenCalled();
  });

  it('does not apply the free-tier allowance to paid requests, and drops a provider-sent allowance marker', async () => {
    const provider = makeProvider(1, 1, { name: 'paid-tier', services: ['local-test'] });
    // Only the seller may say a request was free; an upstream copy of the marker must not reach the buyer.
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json', 'X-Antseed-Free-Tier': 'covered' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));
    const consume = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock(),
      // The seller-wide program never applies to a priced service.
      sellerFreeTierLimiter: { appliesTo: (_service: string, options?: { paid?: boolean }) => !options?.paid, screen: serveAll, consume } as any,
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const { mux } = handler.handleConnection(
      makeConn(sentFrames),
      'b'.repeat(40),
      { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any,
    );
    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: 1,
      payload: encodeHttpRequest({
        requestId: 'paid-1',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })),
      }),
    });

    expect(provider.handleRequest).toHaveBeenCalledOnce();
    expect(consume).not.toHaveBeenCalled();
    const frame = sentFrames.map((f) => decodeFrame(f)).find((d) => d?.message.type === MessageType.HttpResponse);
    const headers = decodeHttpResponse(frame!.message.payload).headers;
    expect(Object.keys(headers).map((name) => name.toLowerCase())).not.toContain('x-antseed-free-tier');
  });

  describe('colony pool payments', () => {
    const channel = '0x' + 'ab'.repeat(32);
    const pay = { cumulativeAmount: '5000', metadata: '0x', signature: '0x' + '11'.repeat(65) };
    const send = async (spmOverrides: Record<string, unknown>, envelopeChannel = channel) => {
      const provider = makeProvider(1, 1, { name: 'colony', services: ['k3'] });
      provider.peerCapabilities = [WORKER_E2E_CAPABILITY];
      const worker = '0x' + '77'.repeat(20);
      provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ antseed_e2e: { v: 3, worker, salt: 's', ct: 'c' }, usage: { prompt_tokens: 6, completion_tokens: 3 } })) }));
      const recordWorkerAnswer = vi.fn();
      const handler = makeSellerRequestHandler({
        providers: [provider],
        sellerPaymentManager: makeSpmMock({ getChannelByPeer: () => ({ sessionId: channel, authMax: '1000000' }), recordWorkerAnswer, ...spmOverrides }),
        sessionTracker: null,
        channelsClient: {} as any,
        announcer: null,
        emit: () => false,
      });
      const sentFrames: Uint8Array[] = [];
      const { mux } = handler.handleConnection(makeConn(sentFrames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
      await mux.handleFrame({
        type: MessageType.HttpRequest,
        messageId: 1,
        payload: encodeHttpRequest({
          requestId: 'colony-1',
          method: 'POST',
          path: '/v1/chat/completions',
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ model: 'k3', antseed_e2e: { v: 3, recipients: [], ct: '', channel: envelopeChannel, pay } })),
        }),
      });
      const frame = sentFrames.map((f) => decodeFrame(f)).find((d) => d?.message.type === MessageType.HttpResponse);
      return { provider, recordWorkerAnswer, worker, response: decodeHttpResponse(frame!.message.payload) };
    };

    it('admits the payment a request carries before its worker gets it, and records the worker that answered', async () => {
      const admitWorkerPayment = vi.fn(async () => null);
      const { provider, recordWorkerAnswer, worker, response } = await send({ admitWorkerPayment });
      expect(admitWorkerPayment).toHaveBeenCalledWith('b'.repeat(40), channel, pay, expect.anything());
      expect(provider.handleRequest).toHaveBeenCalledOnce();
      expect(response.statusCode).toBe(200);
      expect(recordWorkerAnswer).toHaveBeenCalledWith(channel, worker);
    });

    it('never sends a worker a request whose payment the seller would not settle', async () => {
      const { provider, response } = await send({ admitWorkerPayment: vi.fn(async () => 'it credits a worker more') });
      expect(provider.handleRequest).not.toHaveBeenCalled();
      expect(response.statusCode).toBe(409);
      expect(JSON.parse(new TextDecoder().decode(response.body)).error.code).toBe('worker_payment_refused');
    });

    it('never sends a worker a request whose payment is for another channel', async () => {
      const admitWorkerPayment = vi.fn(async () => null);
      const { provider, response } = await send({ admitWorkerPayment }, '0x' + 'cd'.repeat(32));
      expect(admitWorkerPayment).not.toHaveBeenCalled();
      expect(provider.handleRequest).not.toHaveBeenCalled();
      expect(response.statusCode).toBe(409);
    });
  });

  describe('free allowance on a priced service', () => {
    const send = async (covered: boolean, screen: () => unknown = serveAll, colonyPool = false) => {
      const provider = makeProvider(1, 1, { name: 'paid-tier', services: ['k3'] });
      if (colonyPool) provider.peerCapabilities = [WORKER_E2E_CAPABILITY];
      provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true, usage: { prompt_tokens: 600, completion_tokens: 300 } })) }));
      const appliesTo = vi.fn((_service: string, options?: { paid?: boolean }) => options?.paid === true);
      const consume = vi.fn(() => ({ allowed: covered, limitedBy: covered ? undefined : 'stake_required', buyerAddress: '0xb' }));
      const sendPaymentRequired = vi.fn();
      const sendNeedAuth = vi.fn();
      const handler = makeSellerRequestHandler({
        providers: [provider],
        sellerPaymentManager: makeSpmMock({ hasSession: () => false, getChannelByPeer: () => undefined, getPaymentRequirements: () => ({ minBudgetPerRequest: '1', suggestedAmount: '1' }) }),
        sellerFreeTierLimiter: { appliesTo, screen, consume, resolveStanding: async () => null } as any,
        sessionTracker: null,
        channelsClient: {} as any,
        announcer: null,
        emit: () => false,
      });
      const sentFrames: Uint8Array[] = [];
      const { mux } = handler.handleConnection(makeConn(sentFrames), 'b'.repeat(40), { sendNeedAuth, sendPaymentRequired } as any);
      await mux.handleFrame({
        type: MessageType.HttpRequest,
        messageId: 1,
        payload: encodeHttpRequest({
          requestId: 'allowance-1',
          method: 'POST',
          path: '/v1/chat/completions',
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ model: 'k3' })),
        }),
      });
      const frame = sentFrames.map((f) => decodeFrame(f)).find((d) => d?.message.type === MessageType.HttpResponse);
      return { provider, appliesTo, consume, sendNeedAuth, response: decodeHttpResponse(frame!.message.payload) };
    };

    it('serves a covered request free, without a payment channel, and says so', async () => {
      const { provider, appliesTo, consume, sendNeedAuth, response } = await send(true);
      expect(appliesTo).toHaveBeenCalledWith('k3', { paid: true });
      expect(consume).toHaveBeenCalledWith(expect.objectContaining({ service: 'k3', paid: true }));
      expect(provider.handleRequest).toHaveBeenCalledOnce();
      expect(response.statusCode).toBe(200);
      expect(response.headers['x-antseed-free-tier']).toBe('covered');
      expect(sendNeedAuth).not.toHaveBeenCalled();
      // The buyer pays nothing for it, and the body's price says the same.
      expect(JSON.parse(new TextDecoder().decode(response.body)).usage.estimated_cost).toBe(0);
    });

    it('never covers a colony pool\'s answer, which its worker is paid for only by the buyer', async () => {
      const { provider, consume, response } = await send(true, serveAll, true);
      expect(consume).not.toHaveBeenCalled();
      expect(provider.handleRequest).not.toHaveBeenCalled();
      expect(response.statusCode).toBe(402);
      expect(response.headers['x-antseed-free-tier']).toBeUndefined();
    });

    it('asks for payment, not a 429, once the allowance does not cover the buyer', async () => {
      const { provider, response } = await send(false);
      expect(provider.handleRequest).not.toHaveBeenCalled();
      expect(response.statusCode).toBe(402);
      expect(response.headers['x-antseed-free-tier']).toBeUndefined();
    });

    it('charges a request screening refuses, without using the allowance', async () => {
      const screen = vi.fn(() => ({
        refusal: { reason: 'new_buyer_context', inputTokens: 40_000, maxInputTokens: 32_000, requests: 3 },
        wouldRefuse: null,
        served: () => {},
      }));
      const { provider, consume, response } = await send(true, screen);
      expect(screen).toHaveBeenCalledWith(expect.objectContaining({ service: 'k3', paid: true }));
      expect(consume).not.toHaveBeenCalled();
      expect(provider.handleRequest).not.toHaveBeenCalled();
      expect(response.statusCode).toBe(402);
    });

    it('records a covered request for conversation matching', async () => {
      const served = vi.fn();
      const { response } = await send(true, () => ({ refusal: null, wouldRefuse: null, served }));
      expect(response.statusCode).toBe(200);
      expect(served).toHaveBeenCalledOnce();
    });
  });

  it('skips the first-time buyer 402 when the requested service has a free override on a paid provider', async () => {
    const provider = makeProvider(10, 20, {
      name: 'mixed-tier',
      services: ['free-model'],
      servicePricing: { 'free-model': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));

    const sendPaymentRequired = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({ hasSession: () => false, getChannelByPeer: () => undefined }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-free-override', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'free-model' })) }) });

    expect(provider.handleRequest).toHaveBeenCalledOnce();
    expect(sendPaymentRequired).not.toHaveBeenCalled();
    const response = decodeHttpResponse(decodeFrame(sentFrames[0]!)!.message.payload);
    expect(response.statusCode).toBe(200);
  });

  it('continues serving a free service even when an existing paid channel is exhausted', async () => {
    const provider = makeProvider(0, 0, { name: 'free-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));

    const sendPaymentRequired = vi.fn();
    const sendNeedAuth = vi.fn();
    const settleSession = vi.fn(async () => {});
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({
        getCumulativeSpend: () => 1_000_000n,
        getAcceptedCumulative: () => 1_000_000n,
        getReserveMax: () => 1_000_000n,
        settleSession,
      }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth, sendPaymentRequired } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-free-exhausted-channel', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })) }) });

    expect(provider.handleRequest).toHaveBeenCalledOnce();
    expect(sendPaymentRequired).not.toHaveBeenCalled();
    expect(sendNeedAuth).not.toHaveBeenCalled();
    expect(settleSession).not.toHaveBeenCalled();
    const responseFrames = sentFrames.map((f) => decodeFrame(f)).filter((d) => d?.message.type === MessageType.HttpResponse);
    expect(responseFrames).toHaveLength(1);
    const response = decodeHttpResponse(responseFrames[0]!.message.payload);
    expect(response.statusCode).toBe(200);
  });

  it('continues serving when delivered spend exactly matches the last accepted auth and reserve covers the next estimate', async () => {
    const provider = makeProvider(1, 1, { name: 'paid-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));

    const sendPaymentRequired = vi.fn();
    const sendNeedAuth = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({ getCumulativeSpend: () => 2_184n, getAcceptedCumulative: () => 2_184n, getReserveMax: () => 1_000_000n }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth, sendPaymentRequired } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-exactly-covered', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })) }) });

    expect(provider.handleRequest).toHaveBeenCalledOnce();
    expect(sendPaymentRequired).not.toHaveBeenCalled();
    expect(sendNeedAuth).toHaveBeenCalledOnce();
    const responseFrames = sentFrames.map((f) => decodeFrame(f)).filter((d) => d?.message.type === MessageType.HttpResponse);
    expect(responseFrames).toHaveLength(1);
    const response = decodeHttpResponse(responseFrames[0]!.message.payload);
    expect(response.statusCode).toBe(200);
  });

  it('continues serving when the next estimate exceeds locked reserve by default', async () => {
    const provider = makeProvider(0, 1_000_000, { name: 'paid-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));

    const sendPaymentRequired = vi.fn();
    const sendNeedAuth = vi.fn();
    const settleSession = vi.fn(async () => {});
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({
        getCumulativeSpend: () => 100_000n,
        getAcceptedCumulative: () => 100_000n,
        getReserveMax: () => 1_000_000n,
        settleSession,
      }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth, sendPaymentRequired } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-estimate-within-overdraft', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test', max_tokens: 1 })) }) });

    expect(provider.handleRequest).toHaveBeenCalledOnce();
    expect(sendPaymentRequired).not.toHaveBeenCalled();
    expect(settleSession).not.toHaveBeenCalled();
    const response = decodeHttpResponse(decodeFrame(sentFrames[0]!)!.message.payload);
    expect(response.statusCode).toBe(200);
  });

  it('closes below-threshold channels when the next estimate exceeds locked reserve', async () => {
    const provider = makeProvider(0, 1_000_000, { name: 'paid-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));

    const sendPaymentRequired = vi.fn();
    const sendNeedAuth = vi.fn();
    const settleSession = vi.fn(async () => {});
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({
        getCumulativeSpend: () => 500_000n,
        getAcceptedCumulative: () => 500_000n,
        getReserveMax: () => 1_000_000n,
        settleSession,
      }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      reserveEstimateOverdraftUsdc: 0n,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth, sendPaymentRequired } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-estimate-exceeds-reserve', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test', max_tokens: 1 })) }) });

    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(sendNeedAuth).not.toHaveBeenCalled();
    expect(settleSession).toHaveBeenCalledWith('b'.repeat(40));
    expect(sendPaymentRequired).toHaveBeenCalledWith(expect.objectContaining({ code: PAYMENT_CODE_CHANNEL_EXHAUSTED, requiredCumulativeAmount: '500000', reserveMaxAmount: '1000000' }));
    const response = decodeHttpResponse(decodeFrame(sentFrames[0]!)!.message.payload);
    const body = JSON.parse(new TextDecoder().decode(response.body));
    expect(response.statusCode).toBe(402);
    expect(body).toMatchObject({
      code: PAYMENT_CODE_CHANNEL_EXHAUSTED,
      requiredCumulativeAmount: '500000',
      reserveMaxAmount: '1000000',
      estimatedRequestCost: '1000000',
      remainingLockedReserve: '500000',
      estimatedMaxOutputTokens: '1',
    });
    expect(BigInt(body.estimatedInputTokens)).toBeGreaterThan(0n);
  });

  it('checks the chain before closing a channel whose estimate only exceeds a stale stored ceiling', async () => {
    const provider = makeProvider(0, 1_000_000, { name: 'paid-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));
    let reserveMax = 1_000_000n;
    const settleSession = vi.fn(async () => {});
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({
        getCumulativeSpend: () => 500_000n,
        getAcceptedCumulative: () => 500_000n,
        getReserveMax: () => reserveMax,
        // A top-up to 3M confirmed on-chain but is not in the store.
        refreshReserveMaxFromChain: vi.fn(async () => { reserveMax = 3_000_000n; return reserveMax; }),
        settleSession,
      }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      reserveEstimateOverdraftUsdc: 0n,
      emit: () => false,
    });
    const sentFrames: Uint8Array[] = [];
    const { mux } = handler.handleConnection(makeConn(sentFrames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-estimate-stale-ceiling', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test', max_tokens: 1 })) }) });

    expect(settleSession).not.toHaveBeenCalled();
    expect(provider.handleRequest).toHaveBeenCalledTimes(1);
  });

  it('stops serving when delivered spend is already at the reserve ceiling', async () => {
    const provider = makeProvider(1, 1, { name: 'paid-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));

    const settleSession = vi.fn(async () => {});
    const sendPaymentRequired = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({ getCumulativeSpend: () => 1_000_000n, getAcceptedCumulative: () => 1_000_000n, settleSession }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-ceiling', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })) }) });

    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(sendPaymentRequired).toHaveBeenCalledOnce();
    expect(settleSession).toHaveBeenCalledOnce();
    const response = decodeHttpResponse(decodeFrame(sentFrames[0]!)!.message.payload);
    const body = JSON.parse(new TextDecoder().decode(response.body));
    expect(response.statusCode).toBe(402);
    expect(body).toMatchObject({ code: PAYMENT_CODE_CHANNEL_EXHAUSTED, requiredCumulativeAmount: '1000000', reserveMaxAmount: '1000000' });
  });

  it('stops serving once delivered spend is ahead of the last accepted auth', async () => {
    const provider = makeProvider(1, 1, { name: 'paid-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));

    const sendPaymentRequired = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({ getCumulativeSpend: () => 2_184n, getAcceptedCumulative: () => 0n }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-exhausted-budget', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })) }) });

    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(sendPaymentRequired).toHaveBeenCalledOnce();
    expect(sentFrames).toHaveLength(1);
    const decoded = decodeFrame(sentFrames[0]!);
    expect(decoded?.message.type).toBe(MessageType.HttpResponse);
    const response = decodeHttpResponse(decoded!.message.payload);
    expect(response.statusCode).toBe(402);
  });

  it('closes and flags the channel when unsigned delivered spend exceeds the reserve ceiling', async () => {
    const provider = makeProvider(1, 1, { name: 'paid-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));

    const sendPaymentRequired = vi.fn();
    const sendNeedAuth = vi.fn();
    const settleSession = vi.fn(async () => {});
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({
        getChannelByPeer: () => ({ sessionId: 'session-1', authMax: '950001' }),
        getCumulativeSpend: () => 1_000_001n,
        getAcceptedCumulative: () => 950_001n,
        settleSession,
      }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth, sendPaymentRequired } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-near-ceiling', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })) }) });

    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(sendNeedAuth).not.toHaveBeenCalled();
    expect(settleSession).toHaveBeenCalledOnce();
    expect(settleSession.mock.calls[0]?.[0]).toBe('b'.repeat(40));
    expect(settleSession.mock.calls[0]?.[1]?.settleOnly).not.toBe(true);
    expect(sendPaymentRequired).toHaveBeenCalledWith(expect.objectContaining({ code: PAYMENT_CODE_CHANNEL_EXHAUSTED, requiredCumulativeAmount: '1000001', reserveMaxAmount: '1000000' }));
    const decoded = decodeFrame(sentFrames[0]!);
    expect(decoded?.message.type).toBe(MessageType.HttpResponse);
    const response = decodeHttpResponse(decoded!.message.payload);
    expect(response.statusCode).toBe(402);
    const body = JSON.parse(new TextDecoder().decode(response.body));
    expect(body).toMatchObject({ code: PAYMENT_CODE_CHANNEL_EXHAUSTED, requiredCumulativeAmount: '1000001', reserveMaxAmount: '1000000' });
  });

  it('does not route a blocked channel after permanent top-up failure', async () => {
    const provider = makeProvider(1, 1, { name: 'paid-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));

    const sendPaymentRequired = vi.fn();
    const settleSession = vi.fn(async () => {});
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({
        getCumulativeSpend: () => 900_000n,
        getAcceptedCumulative: () => 900_000n,
        getReserveMax: () => 1_000_000n,
        getEffectiveReserveMax: () => 1_000_000n,
        isChannelBlocked: () => true,
        settleSession,
      }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-blocked-topup', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })) }) });

    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(sendPaymentRequired).toHaveBeenCalledWith(expect.objectContaining({ code: PAYMENT_CODE_CHANNEL_EXHAUSTED, requiredCumulativeAmount: '900000', reserveMaxAmount: '1000000' }));
    expect(settleSession).toHaveBeenCalledOnce();
    const response = decodeHttpResponse(decodeFrame(sentFrames[0]!)!.message.payload);
    expect(response.statusCode).toBe(402);
  });

  it('stops serving when spend reached the on-chain ceiling even if a higher topUp is pending', async () => {
    const provider = makeProvider(1, 1, { name: 'paid-tier', services: ['local-test'] });
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }));

    const sendPaymentRequired = vi.fn();
    const sendNeedAuth = vi.fn();
    const handler = makeSellerRequestHandler({
      providers: [provider],
      sellerPaymentManager: makeSpmMock({
        getCumulativeSpend: () => 1_000_000n,
        getAcceptedCumulative: () => 1_000_000n,
        getReserveMax: () => 1_000_000n,
      }),
      sessionTracker: null,
      channelsClient: {} as any,
      announcer: null,
      emit: () => false,
    });

    const sentFrames: Uint8Array[] = [];
    const conn = makeConn(sentFrames);
    const paymentMux = { sendNeedAuth, sendPaymentRequired } as any;
    const { mux } = handler.handleConnection(conn, 'b'.repeat(40), paymentMux);

    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-pending-topup', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'local-test' })) }) });

    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(sendPaymentRequired).toHaveBeenCalledWith(expect.objectContaining({ code: PAYMENT_CODE_CHANNEL_EXHAUSTED, reserveMaxAmount: '1000000' }));
    expect(sendNeedAuth).not.toHaveBeenCalled();
    const response = decodeHttpResponse(decodeFrame(sentFrames[0]!)!.message.payload);
    expect(response.statusCode).toBe(402);
  });
});

it('asks the buyer for the unsigned spend before parking a request on it, once per spend level', async () => {
  let accepted = 100_000n;
  const sendNeedAuth = vi.fn();
  const promptedBeforeWait: boolean[] = [];
  const handler = makeSellerRequestHandler({
    providers: [makeProvider(1, 1, { name: 'openai', services: ['test-model'] })],
    sellerPaymentManager: makeSpmMock({
      getCumulativeSpend: () => 300_000n,
      getAcceptedCumulative: () => accepted,
      getReserveMax: () => 1_000_000n,
      awaitAcceptedAtLeast: async (_channelId: string, target: bigint) => {
        promptedBeforeWait.push(sendNeedAuth.mock.calls.some(([payload]) => payload.requiredCumulativeAmount === target.toString()));
        accepted = target;
        return true;
      },
    }),
    channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false,
  });
  const frames: Uint8Array[] = [];
  const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth, sendPaymentRequired: vi.fn() } as any);
  for (const messageId of [1, 2]) {
    accepted = 100_000n;
    await mux.handleFrame({ type: MessageType.HttpRequest, messageId, payload: encodeHttpRequest({
      requestId: `r-${messageId}`, method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ model: 'test-model', messages: [] })),
    }) });
  }

  expect(promptedBeforeWait).toEqual([true, true]);
  const prompts = sendNeedAuth.mock.calls.filter(([payload]) => payload.lastRequestCost == null);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]![0]).toMatchObject({ requiredCumulativeAmount: '300000', currentAcceptedCumulative: '100000' });
});

it('re-reads the spend after a parked catch-up: an auth for the earlier spend never releases newer unpaid work', async () => {
  for (const coversNewSpend of [false, true]) {
    let spent = 300_000n;
    let accepted = 100_000n;
    const targets: bigint[] = [];
    const handler = makeSellerRequestHandler({
      providers: [makeProvider(1, 1, { name: 'openai', services: ['test-model'] })],
      sellerPaymentManager: makeSpmMock({
        getCumulativeSpend: () => spent,
        getAcceptedCumulative: () => accepted,
        getReserveMax: () => 1_000_000n,
        awaitAcceptedAtLeast: async (_channelId: string, target: bigint) => {
          targets.push(target);
          if (targets.length === 1) {
            // The auth for 300k lands, but another request finished meanwhile.
            spent = 400_000n;
            accepted = target;
            return true;
          }
          if (!coversNewSpend) return false;
          accepted = target;
          return true;
        },
      }),
      channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false,
    });
    const frames: Uint8Array[] = [];
    const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
      requestId: 'parked', method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ model: 'test-model', messages: [] })),
    }) });

    expect(targets).toEqual([300_000n, 400_000n]);
    const status = decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload).statusCode;
    expect(status).toBe(coversNewSpend ? 200 : 402);
  }
});

it('never serves a request parked on a catch-up when its channel is evicted during the wait', async () => {
  let spent = 300_000n;
  let accepted = 100_000n;
  let channel: { sessionId: string; authMax: string } | null = { sessionId: 'session-1', authMax: '1000000' };
  const provider = makeProvider(1, 1, { name: 'openai', services: ['test-model'] });
  const handleRequest = vi.spyOn(provider, 'handleRequest');
  const handler = makeSellerRequestHandler({
    providers: [provider],
    sellerPaymentManager: makeSpmMock({
      getChannelByPeer: () => channel,
      getCumulativeSpend: () => spent,
      getAcceptedCumulative: () => accepted,
      getReserveMax: () => 1_000_000n,
      awaitAcceptedAtLeast: async () => {
        // Eviction forgets the counters and releases waiters with false.
        channel = null;
        spent = 0n;
        accepted = 0n;
        return false;
      },
    }),
    channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false,
  });
  const frames: Uint8Array[] = [];
  const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
  await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
    requestId: 'parked-evicted', method: 'POST', path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ model: 'test-model', messages: [] })),
  }) });

  expect(handleRequest).not.toHaveBeenCalled();
  expect(decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload).statusCode).toBe(402);
});

it('judges exhaustion on the reserve ceiling after a parked catch-up, so a top-up that landed meanwhile keeps the channel open', async () => {
  let spent = 2_500_000n;
  let accepted = 1_900_000n;
  let reserveMax = 2_000_000n;
  const settleSession = vi.fn(async () => {});
  const handler = makeSellerRequestHandler({
    providers: [makeProvider(1, 1, { name: 'openai', services: ['test-model'] })],
    sellerPaymentManager: makeSpmMock({
      getCumulativeSpend: () => spent,
      getAcceptedCumulative: () => accepted,
      getReserveMax: () => reserveMax,
      settleSession,
      awaitAcceptedAtLeast: async (_channelId: string, target: bigint) => {
        // The top-up to 4M confirms, then the buyer's auth for the spend lands.
        reserveMax = 4_000_000n;
        accepted = target;
        return true;
      },
    }),
    channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false,
  });
  const frames: Uint8Array[] = [];
  const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
  await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
    requestId: 'parked-topped-up', method: 'POST', path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ model: 'test-model', messages: [] })),
  }) });

  expect(decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload).statusCode).toBe(200);
  expect(settleSession).not.toHaveBeenCalled();
});

it('checks a stale stored ceiling against the chain before closing a channel as exhausted', async () => {
  // After a restart the store says 7M, but a top-up to 8M confirmed on-chain.
  let reserveMax = 7_000_000n;
  const settleSession = vi.fn(async () => {});
  const refreshReserveMaxFromChain = vi.fn(async () => {
    reserveMax = 8_000_000n;
    return reserveMax;
  });
  const handler = makeSellerRequestHandler({
    providers: [makeProvider(1, 1, { name: 'openai', services: ['test-model'] })],
    sellerPaymentManager: makeSpmMock({
      getCumulativeSpend: () => 7_459_839n,
      getAcceptedCumulative: () => 6_509_280n,
      getReserveMax: () => reserveMax,
      refreshReserveMaxFromChain,
      settleSession,
    }),
    channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false,
  });
  const frames: Uint8Array[] = [];
  const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
  await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
    requestId: 'after-restart', method: 'POST', path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ model: 'test-model', messages: [] })),
  }) });

  const response = decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload);
  expect(refreshReserveMaxFromChain).toHaveBeenCalled();
  // Still a catch-up 402 for the unsigned spend, but not an exhausted one.
  expect(response.statusCode).toBe(402);
  const body = JSON.parse(new TextDecoder().decode(response.body));
  expect(body.code).toBeUndefined();
  expect(body.reserveMaxAmount).toBe('8000000');
  expect(settleSession).not.toHaveBeenCalled();
});

it('never serves a request whose channel closed during the reserve ceiling check', async () => {
  let channel: { sessionId: string; authMax: string } | null = { sessionId: 'session-1', authMax: '1000000' };
  let spent = 1_000_000n;
  let accepted = 1_000_000n;
  let reserveMax = 1_000_000n;
  const provider = makeProvider(1, 1, { name: 'openai', services: ['test-model'] });
  const handleRequest = vi.spyOn(provider, 'handleRequest');
  const handler = makeSellerRequestHandler({
    providers: [provider],
    sellerPaymentManager: makeSpmMock({
      getChannelByPeer: () => channel,
      getCumulativeSpend: () => spent,
      getAcceptedCumulative: () => accepted,
      getReserveMax: () => reserveMax,
      refreshReserveMaxFromChain: async () => {
        // A cooperative close lands meanwhile and forgets the channel.
        channel = null;
        spent = 0n;
        accepted = 0n;
        reserveMax = 0n;
        return 0n;
      },
    }),
    channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false,
  });
  const frames: Uint8Array[] = [];
  const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
  await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
    requestId: 'closed-during-refresh', method: 'POST', path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ model: 'test-model', messages: [] })),
  }) });

  expect(handleRequest).not.toHaveBeenCalled();
  expect(decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload).statusCode).toBe(402);
});

it('waits for a running top-up before treating a channel at its ceiling as exhausted', async () => {
  for (const lands of [true, false]) {
    let reserveMax = 1_000_000n;
    const settleSession = vi.fn(async () => {});
    const handler = makeSellerRequestHandler({
      providers: [makeProvider(1, 1, { name: 'openai', services: ['test-model'] })],
      sellerPaymentManager: makeSpmMock({
        getCumulativeSpend: () => 1_000_000n,
        getAcceptedCumulative: () => 1_000_000n,
        getReserveMax: () => reserveMax,
        settleSession,
        isTopUpRunning: () => true,
        waitForTopUp: async () => {
          if (lands) reserveMax = 2_000_000n;
          return lands;
        },
      }),
      channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false,
    });
    const frames: Uint8Array[] = [];
    const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
      requestId: `at-ceiling-${lands}`, method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ model: 'test-model', messages: [] })),
    }) });

    const response = decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload);
    // Landed: served on the raised ceiling. Still mining: a retryable answer, never a close.
    expect(response.statusCode).toBe(lands ? 200 : 503);
    if (!lands) expect(JSON.parse(new TextDecoder().decode(response.body)).error).toBe('top_up_pending');
    expect(settleSession).not.toHaveBeenCalled();
  }
});

it('waits for a pending top-up to start, between two top-ups, before treating the channel as exhausted', async () => {
  let reserveMax = 1_000_000n;
  const settleSession = vi.fn(async () => {});
  const waitForTopUp = vi.fn(async () => {
    // The next top-up starts and lands.
    reserveMax = 2_000_000n;
    return true;
  });
  const handler = makeSellerRequestHandler({
    providers: [makeProvider(1, 1, { name: 'openai', services: ['test-model'] })],
    sellerPaymentManager: makeSpmMock({
      getCumulativeSpend: () => 1_500_000n,
      getAcceptedCumulative: () => 1_500_000n,
      getReserveMax: () => reserveMax,
      settleSession,
      // The last top-up just landed; the one covering this spend is queued.
      isTopUpRunning: () => false,
      isTopUpPendingFor: (_channelId: string, amount: bigint) => amount > reserveMax && amount <= 2_000_000n,
      waitForTopUp,
    }),
    channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false,
  });
  const frames: Uint8Array[] = [];
  const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
  await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
    requestId: 'between-top-ups', method: 'POST', path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ model: 'test-model', messages: [] })),
  }) });

  expect({
    status: decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload).statusCode,
    covering: waitForTopUp.mock.calls[0]?.[2],
    closed: settleSession.mock.calls.length,
  }).toEqual({ status: 200, covering: 1_500_000n, closed: 0 });
});

describe('a channel at its ceiling while top-ups follow each other', () => {
  /** One request against a seller whose payment manager is the given mock; returns what the buyer got. */
  async function requestAtCeiling(requestId: string, spm: Record<string, unknown>) {
    const settleSession = vi.fn(async () => {});
    const handler = makeSellerRequestHandler({
      providers: [makeProvider(1, 1, { name: 'openai', services: ['test-model'] })],
      sellerPaymentManager: makeSpmMock({ settleSession, ...spm }),
      channelsClient: {} as any, sessionTracker: null, announcer: null, emit: () => false,
    });
    const frames: Uint8Array[] = [];
    const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
    await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
      requestId, method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ model: 'test-model', messages: [] })),
    }) });
    const response = decodeHttpResponse(decodeFrame(frames.at(-1)!)!.message.payload);
    const body = response.statusCode === 200 ? {} : JSON.parse(new TextDecoder().decode(response.body));
    return { status: response.statusCode, answer: body.code ?? body.error ?? null, closed: settleSession.mock.calls.length };
  }

  it('keeps the channel open when the next top-up starts mining while the ceiling is re-read after one lands', async () => {
    // Parallel load over a slow RPC: the awaited top-up lands, and during the chain read that follows,
    // requests that finish push the spend past the new ceiling while the next top-up, which covers it, starts.
    let reserveMax = 1_000_000n;
    let spent = 1_000_000n;
    let running = true;
    const waitForTopUp = vi.fn(async () => {
      reserveMax += 1_000_000n;
      running = false;
      return true;
    });
    const result = await requestAtCeiling('next-top-up-mining', {
      getCumulativeSpend: () => spent,
      getAcceptedCumulative: () => (spent < reserveMax ? spent : reserveMax),
      getReserveMax: () => reserveMax,
      isTopUpRunning: () => running,
      waitForTopUp,
      async refreshReserveMaxFromChain() {
        if (reserveMax === 2_000_000n && spent === 1_000_000n) {
          spent = 2_300_000n;
          running = true;
        }
        return reserveMax;
      },
    });

    expect({ ...result, waits: waitForTopUp.mock.calls.length }).toEqual({ status: 200, answer: null, closed: 0, waits: 2 });
  });

  it('serves, not 402, when the catch-up auth was parked behind a top-up that lands during the wait', async () => {
    // The buyer signed past the old ceiling, so its auth waits for the top-up. On a slow chain the
    // top-up lands just as the catch-up wait runs out, and the parked auth applies a moment later.
    let reserveMax = 1_000_000n;
    let accepted = 1_000_000n;
    let running = true;
    const awaitAcceptedAtLeast = vi.fn(async () => {
      if (awaitAcceptedAtLeast.mock.calls.length === 1) {
        reserveMax = 2_000_000n;
        running = false;
        return false;
      }
      accepted = 1_300_000n;
      return true;
    });
    const result = await requestAtCeiling('auth-parked-behind-top-up', {
      getCumulativeSpend: () => 1_300_000n,
      getAcceptedCumulative: () => accepted,
      getReserveMax: () => reserveMax,
      isTopUpRunning: () => running,
      awaitAcceptedAtLeast,
    });

    expect({ ...result, waits: awaitAcceptedAtLeast.mock.calls.length }).toEqual({ status: 200, answer: null, closed: 0, waits: 2 });
  });

  it('still answers 402 when the catch-up never arrives and no top-up raised the ceiling', async () => {
    const awaitAcceptedAtLeast = vi.fn(async () => false);
    const result = await requestAtCeiling('no-catch-up', {
      getCumulativeSpend: () => 1_300_000n,
      getAcceptedCumulative: () => 1_000_000n,
      getReserveMax: () => 2_000_000n,
      awaitAcceptedAtLeast,
    });

    expect({ status: result.status, closed: result.closed, waits: awaitAcceptedAtLeast.mock.calls.length }).toEqual({ status: 402, closed: 0, waits: 1 });
  });

  it('waits for a top-up that starts during the ceiling read when none was running on entry', async () => {
    // Nothing is mining or queued when the request reaches the ceiling. During the chain read the buyer's
    // next ReserveAuth arrives, its top-up starts, and requests that finish push the spend past the ceiling.
    let reserveMax = 1_000_000n;
    let spent = 1_000_000n;
    let running = false;
    const waitForTopUp = vi.fn(async () => {
      reserveMax = 2_000_000n;
      running = false;
      return true;
    });
    const result = await requestAtCeiling('top-up-starts-during-read', {
      getCumulativeSpend: () => spent,
      getAcceptedCumulative: () => (spent < reserveMax ? spent : reserveMax),
      getReserveMax: () => reserveMax,
      isTopUpRunning: () => running,
      waitForTopUp,
      async refreshReserveMaxFromChain() {
        if (spent === 1_000_000n) {
          spent = 1_300_000n;
          running = true;
        }
        return reserveMax;
      },
    });

    expect({ ...result, waits: waitForTopUp.mock.calls.length }).toEqual({ status: 200, answer: null, closed: 0, waits: 1 });
  });

  it('answers a retryable 503, never exhausted, when a top-up is still mining at the end of the wait budget', async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      let reserveMax = 1_000_000n;
      let spent = 1_000_000n;
      // Each top-up takes 8 s to land, the spend is past the new ceiling by then, and the next one is mining.
      const waitForTopUp = vi.fn(async () => {
        now += 8_000;
        reserveMax += 1_000_000n;
        spent = reserveMax + 300_000n;
        return true;
      });
      const result = await requestAtCeiling('top-ups-keep-mining', {
        getCumulativeSpend: () => spent,
        getAcceptedCumulative: () => (spent < reserveMax ? spent : reserveMax),
        getReserveMax: () => reserveMax,
        isTopUpRunning: () => true,
        waitForTopUp,
      });

      expect({ ...result, waits: waitForTopUp.mock.calls.length }).toEqual({ status: 503, answer: 'top_up_pending', closed: 0, waits: 2 });
    } finally {
      clock.mockRestore();
    }
  });

  it('closes as exhausted after one wait when the spend is past the new ceiling and no top-up covers it', async () => {
    let reserveMax = 1_000_000n;
    let spent = 1_000_000n;
    let running = true;
    const waitForTopUp = vi.fn(async () => {
      reserveMax = 2_000_000n;
      spent = 2_300_000n;
      running = false;
      return true;
    });
    const result = await requestAtCeiling('nothing-covers-the-spend', {
      getCumulativeSpend: () => spent,
      getAcceptedCumulative: () => (spent < reserveMax ? spent : reserveMax),
      getReserveMax: () => reserveMax,
      isTopUpRunning: () => running,
      waitForTopUp,
    });

    expect({ ...result, waits: waitForTopUp.mock.calls.length }).toEqual({ status: 402, answer: PAYMENT_CODE_CHANNEL_EXHAUSTED, closed: 1, waits: 1 });
  });

  it('closes a blocked channel even while a restart would have it ask the buyer again', async () => {
    expect(await requestAtCeiling('restarted-blocked', {
      getCumulativeSpend: () => 1_500_000n,
      getAcceptedCumulative: () => 900_000n,
      getReserveMax: () => 1_000_000n,
      askAfterRestart: () => true,
      isChannelBlocked: () => true,
    })).toEqual({ status: 402, answer: PAYMENT_CODE_CHANNEL_EXHAUSTED, closed: 1 });
  });

  it('waits once, not for the whole budget, for a queued top-up that never starts', async () => {
    const waitForTopUp = vi.fn(async () => true);
    const result = await requestAtCeiling('queued-top-up-never-starts', {
      getCumulativeSpend: () => 1_500_000n,
      getAcceptedCumulative: () => 1_000_000n,
      getReserveMax: () => 1_000_000n,
      isTopUpRunning: () => false,
      isTopUpPendingFor: () => true,
      waitForTopUp,
    });

    expect({ ...result, waits: waitForTopUp.mock.calls.length }).toEqual({ status: 402, answer: PAYMENT_CODE_CHANNEL_EXHAUSTED, closed: 1, waits: 1 });
  });
});


/** A speech answer: three 417-byte MPEG-1 layer III frames (128 kbps, 44.1 kHz). */
const SPEECH_MP3 = new Uint8Array(417 * 3);
for (const offset of [0, 417, 834]) SPEECH_MP3.set([0xff, 0xfb, 0x90, 0x00], offset);

describe('speech seller payments', () => {
  function setup(providerResponse?: { statusCode: number; contentType: string; body: Uint8Array }) {
    let spend = 0n;
    const provider = makeProvider(0.1, 0.45, { name: 'openai', services: ['tts-kokoro'] });
    provider.serviceApiProtocols = { 'tts-kokoro': ['openai-audio-speech'] };
    // $62.50 per million characters.
    provider.serviceUnitBillingModels = { 'tts-kokoro': { 'openai-audio-speech': { version: 1, components: [{ unit: 'input_characters', priceUsd: 0.0000625 }] } } };
    provider.serviceCapabilities = { 'tts-kokoro': { inputs: ['text'], outputs: ['audio'], speech: { voices: ['af_sky', 'am_adam'] } } };
    const answer = providerResponse ?? { statusCode: 200, contentType: 'audio/mpeg', body: SPEECH_MP3 };
    provider.handleRequest = vi.fn(async request => ({ requestId: request.requestId, statusCode: answer.statusCode, headers: { 'content-type': answer.contentType }, body: answer.body }));
    delete (provider as Partial<Provider>).handleRequestStream;
    const spm = makeSpmMock({
      recordSpend: vi.fn((_channel: string, amount: bigint) => { spend += amount; }),
      getCumulativeSpend: () => spend, getAcceptedCumulative: () => spend,
    });
    const frames: Uint8Array[] = [];
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() };
    const handler = makeSellerRequestHandler({ providers: [provider], sellerPaymentManager: spm, sessionTracker: null, channelsClient: {} as any, announcer: null, emit: () => false });
    const { mux } = handler.handleConnection(makeConn(frames), 'b'.repeat(40), paymentMux as any);
    const send = async (body: Record<string, unknown>, requestId = 'speech') => {
      await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
        requestId, method: 'POST', path: '/v1/audio/speech',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify(body)),
      }) });
      return frames.map(frame => decodeHttpResponse(decodeFrame(frame).message!.payload)).reverse().find(response => response.requestId === requestId)!;
    };
    return { provider, spm, paymentMux, send };
  }

  it('charges the characters of a delivered speech and passes the audio through', async () => {
    const harness = setup();
    const response = await harness.send({ model: 'tts-kokoro', input: 'a'.repeat(1000), voice: 'af_sky' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('audio/mpeg');
    expect(Array.from(response.body)).toEqual(Array.from(SPEECH_MP3));
    expect(harness.spm.recordSpend).toHaveBeenCalledWith('session-1', 62_500n, undefined);
    expect(harness.paymentMux.sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({ lastRequestCost: '62500', billingUsage: { version: 1, units: { input_characters: '1000' } } }));
  });

  it('refuses a voice the service does not offer before reaching the upstream or charging', async () => {
    const harness = setup();
    const response = await harness.send({ model: 'tts-kokoro', input: 'Hello', voice: 'alloy' });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(new TextDecoder().decode(response.body))).toEqual({
      error: { code: 'unsupported_voice', message: 'Voice "alloy" is not offered by this service. Available voices: af_sky, am_adam' },
    });
    expect(harness.provider.handleRequest).not.toHaveBeenCalled();
    expect(harness.spm.recordSpend).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([['a number', 5], ['a list', ['Hello']]])('refuses speech input sent as %s before reaching the upstream or asking for payment', async (_name, input) => {
    const harness = setup();
    const response = await harness.send({ model: 'tts-kokoro', input, voice: 'af_sky' });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(new TextDecoder().decode(response.body)).error.code).toBe('invalid_billing_request');
    expect(harness.provider.handleRequest).not.toHaveBeenCalled();
    expect(harness.paymentMux.sendNeedAuth).not.toHaveBeenCalled();
    expect(harness.spm.recordSpend).not.toHaveBeenCalled();
  });

  it('charges nothing when the upstream refuses, even with an audio content type', async () => {
    const harness = setup({ statusCode: 400, contentType: 'audio/mpeg; charset=utf-8', body: new TextEncoder().encode('{"error":"Voice is not supported"}') });
    expect((await harness.send({ model: 'tts-kokoro', input: 'Hello', voice: 'af_sky' })).statusCode).toBe(400);
    expect(harness.spm.recordSpend).toHaveBeenCalledWith('session-1', 0n, undefined);
  });
});

/**
 * The seller's side of a buyer's connection, open, emitting its state changes: what the seller
 * sends is kept in `frames` and, decoded, handed to `onMessage` (a buyer's mux, when there is one).
 */
function sellerConnection(frames: Uint8Array[], onMessage?: (message: NonNullable<ReturnType<typeof decodeFrame>['message']>) => void) {
  return Object.assign(new EventEmitter(), {
    state: ConnectionState.Open as ConnectionState,
    send: (frame: Uint8Array) => {
      frames.push(frame);
      const message = decodeFrame(frame).message;
      if (message) onMessage?.(message);
    },
    hasRemoteCapability: () => false,
    remoteAddress: '203.0.113.7',
  });
}

describe('unpaid requests in flight on a session channel', () => {
  // $10 per million tokens each way: a request that asks for at most 40k
  // output tokens is estimated at a little over 400_000 (0.40 USDC).
  const reserve = 1_000_000n;
  const answer = (requestId: string, statusCode: number, usage: { prompt_tokens: number; completion_tokens: number }) => ({
    requestId, statusCode, headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage })),
  });
  function setup(options: { maxTokens?: number; buyerSigns?: boolean } = {}) {
    let spent = 0n;
    let accepted = 0n;
    const paymentWaiters: Array<{ target: bigint; resolve: (reached: boolean) => void }> = [];
    const provider = makeProvider(10, 10, { name: 'openai', services: ['test-model'] });
    let release!: () => void;
    let gate = new Promise<void>(resolve => { release = resolve; });
    let respond = async (request: SerializedHttpRequest) => answer(request.requestId, 200, { prompt_tokens: 10, completion_tokens: 10 });
    const failers = new Map<string, (error: Error) => void>();
    const handleRequest = vi.fn((request: SerializedHttpRequest) => new Promise<Awaited<ReturnType<typeof respond>>>((resolve, reject) => {
      failers.set(request.requestId, reject);
      gate.then(() => respond(request)).then(resolve, reject);
    }));
    provider.handleRequest = handleRequest;
    const spm = makeSpmMock({
      getReserveMax: () => reserve,
      getCumulativeSpend: () => spent,
      getAcceptedCumulative: () => accepted,
      recordSpend: vi.fn((_channel: string, amount: bigint) => { spent += amount; }),
      // A buyer that signs is waited for as the payment manager waits, until the timeout;
      // one that never signs is not waited for, as if every wait had already run out.
      awaitAcceptedAtLeast: vi.fn((_channel: string, target: bigint, timeoutMs: number, signal?: AbortSignal) => {
        if (accepted >= target) return Promise.resolve(true);
        if (options.buyerSigns !== true || signal?.aborted) return Promise.resolve(false);
        return new Promise<boolean>(resolve => {
          const waiter = { target, resolve: (reached: boolean) => { clearTimeout(timer); resolve(reached); } };
          const giveUp = () => {
            if (!paymentWaiters.includes(waiter)) return;
            paymentWaiters.splice(paymentWaiters.indexOf(waiter), 1);
            waiter.resolve(false);
          };
          const timer = setTimeout(giveUp, timeoutMs);
          signal?.addEventListener('abort', giveUp, { once: true });
          paymentWaiters.push(waiter);
        });
      }),
    });
    const frames: Uint8Array[] = [];
    // Buyer limits that admit every request and count the reservations still open.
    let openReservations = 0;
    const sellerBuyerLimiter = {
      admit: () => {
        openReservations += 1;
        return { admitted: true, reservation: { finish: () => { openReservations -= 1; } } };
      },
    };
    const handler = makeSellerRequestHandler({ providers: [provider], sellerPaymentManager: spm, sessionTracker: null, channelsClient: {} as any, announcer: null, emit: () => false, sellerBuyerLimiter: sellerBuyerLimiter as any });
    // The seller's side of the buyer's connection: what it sends is kept, and handed to the buyer's mux once there is one.
    let buyerMux: ProxyMux | null = null;
    const conn = sellerConnection(frames, (message) => { if (buyerMux) void buyerMux.handleFrame(message); });
    const { mux } = handler.handleConnection(conn as any, 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
    /** Per request id, how many times the buyer sent it. */
    const attempts = new Map<string, number>();
    /** A buyer on this connection, with its own mux; it runs no payments, so the test signs for it. */
    const buyer = (config: BuyerRequestHandlerConfig) => {
      const toSeller = new ProxyMux({
        send: (data: Uint8Array) => {
          const message = decodeFrame(data).message;
          if (!message) return;
          if (message.type === MessageType.HttpRequest) {
            const { requestId } = decodeHttpRequest(message.payload);
            attempts.set(requestId, (attempts.get(requestId) ?? 0) + 1);
          }
          void mux.handleFrame(message);
        },
      } as any);
      buyerMux = toSeller;
      return new BuyerRequestHandler(config, {
        localPeerId: 'b'.repeat(40),
        negotiator: null,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => ({ state: ConnectionState.Open }) as any,
        getMux: () => toSeller as any,
        getVerificationMux: () => ({}) as any,
        registerPaymentMux: () => {},
      });
    };
    let messageId = 0;
    const jsonBody = () => new TextEncoder().encode(JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'hi' }], ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}) }));
    /** Hands the seller `request` and resolves with its response. */
    const deliver = async (request: SerializedHttpRequest) => {
      messageId += 1;
      await mux.handleFrame({ type: MessageType.HttpRequest, messageId, payload: encodeHttpRequest(request) });
      return responseFor(frames, request.requestId);
    };
    const chatRequest = (requestId: string, multipart = false): SerializedHttpRequest => ({
      requestId, method: 'POST', path: '/v1/chat/completions',
      ...(multipart ? form([text('model', 'test-model')]) : { headers: { 'content-type': 'application/json' }, body: jsonBody() }),
    });
    const send = (requestId: string, multipart = false) => deliver(chatRequest(requestId, multipart));
    const internals = handler as unknown as { _inFlightRequestBytes: { usedBytes: number }; _inFlightReleaseWaiters: Map<string, Set<unknown>> };
    return {
      spm, handler, handleRequest, send, deliver, chatRequest, buyer,
      spent: () => spent,
      /** How many times the buyer sent `requestId`. */
      attempts: (requestId: string) => attempts.get(requestId) ?? 0,
      /** How many times the seller turned `requestId` away with a 429. */
      refusals: (requestId: string) => responsesFor(frames, requestId).filter(response => response.statusCode === 429).length,
      /** Request body bytes the seller holds, and the buyer-limit reservations still open. */
      held: () => ({ bytes: internals._inFlightRequestBytes.usedBytes, reservations: openReservations }),
      /** Requests registered to be woken by a release on a channel. */
      releaseWaiters: () => [...internals._inFlightReleaseWaiters.values()].reduce((count, waiters) => count + waiters.size, 0),
      /** The buyer cancels `requestId`. */
      cancel: async (requestId: string) => {
        messageId += 1;
        await mux.handleFrame({ type: MessageType.HttpRequestCancel, messageId, payload: encodeHttpResponseChunk({ requestId, data: new Uint8Array(0), done: false }) });
      },
      connectionState: () => conn.state,
      /** The buyer's connection ends. */
      disconnect: () => {
        conn.state = ConnectionState.Closed;
        conn.emit('stateChange', ConnectionState.Closed);
      },
      /** Waits for a payment still registered with the payment manager. */
      pendingPaymentWaits: () => paymentWaiters.length,
      /** The buyer signs `amount`, by default everything served so far. */
      sign: (amount = spent) => {
        accepted = amount;
        for (const waiter of paymentWaiters.filter(({ target }) => target <= accepted)) {
          paymentWaiters.splice(paymentWaiters.indexOf(waiter), 1);
          waiter.resolve(true);
        }
      },
      respondWith: (next: typeof respond) => { respond = next; },
      /** The provider call for `requestId` ends with an error before it answers. */
      fail: (requestId: string) => failers.get(requestId)!(new Error('upstream gone')),
      openGate: () => release(),
      closeGate: () => { gate = new Promise<void>(resolve => { release = resolve; }); },
    };
  }
  const statuses = async (pending: Promise<{ statusCode: number }>[]) => (await Promise.all(pending)).map(response => response.statusCode).sort();
  /** Runs `body` on a fake clock, so a wait of minutes takes none. */
  async function onFakeClock(body: () => Promise<void>): Promise<void> {
    vi.useFakeTimers();
    try {
      await body();
    } finally {
      vi.useRealTimers();
    }
  }

  it('admits a flood on a channel the buyer signed nothing on only while its estimates fit the reserve', async () => {
    const harness = setup({ maxTokens: 40_000 });
    const pending = ['a', 'b', 'c', 'd', 'e'].map(id => harness.send(id));
    // Two estimates fit in the reserve; the rest are refused before any reaches the provider.
    await vi.waitFor(() => expect(harness.handleRequest).toHaveBeenCalledTimes(2));
    harness.openGate();
    const responses = await Promise.all(pending);
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 200, 429, 429, 429]);
    const refused = responses.find(response => response.statusCode === 429)!;
    expect(refused.headers['retry-after']).toBeDefined();
    expect(JSON.parse(new TextDecoder().decode(refused.body))).toMatchObject({ error: { code: 'channel_reserve_in_flight' } });
    expect(harness.handleRequest).toHaveBeenCalledTimes(2);
    // A refusal never closes the channel: an honest buyer's first payment lifts it.
    expect(harness.spm.settleSession).not.toHaveBeenCalled();
  });

  it('admits the waiting requests of a buyer that signs as answers arrive', async () => {
    const harness = setup({ maxTokens: 40_000, buyerSigns: true });
    const pending = ['a', 'b', 'c', 'd', 'e'].map(id => harness.send(id));
    await vi.waitFor(() => expect(harness.handleRequest.mock.calls.length).toBeGreaterThanOrEqual(2));
    harness.openGate();
    // The first answers are paid, and the requests that waited for that payment are served.
    await vi.waitFor(() => expect(harness.spm.recordSpend.mock.calls.length).toBeGreaterThanOrEqual(2));
    harness.sign();
    expect(await statuses(pending)).toEqual([200, 200, 200, 200, 200]);
    // Once the buyer pays, its concurrent requests are admitted at once, as before.
    harness.sign();
    harness.closeGate();
    const next = ['f', 'g', 'h', 'i'].map(id => harness.send(id));
    await vi.waitFor(() => expect(harness.handleRequest).toHaveBeenCalledTimes(9));
    harness.openGate();
    expect(await statuses(next)).toEqual([200, 200, 200, 200]);
  });

  it('answers a request that does not fit with a retryable 429 after only the short catch-up wait', () => onFakeClock(async () => {
    const harness = setup({ maxTokens: 40_000, buyerSigns: true });
    const pending = ['a', 'b', 'c'].map(id => harness.send(id));
    await vi.waitFor(() => expect(harness.handleRequest).toHaveBeenCalledTimes(2));
    let answered = false;
    void pending[2].then(() => { answered = true; });
    // It waits a few seconds for a first payment already on its way, then is turned away, not held.
    await vi.advanceTimersByTimeAsync(4_900);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    const refused = await pending[2];
    expect(refused?.statusCode).toBe(429);
    expect(refused?.headers['retry-after']).toBe('1');
    expect(JSON.parse(new TextDecoder().decode(refused?.body))).toMatchObject({ error: { code: 'channel_reserve_in_flight' } });
    harness.openGate();
    await Promise.all(pending);
    expect(harness.handleRequest).toHaveBeenCalledTimes(2);
    expect(harness.spm.settleSession).not.toHaveBeenCalled();
  }));

  describe('a buyer whose request the seller turns away until the first answer is paid', () => {
    const peer: PeerInfo = { peerId: 'a'.repeat(40) as PeerInfo['peerId'], lastSeen: 0, providers: ['openai'] };
    // The buyer's limit for each answer to start; the first answers take 40 s, and the last request's own answer 25 s.
    const requestTimeoutMs = 60_000;
    function slowFirstAnswers() {
      const harness = setup({ maxTokens: 40_000, buyerSigns: true });
      harness.respondWith(async request => {
        if (request.requestId === 'c') await new Promise(resolve => setTimeout(resolve, 25_000));
        return answer(request.requestId, 200, { prompt_tokens: 10, completion_tokens: 10 });
      });
      return { harness, buyer: harness.buyer({ requestTimeoutMs }) };
    }

    it.each([
      { route: 'a pinned route', options: { pinned: true } },
      { route: 'an automatic route', options: {} },
    ])('retries it on the same seller, with a fresh deadline each time, until it is served on $route', ({ options }) => onFakeClock(async () => {
      const { harness, buyer } = slowFirstAnswers();
      const answers = ['a', 'b', 'c'].map(id => buyer.sendRequest(peer, harness.chatRequest(id), undefined, options));
      await vi.advanceTimersByTimeAsync(40_000);
      harness.openGate();
      await vi.waitFor(() => expect(harness.spm.recordSpend).toHaveBeenCalledTimes(2));
      harness.sign();
      // Its own answer takes 25 s more: past the buyer's limit counted from the first attempt, within its own.
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await Promise.all(answers)).map(response => response.statusCode)).toEqual([200, 200, 200]);
      // The seller turned the last request away several times while the first answers ran.
      expect(harness.refusals('c')).toBeGreaterThan(3);
    }));

    it('stops retrying once the caller gives the request up', () => onFakeClock(async () => {
      const { harness, buyer } = slowFirstAnswers();
      const stop = new AbortController();
      const first = ['a', 'b'].map(id => buyer.sendRequest(peer, harness.chatRequest(id)));
      const last = buyer.sendRequest(peer, harness.chatRequest('c'), undefined, { signal: stop.signal }).catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(12_000);
      const sent = harness.attempts('c');
      expect(sent).toBeGreaterThan(1);
      stop.abort();
      expect(await last).toBeInstanceOf(Error);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(harness.attempts('c')).toBe(sent);
      harness.openGate();
      await vi.waitFor(() => expect(harness.spm.recordSpend).toHaveBeenCalledTimes(2));
      expect((await Promise.all(first)).map(response => response.statusCode)).toEqual([200, 200]);
      expect(harness.handleRequest).toHaveBeenCalledTimes(2);
    }));

    it('returns the 429 once its time budget is spent', () => onFakeClock(async () => {
      const { harness, buyer } = slowFirstAnswers();
      const first = ['a', 'b'].map(id => buyer.sendRequest(peer, harness.chatRequest(id)).catch((error: Error) => error));
      const last = buyer.sendRequest(peer, harness.chatRequest('c'));
      await vi.advanceTimersByTimeAsync(requestTimeoutMs + 10_000);
      const refused = await last;
      expect(refused.statusCode).toBe(429);
      expect(harness.handleRequest).toHaveBeenCalledTimes(2);
      harness.openGate();
      await Promise.all(first);
    }));

    it('shows a streaming caller only the start of the answer it gets, never a 429 it retried', () => onFakeClock(async () => {
      const { harness, buyer } = slowFirstAnswers();
      const first = ['a', 'b'].map(id => buyer.sendRequest(peer, harness.chatRequest(id)));
      const starts: number[] = [];
      const last = buyer.sendRequest(peer, harness.chatRequest('c'), {
        onResponseStart: (response) => { starts.push(response.statusCode); },
        onResponseChunk: () => {},
      });
      await vi.advanceTimersByTimeAsync(12_000);
      expect(harness.refusals('c')).toBeGreaterThan(0);
      harness.openGate();
      await vi.waitFor(() => expect(harness.spm.recordSpend).toHaveBeenCalledTimes(2));
      harness.sign();
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await last).statusCode).toBe(200);
      expect(starts).toEqual([200]);
      await Promise.all(first);
    }));

    it('gives a streaming caller the same time budget for retries as for its answer to start, at least 90 s', () => onFakeClock(async () => {
      const harness = setup({ maxTokens: 40_000, buyerSigns: true });
      // Below the 90 s a stream waits at least for its answer to start.
      const buyer = harness.buyer({ requestTimeoutMs: 20_000 });
      const stream = { onResponseChunk: () => {} };
      const answers = ['a', 'b', 'c'].map(id => buyer.sendRequest(peer, harness.chatRequest(id), stream));
      // The first answers take 60 s: past the configured timeout, inside the streams' 90 s.
      await vi.advanceTimersByTimeAsync(60_000);
      harness.openGate();
      await vi.waitFor(() => expect(harness.spm.recordSpend).toHaveBeenCalledTimes(2));
      harness.sign();
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await Promise.all(answers)).map(response => response.statusCode)).toEqual([200, 200, 200]);
      expect(harness.refusals('c')).toBeGreaterThan(3);
    }));

    it('tells the seller when the caller gives up a request waiting there for room, which then never starts', async () => {
      const harness = setup({ maxTokens: 40_000, buyerSigns: true });
      const buyer = harness.buyer({ requestTimeoutMs });
      const first = ['a', 'b'].map(id => buyer.sendRequest(peer, harness.chatRequest(id)).catch((error: Error) => error));
      const stop = new AbortController();
      const last = buyer.sendRequest(peer, harness.chatRequest('c'), undefined, { signal: stop.signal }).catch((error: Error) => error);
      await vi.waitFor(() => expect(harness.releaseWaiters()).toBe(1));
      stop.abort();
      expect(await last).toBeInstanceOf(Error);
      // An earlier request then ends unbilled and frees a share: nothing waits for it any more.
      harness.fail('a');
      await vi.waitFor(() => expect(harness.releaseWaiters()).toBe(0));
      harness.openGate();
      await Promise.all(first);
      expect(harness.handleRequest).toHaveBeenCalledTimes(2);
      expect(harness.held().reservations).toBe(0);
      expect(harness.connectionState()).toBe(ConnectionState.Open);
    });
  });


  it.each([
    { how: 'the buyer cancels it', end: (harness: ReturnType<typeof setup>) => harness.cancel('c') },
    { how: 'its connection ends', end: (harness: ReturnType<typeof setup>) => harness.disconnect() },
  ])('stops a waiting request at once when $how, and frees what it held', async ({ end }) => {
    const harness = setup({ maxTokens: 40_000, buyerSigns: true });
    const pending = ['a', 'b', 'c'].map(id => harness.send(id));
    await vi.waitFor(() => expect(harness.releaseWaiters()).toBe(1));
    const before = harness.held();
    expect(before.reservations).toBe(3);
    await end(harness);
    // The earlier requests still run; the waiting one gives back its body bytes and its buyer-limit reservation.
    await vi.waitFor(() => expect(harness.held().reservations).toBe(2));
    expect(harness.held().bytes).toBeLessThan(before.bytes);
    expect(harness.releaseWaiters()).toBe(0);
    expect(harness.pendingPaymentWaits()).toBe(0);
    // Nothing is sent for it, and it never reaches the provider.
    expect(await pending[2]).toBeUndefined();
    harness.openGate();
    await Promise.all(pending);
    expect(harness.handleRequest).toHaveBeenCalledTimes(2);
  });

  it('lets only one of two waiting requests take the share one unbilled request frees; the other waits on', async () => {
    const harness = setup({ maxTokens: 40_000, buyerSigns: true });
    const pending = ['a', 'b', 'c', 'd'].map(id => harness.send(id));
    await vi.waitFor(() => expect(harness.releaseWaiters()).toBe(2));
    harness.fail('a');
    await vi.waitFor(() => expect(harness.handleRequest).toHaveBeenCalledTimes(3));
    // The other was woken by the same release before the winner reached the provider, and waits again, unanswered.
    expect(harness.releaseWaiters()).toBe(1);
    expect(harness.refusals('c') + harness.refusals('d')).toBe(0);
    // The one still waiting is served once the buyer pays for the first answers.
    harness.openGate();
    // The failed request records no cost; the two served ones do.
    await vi.waitFor(() => expect(harness.spm.recordSpend).toHaveBeenCalledTimes(3));
    harness.sign();
    const [, ...served] = await Promise.all(pending);
    expect(served.map(response => response.statusCode)).toEqual([200, 200, 200]);
    expect(harness.handleRequest).toHaveBeenCalledTimes(4);
  });

  it('admits a waiting request as soon as an earlier one ends unbilled', async () => {
    const harness = setup({ maxTokens: 40_000, buyerSigns: true });
    const pending = ['a', 'b', 'c'].map(id => harness.send(id));
    await vi.waitFor(() => expect(harness.handleRequest).toHaveBeenCalledTimes(2));
    harness.fail('a');
    await vi.waitFor(() => expect(harness.handleRequest).toHaveBeenCalledTimes(3));
    harness.openGate();
    expect((await pending[2]).statusCode).toBe(200);
    expect((await pending[0]).statusCode).not.toBe(200);
    // The request stopped waiting for a payment that never came: its wait is not left registered.
    expect(harness.pendingPaymentWaits()).toBe(0);
  });

  it('does not admit a waiting request when the first payment leaves newer spend unsigned', () => onFakeClock(async () => {
    const harness = setup({ maxTokens: 40_000, buyerSigns: true });
    const pending = ['a', 'b', 'c'].map(id => harness.send(id));
    await vi.waitFor(() => expect(harness.handleRequest).toHaveBeenCalledTimes(2));
    harness.openGate();
    await vi.waitFor(() => expect(harness.spm.recordSpend).toHaveBeenCalledTimes(2));
    // The buyer pays for the first answer only, and never for the second.
    harness.sign(harness.spm.recordSpend.mock.calls[0][1]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await statuses(pending)).toEqual([200, 200, 402]);
    expect(harness.handleRequest).toHaveBeenCalledTimes(2);
  }));

  it('does not admit a waiting request when the first payment uses the whole reserve', async () => {
    const harness = setup({ maxTokens: 40_000, buyerSigns: true });
    // Each answer costs half the reserve (10k input and 40k output tokens at $10 per million).
    harness.respondWith(async request => answer(request.requestId, 200, { prompt_tokens: 10_000, completion_tokens: 40_000 }));
    const pending = ['a', 'b', 'c'].map(id => harness.send(id));
    await vi.waitFor(() => expect(harness.handleRequest).toHaveBeenCalledTimes(2));
    harness.openGate();
    await vi.waitFor(() => expect(harness.spm.recordSpend).toHaveBeenCalledTimes(2));
    expect(harness.spent()).toBe(reserve);
    harness.sign();
    expect(await statuses(pending)).toEqual([200, 200, 402]);
    expect(harness.handleRequest).toHaveBeenCalledTimes(2);
  });

  // At this price a default output reservation is about 82_000 (8_192 tokens), so a 1 USDC reserve holds twelve.
  it.each([
    // A multipart form names no output limit the seller can read.
    { kind: 'JSON without an output limit', multipart: false },
    { kind: 'token-priced multipart', multipart: true },
  ])('holds $kind at the default output reservation', async ({ multipart }) => {
    const harness = setup();
    const pending = Array.from({ length: 16 }, (_, index) => harness.send(`r-${index}`, multipart));
    await vi.waitFor(() => expect(harness.handleRequest).toHaveBeenCalledTimes(12));
    harness.openGate();
    const all = await statuses(pending);
    expect(all.filter(status => status === 200)).toHaveLength(12);
    expect(all.filter(status => status === 429)).toHaveLength(4);
  });

  it('releases what a request held however it ends', async () => {
    const harness = setup({ maxTokens: 40_000 });
    const held = (harness.handler as unknown as { _inFlightEstimates: Map<string, bigint> })._inFlightEstimates;
    harness.respondWith(async request => {
      if (request.requestId.startsWith('throws')) throw new Error('upstream gone');
      return answer(request.requestId, request.requestId.startsWith('fails') ? 500 : 200, { prompt_tokens: 10, completion_tokens: 10 });
    });
    // A provider error and an upstream error are not billed, and what they held is free again:
    // the same pair fits a second time, and the request refused beside them held nothing.
    for (const round of [1, 2]) {
      harness.closeGate();
      const pending = ['throws', 'fails', 'over'].map(id => harness.send(`${id}-${round}`));
      await vi.waitFor(() => expect(harness.handleRequest).toHaveBeenCalledTimes(2 * round));
      expect((await pending[2]).statusCode).toBe(429);
      harness.openGate();
      expect(await statuses(pending)).toEqual([429, 500, 500]);
      expect(held.size).toBe(0);
    }
    expect(harness.spm.recordSpend.mock.calls.every(([, amount]: [string, bigint]) => amount === 0n)).toBe(true);
    // A served answer's hold gives way to its recorded spend.
    harness.closeGate();
    const served = harness.send('served');
    await vi.waitFor(() => expect(held.get('session-1')).toBeGreaterThan(0n));
    harness.openGate();
    expect((await served).statusCode).toBe(200);
    expect(held.size).toBe(0);
  });

  it('serves one request at a time as before, each paid before the next', async () => {
    const harness = setup({ maxTokens: 40_000 });
    harness.openGate();
    for (const id of ['one', 'two', 'three']) {
      expect((await harness.send(id)).statusCode).toBe(200);
      harness.sign();
    }
    expect(harness.handleRequest).toHaveBeenCalledTimes(3);
  });

  it('still admits a single request whose estimate is above the reserve when nothing else is in flight', async () => {
    const harness = setup({ maxTokens: 200_000 });
    harness.openGate();
    expect((await harness.send('large')).statusCode).toBe(200);
  });
});

describe('a paid request the buyer cancels during the admission waits', () => {
  it('gets no answer and closes no channel when cancelled while the reserve ceiling is read from the chain', async () => {
    // A channel whose spend and signed amount have reached its reserve: the seller reads the ceiling
    // from the chain, and without a top-up it answers an exhausted 402 and closes the channel.
    let finishRefresh!: (ceiling: bigint) => void;
    const refreshReserveMaxFromChain = vi.fn(() => new Promise<bigint>(resolve => { finishRefresh = resolve; }));
    const spm = makeSpmMock({
      getReserveMax: () => 1_000_000n,
      getCumulativeSpend: () => 1_000_000n,
      getAcceptedCumulative: () => 1_000_000n,
      refreshReserveMaxFromChain,
    });
    const provider = makeProvider(10, 10, { name: 'openai', services: ['test-model'] });
    const handleRequest = vi.fn(provider.handleRequest);
    provider.handleRequest = handleRequest;
    const handler = makeSellerRequestHandler({ providers: [provider], sellerPaymentManager: spm, sessionTracker: null, channelsClient: {} as any, announcer: null, emit: () => false });
    const frames: Uint8Array[] = [];
    const conn = sellerConnection(frames);
    const { mux } = handler.handleConnection(conn as any, 'b'.repeat(40), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any);
    const handled = mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
      requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'test-model', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })),
    }) });
    await vi.waitFor(() => expect(refreshReserveMaxFromChain).toHaveBeenCalled());
    await mux.handleFrame({ type: MessageType.HttpRequestCancel, messageId: 2, payload: encodeHttpResponseChunk({ requestId: 'r', data: new Uint8Array(0), done: false }) });
    finishRefresh(1_000_000n);
    await handled;
    expect(spm.settleSession).not.toHaveBeenCalled();
    expect(responseFor(frames, 'r')).toBeUndefined();
    expect(handleRequest).not.toHaveBeenCalled();
  });
});
