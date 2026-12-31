import { describe, expect, it, vi } from 'vitest';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { decodeHttpResponse, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler, assertSameNameUpstreamsAgree, sameNameCapabilitiesKey } from '../src/seller-request-handler.js';
import { ModelHealthChecker } from '../src/health/model-health-checker.js';
import { describeUpstreamError } from '../src/health/self-health-error.js';
import { MessageType } from '../src/types/protocol.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import { RATE_LIMIT_HANDLED_BY_BUYER, RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST, RATE_LIMIT_HANDLED_BY_HEADER, RATE_LIMIT_RETRIES_SKIPPED_HEADER } from '../src/types/http.js';
import { VerificationMux } from '../src/verification/index.js';

function makeProvider(name: string, statusCode: number): Provider {
  return {
    name,
    services: ['test-model'],
    pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    maxConcurrency: 1,
    handleRequest: vi.fn(async (req) => ({
      requestId: req.requestId,
      statusCode,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify(statusCode >= 400 ? { error: { message: 'upstream overloaded' } } : { ok: true })),
    })),
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

async function serve(providers: Provider[], emit: (event: string, ...args: unknown[]) => boolean = () => false, headers: Record<string, string> = {}) {
  return (await serveWithFrames(providers, emit, headers)).response;
}

/** Serves one request and also returns everything sent to the buyer, decoded as text. */
async function serveWithFrames(providers: Provider[], emit: (event: string, ...args: unknown[]) => boolean = () => false, headers: Record<string, string> = {}) {
  const handler = new SellerRequestHandler({
    identity: identityFromPrivateKeyHex('11'.repeat(32)),
    providers,
    sellerPaymentManager: null,
    sessionTracker: null,
    channelsClient: null,
    announcer: null,
    emit,
  });
  const conn = { send: vi.fn(), hasRemoteCapability: vi.fn(() => false) };
  const { mux } = handler.handleConnection(conn as any, '22'.repeat(20), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any, new VerificationMux(conn as any));
  await mux.handleFrame({
    type: MessageType.HttpRequest,
    messageId: 1,
    payload: encodeHttpRequest({
      requestId: 'req-1', method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', ...headers },
      body: new TextEncoder().encode(JSON.stringify({ model: 'test-model' })),
    }),
  });
  const messages = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message);
  const sentText = messages.map((message) => new TextDecoder().decode(message.payload)).join('\n');
  const frame = messages.find((message) => message.type === MessageType.HttpResponse)!;
  return { response: decodeHttpResponse(frame.payload), sentText };
}

describe('seller self health error', () => {
  const failing = { status: 'failing' as const, reason: 'timeout' as const, consecutiveFailures: 3, failingSince: 1_700_000_000_000 };

  const first = { index: 0, finish_reason: 'stop' };
  const error = { error: { message: 'private upstream error' } };
  it.each([
    ['json', 'json', error, true],
    ['typed JSON error', 'json', { type: 'error', error: {} }, true],
    ['later JSON error', 'json', { choices: [first, { index: 1, error: { code: 10042 } }] }, true],
    ['empty choice error', 'stream', { choices: [first, { index: 1, error: {} }] }, true],
    ['later stream error', 'stream', { choices: [first, { index: 1, finish_reason: 'error' }] }, true],
    ['clean choices', 'stream', { choices: [first, { index: 1, finish_reason: 'length' }] }, false],
    ['stream', 'stream', error, true],
    ['finish reason', 'stream', { choices: [{ finish_reason: 'error' }] }, true],
    ['flat error', 'stream', { code: 'busy', message: 'unavailable' }, true],
    ['clean stream', 'stream', { choices: [first] }, false],
  ] as const)('only a successful live chat overrides a failing probe (%s)', async (_name, mode, payload, failed) => {
    const provider = makeProvider('p', 200);
    const body = JSON.stringify(payload);
    if (mode === 'json') {
      provider.handleRequest = async ({ requestId }) => ({
        requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(body),
      });
    } else {
      provider.handleRequestStream = async ({ requestId }, callbacks) => {
        const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) };
        callbacks.onResponseStart(start);
        await callbacks.onResponseChunk({ requestId, data: new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: '), done: false });
        await callbacks.onResponseChunk({ requestId, data: new TextEncoder().encode(body + '\n\n'), done: true });
        return start;
      };
    }
    const events: string[] = [];
    provider.handleHealthProbe = async ({ requestId }) => {
      await serve([provider], (event, payload) => {
        if (event === 'provider:response') {
          const { provider, statusCode, body, billable, service } = payload as {
            provider: Provider; statusCode: number; body: string; billable: boolean; service: string;
          };
          checker.reportUpstreamResponse(provider, statusCode, body, billable, service);
        }
        if (event === 'provider:failure') {
          const { provider, service, billable } = payload as { provider: Provider; service: string; billable: boolean };
          checker.reportUpstreamFailure(provider, service, billable);
        }
        events.push(event);
        return true;
      });
      return { requestId, statusCode: 503, headers: {}, body: new Uint8Array(0) };
    };
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    await checker.runSweep();
    expect(events.filter(event => event === 'provider:failure' || event === 'provider:response'))
      .toEqual([failed ? 'provider:failure' : 'provider:response']);
    expect(checker.getSnapshot()[0]).toMatchObject(failed
      ? { status: 'failing', consecutiveFailures: 1 }
      : { status: 'healthy', consecutiveFailures: 0 });
  });

  it('explains an upstream failure of a model its own health check marks failing', async () => {
    const provider = makeProvider('p', 502);
    provider.serviceHealth = { 'test-model': failing };
    const events: Array<[string, unknown]> = [];
    const response = await serve([provider], (event, payload) => { events.push([event, payload]); return true; });
    expect(response.statusCode).toBe(503);
    const error = JSON.parse(new TextDecoder().decode(response.body)).error;
    expect(error).toMatchObject({ code: 'seller_self_health_failing', service: 'test-model', service_health: failing, upstream_status: 502 });
    expect(error.message).not.toContain('upstream overloaded');
    // The health checker still sees the upstream's own body.
    expect(events.find(([event]) => event === 'provider:response')?.[1]).toMatchObject({ service: 'test-model', statusCode: 502, body: expect.stringContaining('upstream overloaded') });
  });

  it.each([
    ['as a 429', false, { message: 'slow down' }, { statusCode: 429, skipped: '1', retryAfter: '30' }],
    ['as the self health error that hides it', true, { message: 'slow down' }, { statusCode: 503, skipped: '1', retryAfter: '30' }],
    ['but not of an account out of credit', true, { code: 'insufficient_quota', message: 'You exceeded your current quota' }, { statusCode: 503, skipped: undefined, retryAfter: undefined }],
  ])('tells the buyer that the provider left the retries of an upstream 429 to it, %s', async (_name, unhealthy, error, expected) => {
    const provider: Provider = {
      ...makeProvider('p', 429),
      handleRequest: vi.fn(async (req) => ({
        requestId: req.requestId, statusCode: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '30', [RATE_LIMIT_RETRIES_SKIPPED_HEADER]: '1' },
        body: new TextEncoder().encode(JSON.stringify({ error })),
      })),
      ...(unhealthy ? { serviceHealth: { 'test-model': failing } } : {}),
    };
    const { statusCode, headers } = await serve([provider]);
    expect({ statusCode, skipped: headers[RATE_LIMIT_RETRIES_SKIPPED_HEADER], retryAfter: headers['retry-after'] }).toEqual(expected);
  });

  it.each([
    ['only for a buyer that handles a 429 itself', { 'X-Antseed-Rate-Limit-Handled-By': RATE_LIMIT_HANDLED_BY_BUYER }, [RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST]],
    ['and not for one that does not', {}, []],
  ])('tells the provider that it may leave the retries of an upstream 429 out, %s', async (_name, headers, expected) => {
    const provider = makeProvider('p', 200);
    await serve([provider], undefined, headers);
    const seen = vi.mocked(provider.handleRequest).mock.calls[0]![0].headers;
    expect(Object.entries(seen).filter(([name]) => name.toLowerCase() === RATE_LIMIT_HANDLED_BY_HEADER).map(([, value]) => value)).toEqual(expected);
  });

  it('passes upstream errors through unchanged while the model is healthy', async () => {
    const response = await serve([makeProvider('p', 502)]);
    expect(JSON.parse(new TextDecoder().decode(response.body))).toEqual({ error: { message: 'upstream overloaded' } });
  });

  it('answers an upstream out of credit as unavailable, never with the upstream account error', async () => {
    for (const [statusCode, message] of [
      [402, 'Insufficient USD or Diem balance'],
      [429, 'You exceeded your current quota: insufficient_quota'],
      [400, 'Your credit balance is too low to access the Anthropic API.'],
      [400, 'Third-party apps now draw from your extra usage, not your plan limits. Add more at the usage settings page.'],
      [401, 'Incorrect API key provided: sk-abc'],
      [403, 'This key is not allowed to use this model'],
    ] as const) {
      const provider = makeProvider('p', statusCode);
      provider.handleRequest = vi.fn(async (req) => ({
        requestId: req.requestId, statusCode, headers: { 'content-type': 'application/json', 'x-upstream-account': 'acct-1' },
        body: new TextEncoder().encode(JSON.stringify({ error: { message } })),
      }));
      const events: Array<[string, unknown]> = [];
      const response = await serve([provider], (event, payload) => { events.push([event, payload]); return true; });
      expect(response.statusCode).toBe(503);
      expect(response.headers['x-upstream-account']).toBeUndefined();
      const body = new TextDecoder().decode(response.body);
      expect(JSON.parse(body).error).toMatchObject({ code: 'upstream_unavailable', service: 'test-model' });
      expect(body).not.toContain(message);
      expect(events.find(([event]) => event === 'provider:response')?.[1]).toMatchObject({ statusCode, body: expect.stringContaining(message) });
    }
  });

  it('keeps the upstream account out of the self health error too', async () => {
    const provider = makeProvider('p', 401);
    provider.serviceHealth = { 'test-model': failing };
    const response = await serve([provider]);
    const error = JSON.parse(new TextDecoder().decode(response.body)).error;
    expect(error).toMatchObject({ code: 'seller_self_health_failing', upstream_status: 503 });
    expect(error.upstream_type).toBe('upstream_unavailable');
  });

  it('reports the upstream error behind an unavailable answer to the seller, with tokens redacted', async () => {
    const provider = makeProvider('p', 401);
    provider.handleRequest = vi.fn(async (req) => ({
      requestId: req.requestId, statusCode: 401, headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ error: { code: 'token_expired', message: 'Token sk-abcdefghijklmnopqrstuvwxyz0123 has expired' } })),
    }));
    const events: Array<[string, unknown]> = [];
    await serve([provider], (event, payload) => { events.push([event, payload]); return true; });
    const masked = events.find(([event]) => event === 'provider:error-masked')?.[1] as { detail: string };
    expect(masked).toMatchObject({ provider: 'p', service: 'test-model', reason: 'account', statusCode: 503, upstreamStatusCode: 401 });
    expect(masked.detail).toBe('HTTP 401 token_expired: Token [redacted] has expired');
  });

  it("reports a Cloudflare block as Cloudflare's refusal, not the seller's account, and still answers unavailable", async () => {
    const title = '<!DOCTYPE html><html lang="en-US"><head><title>Access denied | api.example.com used Cloudflare to restrict access</title>';
    // The seller reads the first 2,000 bytes; on a real page the code comes after a long head.
    const cutPage = `${title}<style>${'x'.repeat(2_500)}</style></head><body><span class="cf-error-code">1010</span></body></html>`.slice(0, 2_000);
    const shortPage = `${title}</head><body><h1>Error <span class="cf-error-code">1010</span></h1></body></html>`;
    // The firewall's older block page has its own title.
    const firewallPage = '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body><span class="cf-error-code">1020</span></body></html>';
    const challengePage = '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body></body></html>';
    // What Cloudflare sends a client that accepts JSON (RFC 9457 problem details).
    const problemJson = JSON.stringify({
      type: 'https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1010/',
      title: 'Error 1010: Access denied', status: 403, error_code: 1010, cloudflare_error: true, retryable: false,
    });
    for (const [headers, body, block] of [
      [{ 'content-type': 'text/plain' }, 'error code: 1010', 'Cloudflare error 1010'],
      [{ 'content-type': 'text/html' }, shortPage, 'Cloudflare error 1010'],
      [{ 'content-type': 'text/html' }, cutPage, 'Cloudflare error page'],
      [{ 'content-type': 'text/html' }, firewallPage, 'Cloudflare error 1020'],
      [{ 'content-type': 'text/html' }, challengePage, 'Cloudflare challenge page'],
      [{ 'content-type': 'application/problem+json' }, problemJson, 'Cloudflare error 1010'],
    ] as const) {
      const provider = makeProvider('p', 403);
      provider.handleRequest = vi.fn(async (req) => ({
        requestId: req.requestId, statusCode: 403, headers: { ...headers }, body: new TextEncoder().encode(body),
      }));
      const events: Array<[string, unknown]> = [];
      const response = await serve([provider], (event, payload) => { events.push([event, payload]); return true; });
      // The buyer gets what it gets for any upstream refusal: the page names the seller's upstream.
      expect(response.statusCode).toBe(503);
      const sent = new TextDecoder().decode(response.body);
      expect(JSON.parse(sent).error).toMatchObject({ code: 'upstream_unavailable', service: 'test-model' });
      expect(sent).not.toContain('api.example.com');
      expect(events.find(([event]) => event === 'provider:error-masked')?.[1]).toMatchObject({
        reason: 'blocked', statusCode: 503, upstreamStatusCode: 403,
        detail: `HTTP 403 ${block}: Cloudflare in front of the upstream refused the request before it reached the upstream; not an account problem`,
      });
    }
  });

  it('still reads a JSON 403 from an upstream behind Cloudflare as an account error', async () => {
    const provider = makeProvider('p', 403);
    provider.handleRequest = vi.fn(async (req) => ({
      requestId: req.requestId, statusCode: 403, headers: { 'content-type': 'application/json', server: 'cloudflare', 'cf-ray': 'abc-AMS' },
      body: new TextEncoder().encode(JSON.stringify({ error: { code: 'unsupported_country_region_territory', message: 'Country not supported' } })),
    }));
    const events: Array<[string, unknown]> = [];
    await serve([provider], (event, payload) => { events.push([event, payload]); return true; });
    expect(events.find(([event]) => event === 'provider:error-masked')?.[1]).toMatchObject({ reason: 'account', upstreamStatusCode: 403 });
  });

  it('names the Cloudflare block in content-free mode without the page', async () => {
    vi.stubEnv('ANTSEED_CONTENT_FREE_LOGS', '1');
    try {
      expect(describeUpstreamError(403, 'error code: 1020')).toBe(
        'HTTP 403 Cloudflare error 1020: Cloudflare in front of the upstream refused the request before it reached the upstream; not an account problem',
      );
      expect(describeUpstreamError(403, 'error code: 9999')).toBe('HTTP 403');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports the upstream error behind a self health error to the seller', async () => {
    const provider = makeProvider('p', 502);
    provider.serviceHealth = { 'test-model': failing };
    const events: Array<[string, unknown]> = [];
    await serve([provider], (event, payload) => { events.push([event, payload]); return true; });
    expect(events.find(([event]) => event === 'provider:error-masked')?.[1]).toMatchObject({
      reason: 'self-health', statusCode: 503, upstreamStatusCode: 502, detail: 'HTTP 502: upstream overloaded',
    });
  });

  it('reports nothing when the upstream error reaches the buyer as it is', async () => {
    const events: Array<[string, unknown]> = [];
    await serve([makeProvider('p', 502)], (event, payload) => { events.push([event, payload]); return true; });
    expect(events.some(([event]) => event === 'provider:error-masked')).toBe(false);
  });

  it('keeps the upstream message out of the report in content-free mode', async () => {
    vi.stubEnv('ANTSEED_CONTENT_FREE_LOGS', '1');
    try {
      expect(describeUpstreamError(403, JSON.stringify({ error: { type: 'permission_error', message: 'secret detail' } }))).toBe('HTTP 403 permission_error');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('passes a buyer validation error through', async () => {
    const response = await serve([makeProvider('p', 400)]);
    expect(response.statusCode).toBe(400);
  });

  it('prefers a provider whose health check is not failing the model', async () => {
    const down = makeProvider('down', 502);
    down.serviceHealth = { 'test-model': failing };
    const up = makeProvider('up', 200);
    const response = await serve([down, up]);
    expect(response.statusCode).toBe(200);
    expect(down.handleRequest).not.toHaveBeenCalled();
  });

  it('prefers a healthy upstream among those sharing the requested provider name', async () => {
    const down = makeProvider('openai', 502);
    down.serviceHealth = { 'test-model': failing };
    const up = makeProvider('openai', 200);
    const response = await serve([down, up], undefined, { 'x-antseed-provider': 'openai' });
    expect(response.statusCode).toBe(200);
    expect(down.handleRequest).not.toHaveBeenCalled();
  });
});

describe('upstreams sharing a provider name', () => {
  it('keeps video requests on the first matching upstream, where a job lives', () => {
    const first = makeProvider('venice', 200);
    first.services = ['video-model'];
    first.serviceApiProtocols = { 'video-model': ['venice-video'] };
    first.serviceHealth = { 'video-model': { status: 'failing', reason: 'out_of_credit' } };
    const second = { ...makeProvider('venice', 200), services: ['video-model'], serviceApiProtocols: first.serviceApiProtocols };
    const handler = new SellerRequestHandler({
      identity: identityFromPrivateKeyHex('11'.repeat(32)),
      providers: [first, second],
      sellerPaymentManager: null, sessionTracker: null, channelsClient: null, announcer: null, emit: () => false,
    });
    const retrieve = {
      requestId: 'r', method: 'POST', path: '/api/v1/video/retrieve', headers: { 'content-type': 'application/json', 'x-antseed-provider': 'venice', 'x-antseed-service': 'video-model' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'video-model', queue_id: 'job' })),
    };
    expect(handler.matchProvider(retrieve)).toBe(first);
  });

  it('may share a name when they offer a service on the same terms', () => {
    expect(() => assertSameNameUpstreamsAgree([makeProvider('openai', 200), makeProvider('OpenAI', 200)])).not.toThrow();
  });

  it('refuses one name for a service offered on different terms', () => {
    const cheap = makeProvider('openai', 200);
    const pricey = makeProvider('openai', 200);
    pricey.pricing = { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 5 } };
    expect(() => assertSameNameUpstreamsAgree([cheap, pricey])).toThrow(/sharing the name "openai" offer "test-model"/);
    const images = makeProvider('openai', 200);
    images.serviceApiProtocols = { 'test-model': ['openai-images'] };
    expect(() => assertSameNameUpstreamsAgree([cheap, images])).toThrow(/from one of them only, or on the same terms/);
    expect(() => assertSameNameUpstreamsAgree([cheap, { ...images, name: 'fal-video' }])).not.toThrow();
  });

  it('compares reasoning efforts as a set, and every other list in order', () => {
    const withCaps = (capabilities: NonNullable<Provider['serviceCapabilities']>[string] | undefined) =>
      ({ ...makeProvider('openai', 200), ...(capabilities ? { serviceCapabilities: { 'test-model': capabilities } } : {}) });
    expect(() => assertSameNameUpstreamsAgree([
      withCaps({ reasoning: true, reasoningEfforts: ['low', 'high'] }),
      withCaps({ reasoning: true, reasoningEfforts: ['high', 'low'] }),
    ])).not.toThrow();
    expect(() => assertSameNameUpstreamsAgree([withCaps({ reasoningEfforts: ['low'] }), withCaps({ reasoningEfforts: ['low', 'high'] })])).toThrow();
    // Empty (takes none) and absent (unknown) stay different.
    expect(() => assertSameNameUpstreamsAgree([withCaps({ reasoningEfforts: [] }), withCaps({})])).toThrow();
    expect(() => assertSameNameUpstreamsAgree([withCaps({ reasoningEfforts: [] }), withCaps(undefined)])).toThrow();
    expect(() => assertSameNameUpstreamsAgree([withCaps({ inputs: ['text', 'image'] }), withCaps({ inputs: ['image', 'text'] })])).toThrow();
    expect(sameNameCapabilitiesKey({ reasoningEfforts: ['b', 'a'], inputs: ['text', 'image'] }))
      .toBe(sameNameCapabilitiesKey({ inputs: ['text', 'image'], reasoningEfforts: ['a', 'b'] }));
  });

  it('refuses two same-name upstreams for one video service, even on the same terms', () => {
    const video = () => ({ ...makeProvider('venice', 200), serviceApiProtocols: { 'test-model': ['venice-video' as const] } });
    expect(() => assertSameNameUpstreamsAgree([video(), video()])).toThrow(/video service "test-model"/);
    expect(() => assertSameNameUpstreamsAgree([video(), { ...video(), name: 'fal' }])).not.toThrow();
  });
});

describe('what a seller tells buyers about its upstream', () => {
  const upstreamHeaders = {
    'content-type': 'application/json',
    'retry-after': '30',
    'x-antseed-plugin-note': 'kept',
    'x-codex-plan-type': 'pro',
    'x-codex-credits-balance': '100',
    'x-codex-primary-used-percent': '3',
    'x-ratelimit-remaining-requests': '10',
    'anthropic-ratelimit-unified-status': 'allowed',
    'x-request-id': 'req_upstream',
    'set-cookie': '__cf_bm=abc; path=/',
  };
  const kept = { 'content-type': 'application/json', 'retry-after': '30', 'x-antseed-plugin-note': 'kept' };

  it('passes on only safe headers of an upstream answer', async () => {
    const provider = makeProvider('p', 200);
    provider.handleRequest = vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 200, headers: upstreamHeaders, body: new TextEncoder().encode('{}') }));
    const response = await serve([provider]);
    expect(response.headers).toEqual(kept);
  });

  it('passes on only safe headers when a streamed answer starts', async () => {
    const provider = makeProvider('p', 200);
    provider.handleRequestStream = vi.fn(async (req, callbacks) => {
      const start = { requestId: req.requestId, statusCode: 200, headers: { ...upstreamHeaders, 'content-type': 'text/event-stream' }, body: new Uint8Array(0) };
      callbacks.onResponseStart(start);
      await callbacks.onResponseChunk({ requestId: req.requestId, data: new TextEncoder().encode('data: {}\n\n'), done: true });
      return start;
    });
    const response = await serve([provider]);
    expect(response.headers).toEqual({ ...kept, 'content-type': 'text/event-stream' });
  });

  it('answers an upstream usage limit as rate limited, without the plan in its body', async () => {
    const provider = makeProvider('p', 429);
    provider.handleRequest = vi.fn(async (req) => ({
      requestId: req.requestId,
      statusCode: 429,
      headers: upstreamHeaders,
      body: new TextEncoder().encode(JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'pro', resets_at: 1900000000 } })),
    }));
    const response = await serve([provider]);
    expect(response.statusCode).toBe(429);
    const text = new TextDecoder().decode(response.body);
    expect(JSON.parse(text).error).toMatchObject({ code: 'upstream_rate_limited', service: 'test-model' });
    expect(text).not.toMatch(/plan_type|resets_at|usage limit/);
    expect(response.headers).toEqual({ 'content-type': 'application/json', 'retry-after': '30' });
  });

  it('keeps an upstream Retry-After in any letter case on a rate-limited answer', async () => {
    const provider = makeProvider('p', 429);
    provider.handleRequest = vi.fn(async (req) => ({
      requestId: req.requestId,
      statusCode: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '2' },
      body: new TextEncoder().encode('{}'),
    }));
    const response = await serve([provider]);
    expect(response.statusCode).toBe(429);
    expect(response.headers).toEqual({ 'content-type': 'application/json', 'retry-after': '2' });
  });

  it('passes on its own busy video download answer unchanged, not as an upstream rate limit', async () => {
    const busy = JSON.stringify({ error: { code: 'video_download_busy', message: 'Too many concurrent video downloads; retry shortly' } });
    const provider = makeProvider('p', 429);
    provider.handleRequest = vi.fn(async (req) => ({
      requestId: req.requestId,
      statusCode: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '5' },
      body: new TextEncoder().encode(busy),
    }));
    const response = await serve([provider]);
    expect(response.statusCode).toBe(429);
    expect(new TextDecoder().decode(response.body)).toBe(busy);
    expect(response.headers).toEqual({ 'content-type': 'application/json', 'retry-after': '5' });
  });

  it('answers a streamed upstream usage limit as rate limited, without the plan in any frame', async () => {
    const leak = 'data: {"type":"error","error":{"type":"usage_limit_reached","plan_type":"pro","resets_at":1900000000}}\n\n';
    const provider = makeProvider('p', 429);
    provider.handleRequestStream = vi.fn(async (req, callbacks) => {
      const start = { requestId: req.requestId, statusCode: 429, headers: { ...upstreamHeaders, 'content-type': 'text/event-stream' }, body: new Uint8Array(0) };
      callbacks.onResponseStart(start);
      await callbacks.onResponseChunk({ requestId: req.requestId, data: new TextEncoder().encode(leak), done: true });
      return { ...start, body: new TextEncoder().encode(leak) };
    });
    const { response, sentText } = await serveWithFrames([provider]);
    expect(response.statusCode).toBe(429);
    expect(JSON.parse(new TextDecoder().decode(response.body)).error).toMatchObject({ code: 'upstream_rate_limited' });
    expect(response.headers).toEqual({ 'content-type': 'application/json', 'retry-after': '30' });
    expect(sentText).not.toMatch(/plan_type|resets_at/);
  });

  it('does not tell buyers what a provider exception says', async () => {
    const provider = makeProvider('p', 200);
    provider.handleRequest = vi.fn(async () => { throw new Error('Upstream token refresh failed (401): {"error":"account user@example.com suspended"}'); });
    const response = await serve([provider]);
    expect(response.statusCode).toBe(500);
    expect(new TextDecoder().decode(response.body)).toBe('The seller could not complete the request upstream');
  });
});
