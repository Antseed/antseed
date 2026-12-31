import { describe, expect, it, vi } from 'vitest';
import {
  ModelHealthChecker,
  buildHealthProbeRequest,
  classifyProbeStatus,
  supportsHealthProbe,
  type ModelHealthEvent,
} from '../src/health/model-health-checker.js';
import { PROVIDER_BUSY_HEADER, type Provider, type ServiceHealthStatus, type UpstreamAccountStatus } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest, SerializedHttpResponse } from '../src/types/http.js';

type ProbeHandler = (req: SerializedHttpRequest) => Promise<SerializedHttpResponse>;

const statusOf = (provider: Provider, service: string) => provider.serviceHealth?.[service]?.status ?? 'unknown';
const failingServices = (provider: Provider) => provider.services.filter((service) => statusOf(provider, service) === 'failing');

function jsonResponse(requestId: string, statusCode: number, body: unknown = {}): SerializedHttpResponse {
  return {
    requestId,
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify(body)),
  };
}

function makeProvider(overrides: Partial<Provider> & { onRequest?: ProbeHandler } = {}): Provider {
  const { onRequest, ...rest } = overrides;
  return {
    name: 'test-provider',
    services: ['model-a', 'model-b'],
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
    maxConcurrency: 4,
    handleRequest: onRequest ?? (async (req) => jsonResponse(req.requestId, 200)),
    getCapacity: () => ({ current: 0, max: 4 }),
    ...rest,
  };
}

function statusSequence(statuses: Record<string, number[]>): ProbeHandler {
  return async (req) => {
    const body = JSON.parse(new TextDecoder().decode(req.body)) as { model: string };
    const queue = statuses[body.model];
    const status = queue && queue.length > 0 ? queue.shift()! : 200;
    return jsonResponse(req.requestId, status);
  };
}

describe('classifyProbeStatus', () => {
  it('maps status codes to outcomes', () => {
    expect(classifyProbeStatus(200)).toBe('healthy');
    expect(classifyProbeStatus(304)).toBe('healthy');
    expect(classifyProbeStatus(401)).toBe('unhealthy');
    expect(classifyProbeStatus(402)).toBe('unhealthy');
    expect(classifyProbeStatus(403)).toBe('unhealthy');
    expect(classifyProbeStatus(404)).toBe('unhealthy');
    expect(classifyProbeStatus(500)).toBe('unhealthy');
    expect(classifyProbeStatus(502)).toBe('unhealthy');
    expect(classifyProbeStatus(429)).toBe('unhealthy');
    // Endpoint alive but probe rejected — must never unadvertise over these.
    expect(classifyProbeStatus(400)).toBe('inconclusive');
    expect(classifyProbeStatus(422)).toBe('inconclusive');
  });
});

describe('buildHealthProbeRequest', () => {
  it('builds a 1-token anthropic-messages probe', () => {
    const req = buildHealthProbeRequest('claude-x', 'anthropic-messages');
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/v1/messages');
    const body = JSON.parse(new TextDecoder().decode(req.body));
    expect(body).toMatchObject({ model: 'claude-x', max_tokens: 1 });
  });

  it('builds an openai-chat-completions probe by default shape', () => {
    const req = buildHealthProbeRequest('gpt-x', 'openai-chat-completions');
    expect(req.path).toBe('/v1/chat/completions');
    const body = JSON.parse(new TextDecoder().decode(req.body));
    expect(body).toMatchObject({ model: 'gpt-x', max_tokens: 1 });
  });

  it('builds a canonical responses message-list probe', () => {
    const req = buildHealthProbeRequest('codex-x', 'openai-responses');
    expect(req.path).toBe('/v1/responses');
    const body = JSON.parse(new TextDecoder().decode(req.body));
    expect(body).toEqual({
      model: 'codex-x',
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'ping' }],
      }],
      max_output_tokens: 16,
    });
  });

  it('builds a single-question systemone probe', () => {
    expect(supportsHealthProbe('typesafe-systemone')).toBe(true);
    const req = buildHealthProbeRequest('jev-latest', 'typesafe-systemone');
    expect(req.path).toBe('/v1/systemone');
    const body = JSON.parse(new TextDecoder().decode(req.body));
    expect(body).toEqual({
      model: 'jev-latest',
      state: 'ping',
      questions: { ok: { type: 'noul', instructions: 'Is the state the word ping?' } },
    });
  });

  it('does not fall back to a chat probe for image services', () => {
    expect(supportsHealthProbe('openai-images')).toBe(false);
    expect(supportsHealthProbe('venice-video')).toBe(false);
    expect(() => buildHealthProbeRequest('gpt-image-1', 'openai-images')).toThrow(
      'Health probes are not supported for openai-images services',
    );
  });
});

describe('ModelHealthChecker', () => {
  it('does not probe routing services as inference models even without unit pricing', async () => {
    const onRequest = vi.fn(async request => jsonResponse(request.requestId, 200));
    const provider = makeProvider({
      services: ['alpha-route', 'model-a'], onRequest,
      serviceApiProtocols: { 'alpha-route': ['irp-suggest'] },
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }] });
    await checker.runSweep();
    expect(onRequest).toHaveBeenCalledOnce();
    expect(JSON.parse(new TextDecoder().decode(onRequest.mock.calls[0]![0].body)).model).toBe('model-a');
    expect(provider.services).toEqual(['alpha-route', 'model-a']);
  });
  it('announces initial auth failures as failing and recovers only models with successful probes', async () => {
    const provider = makeProvider({
      healthCheckAvailable: false,
      onRequest: statusSequence({ 'model-a': [200], 'model-b': [400, 200] }),
    });
    const onChange = vi.fn();
    const checker = new ModelHealthChecker({ targets: [{ provider }], onChange });
    expect(provider.services).toEqual(['model-a', 'model-b']);
    expect(provider.serviceHealth?.['model-a']).toMatchObject({ status: 'failing', reason: 'init_failed' });
    expect(checker.getSnapshot().every((s) => s.status === 'failing')).toBe(true);
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['model-b']);
    expect(provider.healthCheckAvailable).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('reports services failing at initialization once, when it starts', async () => {
    const provider = makeProvider({ healthCheckAvailable: false, onRequest: statusSequence({ 'model-a': [500], 'model-b': [500] }) });
    const events: ModelHealthEvent[] = [];
    const checker = new ModelHealthChecker({ targets: [{ provider }], onChange: (event) => { events.push(event); } });
    expect(events).toEqual([]);
    checker.start();
    checker.stop();
    checker.start();
    checker.stop();
    expect(events.map((event) => [event.service, event.status])).toEqual([['model-a', 'failing'], ['model-b', 'failing']]);
  });

  it('announces a service as failing after the failure threshold and emits an event', async () => {
    const provider = makeProvider({
      onRequest: statusSequence({ 'model-a': [500, 500, 500], 'model-b': [200, 200, 200] }),
    });
    const events: ModelHealthEvent[] = [];
    const checker = new ModelHealthChecker({
      targets: [{ provider }],
      failureThreshold: 3,
      onChange: (event) => { events.push(event); },
    });

    await checker.runSweep();
    await checker.runSweep();
    expect(statusOf(provider, 'model-a')).toBe('unknown');
    // Below the threshold nothing about the failures is announced.
    expect(provider.serviceHealth?.['model-a']).toBeUndefined();
    expect(checker.getSnapshot().find((entry) => entry.service === 'model-a')).toMatchObject({ consecutiveFailures: 2, reason: 'upstream_error' });

    await checker.runSweep();
    expect(provider.services).toEqual(['model-a', 'model-b']);
    expect(failingServices(provider)).toEqual(['model-a']);
    expect(provider.serviceHealth?.['model-a']).toMatchObject({ status: 'failing', consecutiveFailures: 3, reason: 'upstream_error', source: 'probe' });
    expect(provider.serviceHealth?.['model-a']?.failingSince).toEqual(expect.any(Number));
    expect(provider.serviceHealth?.['model-b']).toMatchObject({ status: 'healthy', source: 'probe' });
    expect(events).toEqual([
      expect.objectContaining({ provider: 'test-provider', service: 'model-a', status: 'failing', consecutiveFailures: 3, reason: 'upstream_error' }),
    ]);
  });

  it.each([
    { error: { message: 'model unavailable' } },
    { error: { code: 402 } },
    { error: { code: 10042 } },
    { type: 'error', error: {} },
    { choices: [{ error: {} }] },
    { choices: [{ error: { code: 429 } }] },
    { choices: [{ error: { message: 'generation failed' } }] },
    { choices: [{ finish_reason: 'error' }] },
  ])('does not recover a failing service on an HTTP 200 probe reporting %j', async (error) => {
    const replies = [
      jsonResponse('1', 503),
      jsonResponse('2', 200, error),
      jsonResponse('3', 200, { error: null, choices: [{ message: { content: null }, finish_reason: 'length' }] }),
    ];
    const provider = makeProvider({ services: ['model-a'], onRequest: async () => replies.shift()! });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1, intervalMs: 1 });

    await checker.runSweep();
    expect(statusOf(provider, 'model-a')).toBe('failing');
    await checker.runSweep();
    expect(checker.getSnapshot()[0]).toMatchObject({ status: 'failing', consecutiveFailures: 2, reason: 'upstream_error', lastStatusCode: 200 });
    await checker.runSweep();
    expect(statusOf(provider, 'model-a')).toBe('healthy');
  });

  it.each(['0', '1'])('keeps 200 probe errors out of health and account diagnostics with content-free logging %s', async (flag) => {
    vi.stubEnv('ANTSEED_CONTENT_FREE_LOGS', flag);
    try {
      const provider = makeProvider({
        services: ['model-a'],
        onRequest: async (req) => jsonResponse(req.requestId, 200, {
          error: { code: 'insufficient_quota', message: 'Invalid API key: sk-test-example' },
        }),
      });
      const onChange = vi.fn();
      const onUpstreamAccount = vi.fn();
      const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1, onChange, onUpstreamAccount });
      await checker.runSweep();

      const detail = 'HTTP 200: chat probe failed';
      expect(checker.getSnapshot()[0]).toMatchObject({ lastDetail: detail, reason: 'out_of_credit' });
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ status: 'failing', detail }));
      expect(onUpstreamAccount).toHaveBeenCalledWith(expect.objectContaining({ status: 'out_of_credit', detail }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { finish_reason: 'error' },
    { error: { message: 'generation failed' } },
  ])('ignores billing phrases in partial output on a 200 chat failure %j', async (failure) => {
    const provider = makeProvider({
      services: ['model-a'],
      onRequest: async (req) => jsonResponse(req.requestId, 200, {
        choices: [{ ...failure, message: { content: 'extra usage' } }],
      }),
    });
    const onUpstreamAccount = vi.fn();
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1, onUpstreamAccount });
    await checker.runSweep();
    expect(checker.getSnapshot()[0]).toMatchObject({ status: 'failing', reason: 'upstream_error' });
    expect(onUpstreamAccount).not.toHaveBeenCalled();
  });

  it.each([
    ['data: {"choices":[{"finish_reason":"error"}]}\n\ndata: {"error":{"code":"insufficient_quota"}}', 'out_of_credit', '\n\n'],
    ['data: {"choices":[{"finish_reason":"error"}]}\ndata: {"error":{"code":"insufficient_quota"}}', 'out_of_credit', '\n'],
    ['data: {"error":{"type":"insufficient_quota"}}', 'out_of_credit', '\n\n'],
    ['event: error\ndata: {}\nevent: done', 'upstream_error', '\n'],
    ['event: error\ndata: {"message":"insufficient_quota"}\nevent: done', 'out_of_credit', '\n'],
    ['data: {"code":"busy","message":"unavailable"}', 'upstream_error', '\n'],
    ['data: {"error":{"type":"insufficient_quota"}}', 'out_of_credit', '\r\r'],
    ['data: {"error":{"message":"unavailable"}}', 'upstream_error', '\r\n\r\n'],
    ['event: error\ndata: {"message":"insufficient_quota"}', 'out_of_credit', '\n\n'],
    ['event: error\ndata: {"message":"unavailable"}', 'upstream_error', '\n\n'],
    ['data: {"choices":[{"finish_reason":"error"}]}', 'upstream_error', '\n\n'],
  ])('counts a streamed probe failure and recovers on a clean stream: %s', async (frame, reason, separator) => {
    let attempt = 0;
    const provider = makeProvider({
      services: ['model-a'],
      onRequest: async ({ requestId }) => {
        if (++attempt === 1) return jsonResponse(requestId, 503);
        const end = attempt === 2 ? frame : 'data: {"choices":[{"finish_reason":"length"}]}';
        return {
          requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' },
          body: new TextEncoder().encode(['data: {"choices":[{"delta":{"content":"extra usage"}}]}', end, 'data: [DONE]', ''].join(separator)),
        };
      },
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2 });
    await checker.runSweep();
    await checker.runSweep();
    expect(checker.getSnapshot()[0]).toMatchObject({ status: 'failing', consecutiveFailures: 2, reason, lastDetail: 'HTTP 200: chat probe failed' });
    await checker.runSweep();
    expect(checker.getSnapshot()[0]).toMatchObject({ status: 'healthy', consecutiveFailures: 0 });
  });

  it('recognizes a 200 chat quota error identified only by type', async () => {
    const provider = makeProvider({
      services: ['model-a'],
      onRequest: async (req) => jsonResponse(req.requestId, 200, { error: { type: 'insufficient_quota' } }),
    });
    const onUpstreamAccount = vi.fn();
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1, onUpstreamAccount });
    await checker.runSweep();
    expect(onUpstreamAccount).toHaveBeenCalledWith(expect.objectContaining({ status: 'out_of_credit' }));
  });

  it('recognizes a credit error in the first choice of a 200 chat probe', async () => {
    const provider = makeProvider({
      services: ['model-a'],
      onRequest: async (req) => jsonResponse(req.requestId, 200, {
        choices: [{ error: { message: 'Insufficient credits' }, finish_reason: 'error' }],
      }),
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    await checker.runSweep();
    expect(checker.getSnapshot()[0]).toMatchObject({ status: 'failing', reason: 'out_of_credit' });
  });

  it('keeps probing a failing service and recovers it', async () => {
    const provider = makeProvider({
      onRequest: statusSequence({ 'model-a': [502, 502, 200] }),
    });
    const events: ModelHealthEvent[] = [];
    const checker = new ModelHealthChecker({
      targets: [{ provider }],
      failureThreshold: 2,
      onChange: (event) => { events.push(event); },
    });

    await checker.runSweep();
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['model-a']);

    await checker.runSweep();
    expect(statusOf(provider, 'model-a')).toBe('healthy');
    expect(provider.serviceHealth?.['model-a']).toEqual({ status: 'healthy', checkedAt: expect.any(Number), source: 'probe' });
    expect(events.map((e) => e.status)).toEqual(['failing', 'recovered']);
  });

  it('resets the failure streak on a healthy probe', async () => {
    const provider = makeProvider({
      onRequest: statusSequence({ 'model-a': [500, 500, 200, 500, 500] }),
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 3 });

    for (let i = 0; i < 5; i += 1) {
      await checker.runSweep();
    }
    expect(statusOf(provider, 'model-a')).toBe('healthy');
    // A healthy service keeps the evidence of its last success.
    expect(provider.serviceHealth?.['model-a']).toEqual({ status: 'healthy', checkedAt: expect.any(Number), source: 'probe' });
    expect(checker.getSnapshot().find((entry) => entry.service === 'model-a')?.consecutiveFailures).toBe(2);
  });

  it('does not count inconclusive probes (400, 422) as failures', async () => {
    const provider = makeProvider({
      onRequest: statusSequence({ 'model-a': [400, 422, 400, 422, 400] }),
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2 });

    for (let i = 0; i < 5; i += 1) {
      await checker.runSweep();
    }
    expect(failingServices(provider)).toEqual([]);
    expect(provider.serviceHealth?.['model-a']).toBeUndefined();
  });

  it('does not count a probe the provider was too busy to run, whatever its status', async () => {
    const provider = makeProvider({
      onRequest: async (req) => ({ ...jsonResponse(req.requestId, 503, { error: { message: 'Every worker for model-a is busy' } }), headers: { 'content-type': 'application/json', [PROVIDER_BUSY_HEADER]: '1' } }),
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2 });

    for (let i = 0; i < 4; i += 1) {
      await checker.runSweep();
    }
    expect(failingServices(provider)).toEqual([]);
    expect(checker.getSnapshot().find((entry) => entry.service === 'model-a')?.consecutiveFailures).toBe(0);
    // The same 503 without the marker is a failure.
    const broken = makeProvider({ onRequest: async (req) => jsonResponse(req.requestId, 503) });
    const brokenChecker = new ModelHealthChecker({ targets: [{ provider: broken }], failureThreshold: 2 });
    await brokenChecker.runSweep();
    await brokenChecker.runSweep();
    expect(failingServices(broken)).toEqual(['model-a', 'model-b']);
  });

  it('marks a service failing after three 429 responses and recovers after a 200', async () => {
    const provider = makeProvider({
      onRequest: statusSequence({
        'model-a': [429, 429, 429, 200],
        'model-b': [200, 200, 200, 200],
      }),
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 3 });

    await checker.runSweep();
    await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);

    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['model-a']);
    expect(provider.serviceHealth?.['model-a']).toMatchObject({ reason: 'rate_limited', httpStatus: 429 });

    await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);
  });

  it('keeps the final service announced while it fails, and recovers it', async () => {
    const provider = makeProvider({
      services: ['only-model'],
      onRequest: statusSequence({ 'only-model': [402, 200] }),
    });
    const events: ModelHealthEvent[] = [];
    const checker = new ModelHealthChecker({
      targets: [{ provider }],
      failureThreshold: 1,
      onChange: (event) => { events.push(event); },
    });

    await checker.runSweep();
    expect(provider.services).toEqual(['only-model']);
    // Buyers are told the upstream is unavailable; the seller's own snapshot keeps the real reason.
    expect(provider.serviceHealth?.['only-model']).toMatchObject({ status: 'failing', reason: 'upstream_error' });
    expect(provider.serviceHealth?.['only-model']?.httpStatus).toBeUndefined();
    expect(checker.getSnapshot()[0]).toMatchObject({ reason: 'out_of_credit', lastStatusCode: 402 });
    expect(provider.healthCheckAvailable).toBeUndefined();

    await checker.runSweep();
    expect(statusOf(provider, 'only-model')).toBe('healthy');
    expect(events.map((event) => event.status)).toEqual(['failing', 'recovered']);
  });

  it('marks every service failing when the whole upstream is unavailable', async () => {
    const provider = makeProvider({
      onRequest: async (req) => jsonResponse(req.requestId, 402),
    });
    const checker = new ModelHealthChecker({
      targets: [{ provider }],
      failureThreshold: 1,
    });

    await checker.runSweep();
    expect(provider.services).toEqual(['model-a', 'model-b']);
    expect(failingServices(provider)).toEqual(['model-a', 'model-b']);
    expect(checker.getSnapshot()).toEqual([
      expect.objectContaining({ service: 'model-a', status: 'failing', reason: 'out_of_credit', lastStatusCode: 402 }),
      expect.objectContaining({ service: 'model-b', status: 'failing', reason: 'out_of_credit', lastStatusCode: 402 }),
    ]);
  });

  it('treats a thrown probe as unhealthy', async () => {
    const provider = makeProvider({
      onRequest: async (req) => {
        const body = JSON.parse(new TextDecoder().decode(req.body)) as { model: string };
        if (body.model === 'model-a') throw new Error('socket hang up');
        return jsonResponse(req.requestId, 200);
      },
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2 });

    await checker.runSweep();
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['model-a']);
    expect(provider.serviceHealth?.['model-a']?.reason).toBe('unreachable');
  });

  it('treats a hanging probe as unhealthy via the probe timeout', async () => {
    const provider = makeProvider({
      onRequest: (req) => {
        const body = JSON.parse(new TextDecoder().decode(req.body)) as { model: string };
        if (body.model === 'model-a') return new Promise<never>(() => {});
        return Promise.resolve(jsonResponse(req.requestId, 200));
      },
    });
    const checker = new ModelHealthChecker({
      targets: [{ provider }],
      failureThreshold: 1,
      probeTimeoutMs: 20,
    });

    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['model-a']);
    expect(provider.serviceHealth?.['model-a']?.reason).toBe('timeout');
  });

  it('skips providers that are at capacity without counting failures', async () => {
    const handleRequest = vi.fn(async (req: SerializedHttpRequest) => jsonResponse(req.requestId, 500));
    const provider = makeProvider({
      onRequest: handleRequest,
      getCapacity: () => ({ current: 4, max: 4 }),
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });

    await checker.runSweep();
    expect(handleRequest).not.toHaveBeenCalled();
    expect(provider.serviceHealth).toBeUndefined();
  });

  it('probes through the probeProvider when supplied, but publishes health on the advertised provider', async () => {
    const services = ['model-a', 'model-b'];
    const advertised = makeProvider({
      services,
      onRequest: async () => { throw new Error('advertised provider must not be probed'); },
    });
    const probeProvider = makeProvider({
      services,
      onRequest: statusSequence({ 'model-a': [500], 'model-b': [200] }),
    });
    const checker = new ModelHealthChecker({
      targets: [{ provider: advertised, probeProvider }],
      failureThreshold: 1,
    });

    await checker.runSweep();
    expect(failingServices(advertised)).toEqual(['model-a']);
    expect(probeProvider.serviceHealth).toBeUndefined();
  });

  it('probes through the provider\'s own health-probe hook when it has one, never its buyer request path', async () => {
    const provider = makeProvider({
      services: ['model-a', 'model-b'],
      onRequest: async () => { throw new Error('the buyer request path must not be probed'); },
      handleHealthProbe: statusSequence({ 'model-a': [500], 'model-b': [200] }),
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });

    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['model-a']);
  });

  it('picks the probe shape from the service API protocol', async () => {
    const paths: string[] = [];
    const provider = makeProvider({
      services: ['claude-x', 'gpt-x'],
      serviceApiProtocols: {
        'claude-x': ['anthropic-messages'],
        'gpt-x': ['openai-chat-completions'],
      },
      onRequest: async (req) => {
        paths.push(req.path);
        return jsonResponse(req.requestId, 200);
      },
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }] });

    await checker.runSweep();
    expect(paths.sort()).toEqual(['/v1/chat/completions', '/v1/messages']);
  });

  it('skips image services without calling the provider or changing availability', async () => {
    const handleRequest = vi.fn(async (req: SerializedHttpRequest) => jsonResponse(req.requestId, 500));
    const provider = makeProvider({
      services: ['gpt-image-1'],
      serviceApiProtocols: { 'gpt-image-1': ['openai-images'] },
      onRequest: handleRequest,
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });

    await checker.runSweep();

    expect(handleRequest).not.toHaveBeenCalled();
    expect(provider.serviceHealth).toBeUndefined();
    expect(checker.getSnapshot()).toEqual([
      expect.objectContaining({
        service: 'gpt-image-1',
        status: 'unknown',
        consecutiveFailures: 0,
        lastStatusCode: null,
        lastDetail: 'Skipped health probe for unsupported protocol openai-images',
      }),
    ]);
  });

  it('reports state via getSnapshot', async () => {
    const provider = makeProvider({
      onRequest: statusSequence({ 'model-a': [500], 'model-b': [200] }),
    });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2 });

    await checker.runSweep();
    const snapshot = checker.getSnapshot();
    const a = snapshot.find((s) => s.service === 'model-a');
    const b = snapshot.find((s) => s.service === 'model-b');
    expect(a).toMatchObject({ status: 'unknown', consecutiveFailures: 1, reason: 'upstream_error', lastStatusCode: 500 });
    expect(b).toMatchObject({ status: 'healthy', consecutiveFailures: 0, source: 'probe', lastStatusCode: 200 });
  });
});

describe('ModelHealthChecker free media health checks', () => {
  type Results = Record<string, ServiceHealthStatus>;
  const next = <T>(answers: Array<T | Error>): T => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  function makeCheckedProvider(answers: Array<Results | Error>, accounts?: UpstreamAccountStatus[]) {
    const checkServiceHealth = vi.fn(async (_services: string[]): Promise<Results> => next(answers));
    const checkUpstreamAccount = accounts ? vi.fn(async (): Promise<UpstreamAccountStatus> => next(accounts)) : undefined;
    const handleRequest = vi.fn(async (req: SerializedHttpRequest) => jsonResponse(req.requestId, 200));
    const provider = makeProvider({
      name: 'venice-video',
      services: ['wan-2.5', 'kling-2'],
      serviceApiProtocols: { 'wan-2.5': ['venice-video'], 'kling-2': ['venice-video'] },
      checkServiceHealth,
      checkUpstreamAccount,
      handleRequest,
    });
    return { provider, checkServiceHealth, checkUpstreamAccount, handleRequest };
  }
  const both = (wan: ServiceHealthStatus, kling: ServiceHealthStatus = wan): Results => ({ 'wan-2.5': wan, 'kling-2': kling });
  const available = both({ status: 'available' });
  const funded = (balanceUsd?: number): UpstreamAccountStatus => ({ status: 'available', balanceUsd });
  const noCredits: UpstreamAccountStatus = { status: 'unavailable', reason: 'Venice balance $0.00 is at or below the $0 minimum' };
  const keyRejected: UpstreamAccountStatus = { status: 'unavailable', reason: 'The API key was rejected (HTTP 401)' };

  it('calls the free check once per sweep with every media service and never sends a paid probe', async () => {
    const { provider, checkServiceHealth, checkUpstreamAccount, handleRequest } = makeCheckedProvider([available], [funded(5)]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    await checker.runSweep();
    expect(checkUpstreamAccount).toHaveBeenCalledTimes(1);
    expect(checkServiceHealth).toHaveBeenCalledTimes(1);
    expect(checkServiceHealth).toHaveBeenCalledWith(['wan-2.5', 'kling-2']);
    expect(handleRequest).not.toHaveBeenCalled();
    expect(provider.services).toEqual(['wan-2.5', 'kling-2']);
  });

  it('marks every media model failing after repeated failed account checks and recovers once it passes', async () => {
    const { provider } = makeCheckedProvider([available], [noCredits, noCredits, noCredits, funded(20)]);
    const onChange = vi.fn();
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 3, onChange });
    await checker.runSweep();
    await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);
    expect(provider.serviceHealth?.['wan-2.5']?.reason).toBe('upstream_error');
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ service: 'wan-2.5', status: 'failing', detail: noCredits.reason }));

    await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ service: 'kling-2', status: 'recovered' }));
  });

  it('recovers a service the account failed once the account is funded, even when the model check can never confirm the model', async () => {
    // A private model missing from the provider's public list: the model check says unknown on every sweep.
    const unconfirmed = both({ status: 'unknown', reason: 'model not in the public list' });
    const { provider } = makeCheckedProvider([unconfirmed], [noCredits, noCredits, noCredits, funded(20)]);
    const onChange = vi.fn();
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 3, onChange });
    for (let i = 0; i < 3; i++) await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);

    await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);
    expect(statusOf(provider, 'wan-2.5')).toBe('healthy');
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ service: 'kling-2', status: 'recovered' }));
  });

  it('keeps a model failure the check confirmed when the account is funded and the model check turns unsure', async () => {
    const gone = both({ status: 'unavailable', reason: 'Venice no longer offers this model' });
    const unsure = both({ status: 'unknown', reason: 'Venice model list returned HTTP 500' });
    const { provider } = makeCheckedProvider([gone, unsure], [funded(20)]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);

    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);
  });

  it('does not take an account answer without a balance after "out of credit" as proof of credit', async () => {
    const unconfirmed = both({ status: 'unknown', reason: 'model not in the public list' });
    const { provider } = makeCheckedProvider([unconfirmed], [{ ...noCredits, outOfCredit: true }, { status: 'available' }]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);

    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);
  });

  it('keeps a confirmed model failure through an account outage once the account is funded again', async () => {
    const gone = both({ status: 'unavailable', reason: 'Venice no longer offers this model' });
    const unsure = both({ status: 'unknown', reason: 'Venice model list timed out' });
    const { provider } = makeCheckedProvider([gone, unsure], [funded(20), noCredits, funded(20)]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    await checker.runSweep();
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);

    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);
  });

  it('forgets a model failure a buyer success outweighed, so a later account outage still clears with the account', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const gone = both({ status: 'unavailable', reason: 'Venice no longer offers this model' });
    const unsure = both({ status: 'unknown', reason: 'Venice model list timed out' });
    const { provider, checkServiceHealth } = makeCheckedProvider([unsure], [funded(20), noCredits, funded(20)]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    checkServiceHealth.mockImplementationOnce(async () => {
      // Buyers are served while the first model check is on its way.
      for (const service of provider.services) checker.reportUpstreamResponse(provider, 200, '', true, service);
      return gone;
    });
    await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);

    // The next checks start after those buyer requests.
    clock.mockReturnValue(1_060_000);
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);

    await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);
    clock.mockRestore();
  });

  it('forgives a short account outage below the threshold once the account is funded, so outages do not add up', async () => {
    const unconfirmed = both({ status: 'unknown', reason: 'model not in the public list' });
    const { provider } = makeCheckedProvider([unconfirmed], [noCredits, noCredits, funded(20), noCredits]);
    const onChange = vi.fn();
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 3, onChange });
    for (let i = 0; i < 4; i++) await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps a service failing on live out-of-credit answers while the account reports the same positive balance', async () => {
    // The balance is above the minimum but does not cover the request, so the check passes before and after the 402s.
    const { provider } = makeCheckedProvider([available, both({ status: 'unknown', reason: 'model not in the public list' })], [funded(0.5)]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2 });
    await checker.runSweep();
    expect(statusOf(provider, 'wan-2.5')).toBe('healthy');

    for (let i = 0; i < 2; i++) checker.reportUpstreamResponse(provider, 402, '{"error":"Insufficient credits"}', true, 'wan-2.5');
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5']);

    checker.reportUpstreamResponse(provider, 200, '', true, 'wan-2.5');
    expect(failingServices(provider)).toEqual([]);
  });

  it('keeps live out-of-credit answers below the threshold counting while the account has a balance', async () => {
    const { provider } = makeCheckedProvider([available], [funded(0.5)]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2 });
    checker.reportUpstreamResponse(provider, 402, '{"error":"Insufficient credits"}', true, 'wan-2.5');
    await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);

    checker.reportUpstreamResponse(provider, 402, '{"error":"Insufficient credits"}', true, 'wan-2.5');
    expect(failingServices(provider)).toEqual(['wan-2.5']);
  });

  it('lets a model check that passed during an account outage retire an older model failure', async () => {
    const gone = both({ status: 'unavailable', reason: 'Venice no longer offers this model' });
    const unsure = both({ status: 'unknown', reason: 'Venice model list timed out' });
    const { provider } = makeCheckedProvider([gone, available, unsure], [funded(20), noCredits, funded(20)]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    await checker.runSweep();
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);

    await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);
  });

  it('does not recover services from a balance read before a buyer request found the account out of credit', async () => {
    const unsure = both({ status: 'unknown', reason: 'Venice model list timed out' });
    const { provider, checkServiceHealth } = makeCheckedProvider([unsure], [noCredits, funded(20)]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);

    checkServiceHealth.mockImplementationOnce(async () => {
      checker.reportUpstreamResponse(provider, 402, '{"error":"Insufficient credits"}', true, 'wan-2.5');
      return unsure;
    });
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);

    // The next sweep reads a balance nothing contradicts; the buyer's own failure still needs a success.
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5']);
  });

  it('counts an out-of-credit account check for every service when a buyer request confirms it meanwhile', async () => {
    const { provider, checkServiceHealth } = makeCheckedProvider([available], [noCredits]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    checkServiceHealth.mockImplementationOnce(async () => {
      checker.reportUpstreamResponse(provider, 402, '{"error":"Insufficient credits"}', true, 'wan-2.5');
      return available;
    });
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);
  });

  it('counts a balance below the minimum for the other services when a buyer request succeeds meanwhile', async () => {
    const belowMinimum: UpstreamAccountStatus = { status: 'unavailable', reason: 'Balance $0.50 is at or below $1', outOfCredit: true };
    const { provider, checkServiceHealth } = makeCheckedProvider([available], [belowMinimum]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2 });
    await checker.runSweep();
    checkServiceHealth.mockImplementationOnce(async () => {
      checker.reportUpstreamResponse(provider, 200, '', true, 'wan-2.5');
      return available;
    });
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['kling-2']);
  });

  it('drops only the account failures from a mixed streak once the account is funded', async () => {
    const gone = both({ status: 'unavailable', reason: 'Venice no longer offers this model' });
    const unsure = both({ status: 'unknown', reason: 'Venice model list timed out' });
    const { provider } = makeCheckedProvider([gone, unsure, unsure, gone], [funded(20), noCredits, funded(20)]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 3 });
    for (let i = 0; i < 4; i++) await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);

    // The third model failure.
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);
  });

  it('drops only the failed key check from a mixed streak once the key passes again without a balance', async () => {
    const { provider } = makeCheckedProvider([available], [keyRejected, funded()]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 3 });
    await checker.runSweep();
    checker.reportUpstreamResponse(provider, 500, '', true, 'wan-2.5');
    await checker.runSweep();

    // Two buyer failures are left, then three.
    checker.reportUpstreamResponse(provider, 500, '', true, 'wan-2.5');
    expect(failingServices(provider)).toEqual([]);
    checker.reportUpstreamResponse(provider, 500, '', true, 'wan-2.5');
    expect(failingServices(provider)).toEqual(['wan-2.5']);
  });

  it('recovers the services a rejected key failed once the key passes, except one a buyer got an out-of-credit answer from', async () => {
    const unconfirmed = both({ status: 'unknown', reason: 'model not in the public list' });
    const { provider } = makeCheckedProvider([unconfirmed], [keyRejected, funded()]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    await checker.runSweep();
    checker.reportUpstreamResponse(provider, 402, '{"error":"Insufficient credits"}', true, 'wan-2.5');
    expect(failingServices(provider)).toEqual(['wan-2.5', 'kling-2']);

    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5']);
  });

  it('marks failing only the model the provider no longer offers', async () => {
    const { provider } = makeCheckedProvider([both({ status: 'unavailable', reason: 'Venice no longer offers this model' }, { status: 'available' })], [funded(5)]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['wan-2.5']);
    expect(provider.serviceHealth?.['wan-2.5']?.reason).toBe('model_unavailable');
    expect(statusOf(provider, 'kling-2')).toBe('healthy');
  });

  it('treats unknown answers, missing answers, and failed checks as inconclusive', async () => {
    const { provider } = makeCheckedProvider([
      both({ status: 'unknown', reason: 'Venice account check returned HTTP 500' }),
      {},
      new Error('network down'),
    ]);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    for (let i = 0; i < 3; i++) await checker.runSweep();
    expect(failingServices(provider)).toEqual([]);
    expect(checker.getSnapshot().every((s) => s.consecutiveFailures === 0)).toBe(true);
  });

  it('uses the account check alone when the provider has no model check', async () => {
    const { provider } = makeCheckedProvider([available], [noCredits]);
    const accountOnly = { ...provider, checkServiceHealth: undefined, services: provider.services };
    const checker = new ModelHealthChecker({ targets: [{ provider: accountOnly }], failureThreshold: 1 });
    await checker.runSweep();
    expect(failingServices(accountOnly)).toEqual(['wan-2.5', 'kling-2']);
  });

  it('uses the unwrapped probe provider for the free check', async () => {
    const { provider: inner, checkUpstreamAccount } = makeCheckedProvider([available], [noCredits]);
    const wrapper = { ...inner, checkServiceHealth: undefined, checkUpstreamAccount: undefined, services: inner.services };
    const checker = new ModelHealthChecker({ targets: [{ provider: wrapper, probeProvider: inner }], failureThreshold: 1 });
    await checker.runSweep();
    expect(checkUpstreamAccount).toHaveBeenCalledTimes(1);
    expect(failingServices(wrapper)).toEqual(['wan-2.5', 'kling-2']);
  });
});

describe('ModelHealthChecker with providers that share a name', () => {
  it('probes a failing service only on its own provider and keeps its upstream error', async () => {
    // Two upstreams on the same plugin: each one's relay refuses the other's models.
    const allowedOnly = (allowed: string[], statuses: Record<string, number[]>): ProbeHandler => async (req) => {
      const body = JSON.parse(new TextDecoder().decode(req.body)) as { model: string };
      if (!allowed.includes(body.model)) return jsonResponse(req.requestId, 403, { error: `Service "${body.model}" is not in the allowed list` });
      return statusSequence(statuses)(req);
    };
    const upstreamA = makeProvider({ name: 'openai', services: ['model-a'], onRequest: allowedOnly(['model-a'], { 'model-a': [429, 429] }) });
    const upstreamB = makeProvider({ name: 'openai', services: ['model-b'], onRequest: allowedOnly(['model-b'], {}) });
    const checker = new ModelHealthChecker({ targets: [{ provider: upstreamA }, { provider: upstreamB }], failureThreshold: 2 });

    const probedOnB = vi.spyOn(upstreamB, 'handleRequest');
    await checker.runSweep();
    await checker.runSweep();
    expect(failingServices(upstreamA)).toEqual(['model-a']);
    expect(upstreamB.serviceHealth?.['model-a']).toBeUndefined();
    // The failing model keeps its real upstream error, not the other relay's refusal.
    expect(probedOnB.mock.calls.map(([req]) => JSON.parse(new TextDecoder().decode(req.body)).model)).not.toContain('model-a');
    const failing = checker.getSnapshot().find((entry) => entry.service === 'model-a')!;
    expect(failing).toMatchObject({ status: 'failing', consecutiveFailures: 2, lastStatusCode: 429 });

    // The upstream recovers: one healthy probe on its own provider recovers it,
    // and the other provider never probes it.
    await checker.runSweep();
    expect(failingServices(upstreamA)).toEqual([]);
    expect(checker.getSnapshot().every((entry) => entry.status === 'healthy' && entry.consecutiveFailures === 0)).toBe(true);
  });
});

describe('upstream credit', () => {
  it('reports an out-of-credit upstream on its first 402, once, and funded when a probe answers again', async () => {
    const provider = makeProvider({ onRequest: statusSequence({ 'model-a': [402, 402], 'model-b': [402, 402] }) });
    const events: Array<{ status: string; providerId: string; services: string[] }> = [];
    const checker = new ModelHealthChecker({ targets: [{ provider, id: 'deepinfra' }], failureThreshold: 3, onUpstreamAccount: (event) => { events.push(event); } });
    await checker.runSweep();
    expect(events).toEqual([expect.objectContaining({ status: 'out_of_credit', providerId: 'deepinfra', services: ['model-a', 'model-b'] })]);
    expect(provider.services).toEqual(['model-a', 'model-b']);
    await checker.runSweep();
    expect(events).toHaveLength(1);
    await checker.runSweep();
    expect(events.map((event) => event.status)).toEqual(['out_of_credit', 'funded']);
  });

  it('reads billing errors from live requests and account checks, and warns under the low-balance line', async () => {
    let account: UpstreamAccountStatus = { status: 'available', balanceUsd: 40 };
    const provider = makeProvider({ services: ['image-a'], checkUpstreamAccount: async () => account, serviceApiProtocols: { 'image-a': ['venice-video'] } } as Partial<Provider>);
    const events: Array<{ status: string; balanceUsd: number | null }> = [];
    let line = 10;
    const checker = new ModelHealthChecker({ targets: [{ provider }], lowBalanceUsd: () => line, onUpstreamAccount: (event) => { events.push(event); } });
    await checker.runSweep();
    expect(events).toEqual([]);
    account = { status: 'available', balanceUsd: 4 };
    await checker.runSweep();
    expect(events.at(-1)).toMatchObject({ status: 'low_balance', balanceUsd: 4 });
    account = { status: 'unavailable', reason: 'Insufficient balance: top up your account' };
    await checker.runSweep();
    expect(events.at(-1)!.status).toBe('out_of_credit');
    line = 1;
    account = { status: 'available', balanceUsd: 4 };
    await checker.runSweep();
    expect(events.at(-1)!.status).toBe('funded');
    // A live 402 is reported without waiting for a probe; polling a video already paid for proves nothing; a billable success clears it.
    checker.reportUpstreamResponse(provider, 402, '{"error":{"message":"You need positive balance to do inference"}}');
    checker.reportUpstreamResponse(provider, 200, '', false);
    expect(events.at(-1)!.status).toBe('out_of_credit');
    checker.reportUpstreamResponse(provider, 200, '');
    expect(events.map((event) => event.status)).toEqual(['low_balance', 'out_of_credit', 'funded', 'out_of_credit', 'funded']);
    expect(events.at(-2)!.detail).toContain('You need positive balance');
    // Content-free mode keeps the billing message itself, nothing else from the body.
    vi.stubEnv('ANTSEED_CONTENT_FREE_LOGS', '1');
    try {
      checker.reportUpstreamResponse(provider, 402, '{"error":{"message":"Insufficient credits. Top up at example.com","code":"insufficient_credits"},"echo":"tell me a secret"}');
      expect(events.at(-1)).toMatchObject({ status: 'out_of_credit', detail: 'HTTP 402: Insufficient credits. Top up at example.com' });
      checker.reportUpstreamResponse(provider, 200, '');
      checker.reportUpstreamResponse(provider, 402, '{"error":{"message":"Cannot answer: tell me a secret","code":"payment_required"}}');
      expect(events.at(-1)).toMatchObject({ status: 'out_of_credit', detail: 'HTTP 402: payment_required' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('isUpstreamOutOfCredit', () => {
  it('reads 402s and billing messages, not other failures', async () => {
    const { isUpstreamOutOfCredit } = await import('../src/health/upstream-credit.js');
    expect(isUpstreamOutOfCredit(402, '')).toBe(true);
    expect(isUpstreamOutOfCredit(400, 'You need positive balance to do inference. Please add balance manually or setup top-up')).toBe(true);
    expect(isUpstreamOutOfCredit(429, 'insufficient_quota: You exceeded your current quota')).toBe(true);
    expect(isUpstreamOutOfCredit(500, 'upstream connect error')).toBe(false);
    expect(isUpstreamOutOfCredit(429, 'Rate limit reached for requests')).toBe(false);
    expect(isUpstreamOutOfCredit(404, 'model not found')).toBe(false);
  });
});

describe('upstream credit classification in probes and requests', () => {
  it('reads an Anthropic credit 400 in a probe as out of credit, and tells each round it ended', async () => {
    const provider = makeProvider({
      services: ['model-a'],
      onRequest: async (req) => jsonResponse(req.requestId, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }),
    });
    const statuses: string[] = [];
    let rounds = 0;
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1, onUpstreamAccount: (event) => { statuses.push(event.status); }, onSweepComplete: () => { rounds += 1; } });
    await checker.runSweep();
    expect(statuses).toEqual(['out_of_credit']);
    expect(failingServices(provider)).toEqual(['model-a']);
    expect(checker.getSnapshot().find((s) => s.service === 'model-a')?.reason).toBe('out_of_credit');
    expect(rounds).toBe(1);
  });

  it('finds a billing code that follows a long error message in a probe', async () => {
    const provider = makeProvider({
      services: ['model-a'],
      onRequest: async (req) => jsonResponse(req.requestId, 429, { error: { message: `You exceeded your current quota. ${'Please review your plan and billing details. '.repeat(10)}`, type: 'insufficient_quota', code: 'insufficient_quota' } }),
    });
    const statuses: string[] = [];
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1, onUpstreamAccount: (event) => { statuses.push(event.status); } });
    await checker.runSweep();
    expect(statuses).toEqual(['out_of_credit']);
  });

  it('ignores rate limits and a buyer\'s echoed input, and takes a provider\'s own out-of-credit mark', async () => {
    const { isUpstreamOutOfCredit, isLiveResponseOutOfCredit } = await import('../src/health/upstream-credit.js');
    expect(isUpstreamOutOfCredit(429, '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.","status":"RESOURCE_EXHAUSTED"}}')).toBe(false);
    expect(isUpstreamOutOfCredit(429, '{"error":{"message":"You exceeded your current quota","type":"insufficient_quota","code":"insufficient_quota"}}')).toBe(true);
    expect(isLiveResponseOutOfCredit(400, "Invalid input: 'insufficient balance'")).toBe(false);
    expect(isLiveResponseOutOfCredit(403, 'Insufficient credits. Add more using https://openrouter.ai/settings/credits')).toBe(true);
    expect(isUpstreamOutOfCredit(500, 'desktop upload failed')).toBe(false);
    const provider = makeProvider({ services: ['image-a'], checkUpstreamAccount: async () => ({ status: 'unavailable', reason: 'fal balance $3.00 is at or below the $5 minimum', outOfCredit: true }), serviceApiProtocols: { 'image-a': ['venice-video'] } } as Partial<Provider>);
    const statuses: string[] = [];
    const checker = new ModelHealthChecker({ targets: [{ provider }], onUpstreamAccount: (event) => { statuses.push(event.status); } });
    await checker.runSweep();
    expect(statuses).toEqual(['out_of_credit']);
  });
  it('reads a $0 balance as out of credit, and an account check without a balance never clears it', async () => {
    const answers: UpstreamAccountStatus[] = [{ status: 'available', balanceUsd: 0 }, { status: 'available' }, { status: 'available', balanceUsd: 12 }];
    const provider = makeProvider({ services: ['image-a'], checkUpstreamAccount: async () => answers.shift()!, serviceApiProtocols: { 'image-a': ['venice-video'] } } as Partial<Provider>);
    const statuses: string[] = [];
    const checker = new ModelHealthChecker({ targets: [{ provider }], onUpstreamAccount: (event) => { statuses.push(event.status); } });
    await checker.runSweep();
    expect(statuses).toEqual(['out_of_credit']);
    await checker.runSweep();
    expect(statuses).toEqual(['out_of_credit']);
    await checker.runSweep();
    expect(statuses).toEqual(['out_of_credit', 'funded']);
  });
  it('never reads a 422 probe reply as the account running out', async () => {
    const provider = makeProvider({
      services: ['model-a'],
      onRequest: async (req) => jsonResponse(req.requestId, 422, { error: { message: 'max_tokens: insufficient funds limit must be a number' } }),
    });
    const statuses: string[] = [];
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1, onUpstreamAccount: (event) => { statuses.push(event.status); } });
    await checker.runSweep();
    expect(statuses).toEqual([]);
  });
});

describe('ModelHealthChecker buyer traffic', () => {
  it('counts a billable buyer success as a check and skips the next probe', async () => {
    const onRequest = vi.fn(async (req: SerializedHttpRequest) => jsonResponse(req.requestId, 200));
    const provider = makeProvider({ onRequest });
    const checker = new ModelHealthChecker({ targets: [{ provider }] });
    checker.reportUpstreamResponse(provider, 200, '', true, 'model-a');
    expect(provider.serviceHealth?.['model-a']).toEqual({ status: 'healthy', checkedAt: expect.any(Number), source: 'traffic' });
    await checker.runSweep();
    const probed = onRequest.mock.calls.map(([req]) => JSON.parse(new TextDecoder().decode(req.body)).model);
    expect(probed).toEqual(['model-b']);
    expect(checker.getSnapshot().find((entry) => entry.service === 'model-a')?.lastTrafficAt).toEqual(expect.any(Number));
  });

  it('recovers a failing service on a buyer success, which probes alone could not', async () => {
    const provider = makeProvider({ onRequest: (req) => new Promise((resolve) => setTimeout(() => resolve(jsonResponse(req.requestId, 200)), 50)) });
    const events: ModelHealthEvent[] = [];
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1, probeTimeoutMs: 10, onChange: (event) => { events.push(event); } });
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['model-a', 'model-b']);
    checker.reportUpstreamResponse(provider, 200, '', true, 'model-a');
    expect(failingServices(provider)).toEqual(['model-b']);
    expect(events.map((event) => [event.service, event.status])).toEqual([['model-a', 'failing'], ['model-b', 'failing'], ['model-a', 'recovered']]);
  });

  it('ignores non-billable successes and buyer-caused errors', async () => {
    const onRequest = vi.fn(async (req: SerializedHttpRequest) => jsonResponse(req.requestId, 200));
    const provider = makeProvider({ onRequest });
    const checker = new ModelHealthChecker({ targets: [{ provider }] });
    checker.reportUpstreamResponse(provider, 200, '', false, 'model-a');
    checker.reportUpstreamResponse(provider, 400, '{"error":"context too long"}', true, 'model-a');
    expect(provider.serviceHealth).toBeUndefined();
    expect(onRequest).not.toHaveBeenCalled();
  });

  it('probes early when a buyer request fails upstream, at most once per gap', async () => {
    const onRequest = vi.fn(async (req: SerializedHttpRequest) => jsonResponse(req.requestId, 500));
    const provider = makeProvider({ onRequest });
    const checker = new ModelHealthChecker({ targets: [{ provider }] });
    checker.reportUpstreamResponse(provider, 503, '', true, 'model-a');
    checker.reportUpstreamFailure(provider, 'model-a');
    await vi.waitFor(() => expect(checker.getSnapshot().find((entry) => entry.service === 'model-a')?.consecutiveFailures).toBe(1));
    checker.reportUpstreamFailure(provider, 'model-a');
    expect(onRequest).toHaveBeenCalledTimes(1);
  });

  it('reports the buyer request status after traffic restores a failed probe', async () => {
    const provider = makeProvider({ onRequest: async (req: SerializedHttpRequest) => jsonResponse(req.requestId, 500) });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    checker.reportUpstreamFailure(provider, 'model-a');
    await vi.waitFor(() => expect(provider.serviceHealth?.['model-a']?.status).toBe('failing'));
    checker.reportUpstreamResponse(provider, 200, '', true, 'model-a');
    const entry = checker.getSnapshot().find((candidate) => candidate.service === 'model-a');
    expect(entry).toMatchObject({ status: 'healthy', lastStatusCode: 200, lastDetail: 'HTTP 200 on a buyer request' });
  });

  it('ignores a probe failure when a buyer request succeeded while it was pending', async () => {
    let answer!: (response: SerializedHttpResponse) => void;
    const onRequest = vi.fn((req: SerializedHttpRequest) => new Promise<SerializedHttpResponse>((resolve) => { answer = resolve; void req; }));
    const provider = makeProvider({ onRequest });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    checker.reportUpstreamFailure(provider, 'model-a');
    await vi.waitFor(() => expect(onRequest).toHaveBeenCalledOnce());
    checker.reportUpstreamResponse(provider, 200, '', true, 'model-a');
    answer(jsonResponse('probe', 500));
    await vi.waitFor(() => expect(checker.getSnapshot().find((entry) => entry.service === 'model-a')?.lastStatusCode).toBe(500));
    expect(provider.serviceHealth?.['model-a']?.status).toBe('healthy');
  });

  it('publishes the health of a service named __proto__ as an own entry', async () => {
    const provider = makeProvider({ services: ['__proto__'], onRequest: async (req: SerializedHttpRequest) => jsonResponse(req.requestId, 500) });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    checker.reportUpstreamFailure(provider, '__proto__');
    await vi.waitFor(() => expect(Object.keys(provider.serviceHealth ?? {})).toEqual(['__proto__']));
    expect(Object.getOwnPropertyDescriptor(provider.serviceHealth, '__proto__')?.value.status).toBe('failing');
  });

  it('does not probe early for a service already announced as failing', async () => {
    const onRequest = vi.fn(async (req: SerializedHttpRequest) => jsonResponse(req.requestId, 429));
    const provider = makeProvider({ onRequest });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    checker.reportUpstreamFailure(provider, 'model-a');
    await vi.waitFor(() => expect(provider.serviceHealth?.['model-a']?.status).toBe('failing'));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10 * 60_000 });
    try {
      for (let attempt = 0; attempt < 5; attempt++) checker.reportUpstreamResponse(provider, 429, '', true, 'model-a');
      expect(onRequest).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('probes a service that keeps failing less often, back to every sweep once it recovers', async () => {
    const statuses = [429, 429, 429, 429, 429, 200];
    const onRequest = vi.fn(async (req: SerializedHttpRequest) => jsonResponse(req.requestId, statuses.shift() ?? 200));
    const provider = makeProvider({ services: ['model-a'], onRequest });
    const intervalMs = 5 * 60_000;
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2, intervalMs });
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    try {
      const probedAt: number[] = [];
      for (let sweep = 0; sweep < 14; sweep++) {
        vi.setSystemTime(start + sweep * intervalMs);
        const before = onRequest.mock.calls.length;
        await checker.runSweep();
        if (onRequest.mock.calls.length > before) probedAt.push(sweep);
      }
      // Failing from the second check: then every sweep, every second, every third, until it passes.
      expect(probedAt).toEqual([0, 1, 2, 4, 7, 10, 11, 12, 13]);
      expect(provider.serviceHealth?.['model-a']?.status).toBe('healthy');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not probe early while the provider is at capacity', async () => {
    const onRequest = vi.fn(async (req: SerializedHttpRequest) => jsonResponse(req.requestId, 429));
    const provider = { ...makeProvider({ onRequest }), getCapacity: () => ({ current: 1, max: 1 }) };
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    for (let attempt = 0; attempt < 3; attempt++) checker.reportUpstreamResponse(provider, 429, '', true, 'model-a');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(onRequest).not.toHaveBeenCalled();
    expect(provider.serviceHealth?.['model-a']?.status).not.toBe('failing');
  });

  it('never probes an image service early on a failed buyer request', async () => {
    const onRequest = vi.fn(async (req: SerializedHttpRequest) => jsonResponse(req.requestId, 500));
    const provider = makeProvider({ onRequest, serviceApiProtocols: { 'model-a': ['openai-images'] } });
    const checker = new ModelHealthChecker({ targets: [{ provider }] });
    checker.reportUpstreamFailure(provider, 'model-a');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(onRequest).not.toHaveBeenCalled();
  });
});

describe('ModelHealthChecker live failures on unprobed services', () => {
  const imageProvider = () => {
    const handleRequest = vi.fn(async (req: SerializedHttpRequest) => jsonResponse(req.requestId, 200));
    const provider = makeProvider({ services: ['image-a'], serviceApiProtocols: { 'image-a': ['openai-images'] }, onRequest: handleRequest });
    return { provider, handleRequest };
  };
  const fail = (checker: ModelHealthChecker, provider: Provider, times: number, status = 500) => {
    for (let i = 0; i < times; i++) checker.reportUpstreamResponse(provider, status, '', true, 'image-a');
  };

  it('marks an image service failing after failed buyer requests in a row, without probing it', async () => {
    const { provider, handleRequest } = imageProvider();
    const onChange = vi.fn();
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 3, onChange });
    fail(checker, provider, 2);
    expect(statusOf(provider, 'image-a')).toBe('unknown');
    fail(checker, provider, 1, 503);
    expect(provider.serviceHealth?.['image-a']).toEqual(expect.objectContaining({ status: 'failing', source: 'traffic', reason: 'upstream_error', httpStatus: 503, consecutiveFailures: 3 }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ service: 'image-a', status: 'failing' }));
    await checker.runSweep();
    expect(handleRequest).not.toHaveBeenCalled();
  });

  it('counts thrown requests and resets on a success', () => {
    const { provider } = imageProvider();
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2 });
    checker.reportUpstreamFailure(provider, 'image-a');
    checker.reportUpstreamResponse(provider, 200, '', true, 'image-a');
    checker.reportUpstreamFailure(provider, 'image-a');
    expect(statusOf(provider, 'image-a')).toBe('healthy');
    checker.reportUpstreamFailure(provider, 'image-a');
    expect(statusOf(provider, 'image-a')).toBe('failing');
  });

  it('ignores failures the buyer caused and failed video polls', () => {
    const { provider } = imageProvider();
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    fail(checker, provider, 3, 400);
    fail(checker, provider, 3, 404);
    // The seller's own concurrency limit answers 429 before the upstream is called.
    for (let i = 0; i < 3; i++) checker.reportUpstreamResponse(provider, 429, JSON.stringify({ error: 'Max concurrency reached' }), true, 'image-a');
    checker.reportUpstreamResponse(provider, 500, '', false, 'image-a');
    checker.reportUpstreamFailure(provider, 'image-a', false);
    expect(provider.serviceHealth).toBeUndefined();
  });

  it('lets buyers try it again after the backoff, re-fails at once, and reports the recovery', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { provider } = imageProvider();
      const onChange = vi.fn();
      const intervalMs = 5 * 60_000;
      const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 3, intervalMs, onChange });
      fail(checker, provider, 3);
      await checker.runSweep();
      expect(statusOf(provider, 'image-a')).toBe('failing');

      vi.setSystemTime(Date.now() + intervalMs);
      await checker.runSweep();
      expect(provider.serviceHealth?.['image-a']).toEqual(expect.objectContaining({ status: 'unknown' }));

      fail(checker, provider, 1);
      expect(statusOf(provider, 'image-a')).toBe('failing');
      // One more failure in a row: it waits two intervals now.
      vi.setSystemTime(Date.now() + intervalMs);
      await checker.runSweep();
      expect(statusOf(provider, 'image-a')).toBe('failing');
      vi.setSystemTime(Date.now() + intervalMs);
      await checker.runSweep();
      expect(statusOf(provider, 'image-a')).toBe('unknown');

      checker.reportUpstreamResponse(provider, 200, '', true, 'image-a');
      expect(statusOf(provider, 'image-a')).toBe('healthy');
      expect(onChange.mock.calls.map(([event]) => (event as ModelHealthEvent).status)).toEqual(['failing', 'recovered']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a video service failing on live failures while its account and model checks pass', async () => {
    const checkServiceHealth = vi.fn(async (services: string[]): Promise<Record<string, ServiceHealthStatus>> => Object.fromEntries(services.map((service) => [service, { status: 'available' as const }])));
    const checkUpstreamAccount = vi.fn(async (): Promise<UpstreamAccountStatus> => ({ status: 'available', balanceUsd: 20 }));
    const provider = makeProvider({ services: ['video-a'], serviceApiProtocols: { 'video-a': ['venice-video'] }, checkServiceHealth, checkUpstreamAccount });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2 });
    checker.reportUpstreamResponse(provider, 500, '', true, 'video-a');
    await checker.runSweep();
    checker.reportUpstreamResponse(provider, 500, '', true, 'video-a');
    expect(statusOf(provider, 'video-a')).toBe('failing');
    await checker.runSweep();
    expect(statusOf(provider, 'video-a')).toBe('failing');
    expect(checkUpstreamAccount).toHaveBeenCalledTimes(2);
  });

  it('leaves a 401 or 403 on a buyer request to the account check when the provider has one', async () => {
    const checkUpstreamAccount = vi.fn(async (): Promise<UpstreamAccountStatus> => ({ status: 'available', balanceUsd: 20 }));
    const provider = makeProvider({ services: ['video-a'], serviceApiProtocols: { 'video-a': ['venice-video'] }, checkUpstreamAccount });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    checker.reportUpstreamResponse(provider, 403, '{"error":{"code":"fal_request_rejected","message":"Forbidden"}}', true, 'video-a');
    checker.reportUpstreamResponse(provider, 401, '', true, 'video-a');
    expect(provider.serviceHealth).toBeUndefined();
    // An out-of-credit 403 is still the account's failure.
    checker.reportUpstreamResponse(provider, 403, '{"error":"Insufficient credits"}', true, 'video-a');
    expect(statusOf(provider, 'video-a')).toBe('failing');
  });

  it('counts a 403 on a buyer request when nothing else checks the key', () => {
    const { provider } = imageProvider();
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    fail(checker, provider, 1, 403);
    expect(statusOf(provider, 'image-a')).toBe('failing');
    expect(checker.getSnapshot()[0]?.reason).toBe('auth');
  });

  it('keeps live failures after a failed account check is followed by a passing one', async () => {
    const accounts: UpstreamAccountStatus[] = [{ status: 'unavailable', reason: 'account check: invalid key' }, { status: 'available', balanceUsd: 20 }];
    const checkUpstreamAccount = vi.fn(async (): Promise<UpstreamAccountStatus> => accounts.shift() ?? { status: 'available', balanceUsd: 20 });
    const provider = makeProvider({ services: ['video-a'], serviceApiProtocols: { 'video-a': ['venice-video'] }, checkUpstreamAccount });
    const onChange = vi.fn();
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2, onChange });
    checker.reportUpstreamResponse(provider, 500, '', true, 'video-a');
    checker.reportUpstreamResponse(provider, 500, '', true, 'video-a');
    await checker.runSweep();
    await checker.runSweep();
    expect(statusOf(provider, 'video-a')).toBe('failing');
    expect(onChange.mock.calls.map(([event]) => (event as ModelHealthEvent).status)).toEqual(['failing']);
  });
});

describe('ModelHealthChecker image services following the upstream account', () => {
  const mixedProvider = (status: number) => makeProvider({
    services: ['text-a', 'image-a'],
    serviceApiProtocols: { 'image-a': ['openai-images'] },
    onRequest: async (req) => jsonResponse(req.requestId, status, status === 402 ? { error: 'Insufficient USD or Diem balance' } : {}),
  });

  it('marks an image service failing while its upstream is out of credit, and recovers it with the account', async () => {
    const provider = mixedProvider(402);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2 });
    await checker.runSweep();
    expect(statusOf(provider, 'image-a')).toBe('unknown');
    await checker.runSweep();
    expect(failingServices(provider)).toEqual(['text-a', 'image-a']);
    expect(provider.serviceHealth?.['image-a']).toMatchObject({ status: 'failing', reason: 'upstream_error', source: 'probe' });
    expect(checker.getSnapshot().find((s) => s.service === 'image-a')?.reason).toBe('out_of_credit');

    provider.handleRequest = async (req) => jsonResponse(req.requestId, 200);
    await checker.runSweep();
    expect(statusOf(provider, 'text-a')).toBe('healthy');
    // The account came back during this sweep; the image service follows on the next.
    await checker.runSweep();
    expect(statusOf(provider, 'image-a')).toBe('healthy');
  });

  it('learns the account from a live image request too', async () => {
    const provider = makeProvider({ services: ['image-a'], serviceApiProtocols: { 'image-a': ['openai-images'] } });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    checker.reportUpstreamResponse(provider, 402, '{"error":"Insufficient USD or Diem balance"}', true, 'image-a');
    expect(statusOf(provider, 'image-a')).toBe('failing');
    checker.reportUpstreamResponse(provider, 200, '', true, 'image-a');
    expect(statusOf(provider, 'image-a')).toBe('healthy');
    await checker.runSweep();
    expect(statusOf(provider, 'image-a')).toBe('healthy');
  });

  it('keeps a live generation failure when the account has credit again', async () => {
    const provider = mixedProvider(402);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    await checker.runSweep();
    checker.reportUpstreamResponse(provider, 500, '', true, 'image-a');
    provider.handleRequest = async (req) => jsonResponse(req.requestId, 200);
    await checker.runSweep();
    await checker.runSweep();
    expect(statusOf(provider, 'image-a')).toBe('failing');
  });

  it('forgives out-of-credit checks once the account has credit, before they add up to failing', async () => {
    const provider = mixedProvider(402);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 2 });
    for (let outage = 0; outage < 3; outage++) {
      provider.handleRequest = async (req) => jsonResponse(req.requestId, 402, { error: 'Insufficient USD or Diem balance' });
      await checker.runSweep();
      provider.handleRequest = async (req) => jsonResponse(req.requestId, 200);
      await checker.runSweep();
      await checker.runSweep();
      expect(checker.getSnapshot().find((s) => s.service === 'image-a')?.consecutiveFailures).toBe(0);
    }
    expect(statusOf(provider, 'image-a')).not.toBe('failing');
  });

  it('recovers an image service failed by a live 402 when the text probes find credit again', async () => {
    const provider = mixedProvider(200);
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    checker.reportUpstreamResponse(provider, 402, '{"error":"Insufficient USD or Diem balance"}', true, 'image-a');
    expect(statusOf(provider, 'image-a')).toBe('failing');
    await checker.runSweep();
    await checker.runSweep();
    expect(statusOf(provider, 'image-a')).toBe('healthy');
  });

  it('lets buyers retry an image-only upstream after a live 402, since nothing can recheck its account', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const provider = makeProvider({ services: ['image-a'], serviceApiProtocols: { 'image-a': ['openai-images'] } });
      const intervalMs = 5 * 60_000;
      const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1, intervalMs });
      checker.reportUpstreamResponse(provider, 402, '{"error":"Insufficient USD or Diem balance"}', true, 'image-a');
      await checker.runSweep();
      expect(statusOf(provider, 'image-a')).toBe('failing');
      vi.setSystemTime(Date.now() + intervalMs);
      await checker.runSweep();
      expect(statusOf(provider, 'image-a')).toBe('unknown');
      await checker.runSweep();
      expect(statusOf(provider, 'image-a')).toBe('unknown');
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets buyers retry an image service once its probes stop confirming the account is out', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const provider = mixedProvider(200);
      const intervalMs = 5 * 60_000;
      const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1, intervalMs });
      checker.reportUpstreamResponse(provider, 402, '{"error":"Insufficient USD or Diem balance"}', true, 'image-a');
      expect(statusOf(provider, 'image-a')).toBe('failing');
      // The account is funded, but the text endpoint only rejects the probe now: nothing confirms either way.
      provider.handleRequest = async (req) => jsonResponse(req.requestId, 400);
      for (let sweep = 0; sweep < 3; sweep++) {
        vi.setSystemTime(Date.now() + intervalMs);
        await checker.runSweep();
      }
      expect(statusOf(provider, 'image-a')).toBe('unknown');
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers an image service on credit again after it was let back for a retry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const provider = mixedProvider(402);
      const intervalMs = 5 * 60_000;
      const onChange = vi.fn();
      const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1, intervalMs, onChange });
      await checker.runSweep();
      expect(statusOf(provider, 'image-a')).toBe('failing');
      provider.handleRequest = async (req) => jsonResponse(req.requestId, 200);
      vi.setSystemTime(Date.now() + intervalMs);
      await checker.runSweep();
      expect(statusOf(provider, 'image-a')).toBe('healthy');
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ service: 'image-a', status: 'recovered' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('never announces the account reason or its status code to buyers', async () => {
    const provider = makeProvider({ services: ['model-a'], onRequest: statusSequence({ 'model-a': [401] }) });
    const checker = new ModelHealthChecker({ targets: [{ provider }], failureThreshold: 1 });
    await checker.runSweep();
    expect(provider.serviceHealth?.['model-a']).toMatchObject({ status: 'failing', reason: 'upstream_error' });
    expect(provider.serviceHealth?.['model-a']?.httpStatus).toBeUndefined();
    expect(checker.getSnapshot()[0]?.reason).toBe('auth');
  });
});
