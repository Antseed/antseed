import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Provider, ProviderStreamCallbacks, SerializedHttpRequest } from '@antseed/node';
import { keyTag, CREATE_BUDGET_MS, createSubmitTimeoutMs, JOB_DEADLINE_MS, jobRequestId } from './api.js';
import { FAILED_JOB_RETENTION_MS, FAILED_JOBS_DIR } from './failed-jobs.js';
import plugin, { KNOWN_UPSTREAM_MODELS, RUNWARE_DEFAULT_BASE_URL } from './index.js';
import { RUNWARE_VIDEO_MODELS, supportedParameters } from './translate.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Settles a create whose lost answer is looked up several times, a few seconds apart, without the wait. */
async function withoutWaiting<T>(pending: Promise<T>): Promise<T> {
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  while (!settled) await vi.advanceTimersByTimeAsync(1_000);
  return pending;
}

const SERVICE = 'bytedance/seedance-2.5/text-to-video';
const KLING = 'kling/v3/standard/text-to-video';
const SEEDANCE = RUNWARE_VIDEO_MODELS['bytedance:seedance@2.5']!;
const SEEDANCE_2_0 = RUNWARE_VIDEO_MODELS['bytedance:seedance@2.0']!;
const pricing = { 'fal-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.27, match: { resolution: '720p' } }] } };
const config = {
  RUNWARE_VIDEO_API_KEY: 'seller-secret',
  ANTSEED_ALLOWED_SERVICES: `${SERVICE},${KLING}`,
  ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ [SERVICE]: 'bytedance:seedance@2.5', [KLING]: 'klingai:kling-video@3-standard' }),
  ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ [SERVICE]: pricing, [KLING]: pricing }),
};
const provider = (overrides: Record<string, string> = {}) => plugin.createProvider({ ...config, ...overrides }) as Provider;
const json = (body: object) => Buffer.from(JSON.stringify(body));
const request = (path: string, body: object, headers: Record<string, string> = {}): SerializedHttpRequest => ({
  requestId: 'r', method: 'POST', path, headers: { 'content-type': 'application/json', ...headers }, body: json(body),
});
const create = (body: object = { model: SERVICE, prompt: 'an ant', duration: 5, resolution: '720p' }) => request('/fal/v1/video/queue', body);
const TASK = '0b8f9c3e-6a52-4c1f-9d55-2f0f6c1b7a10';
/** The request_id of TASK accepted `ageMs` ago. */
const KEY = keyTag('seller-secret');
const jobId = (ageMs = 0) => jobRequestId(TASK, Date.now() - ageMs, SERVICE, KEY);
const retrieve = (ageMs = 0) => request('/fal/v1/video/retrieve', { model: SERVICE, request_id: jobId(ageMs) }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
const stream = (p: Provider, req = retrieve(), callbacks: Partial<ProviderStreamCallbacks> = {}) =>
  p.handleRequestStream!(req, { signal: new AbortController().signal, onResponseStart() {}, onResponseChunk() {}, ...callbacks });
const parse = (body: Uint8Array) => JSON.parse(Buffer.from(body).toString());
const runware = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
/** A response body that breaks off before any of it arrives. */
const brokenBody = () => new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('connection reset')); } });
const tasksOf = (call: unknown[]) => JSON.parse((call as [string, RequestInit])[1].body as string);
const sentTasks = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => tasksOf(fetchMock.mock.calls[call]!);
/** Runware acknowledges an async create by echoing its task UUID. */
const runwareApi = () => vi.fn(async (_url: string, init?: RequestInit) => {
  const [task] = JSON.parse(init!.body as string);
  return runware({ data: [{ taskType: task.taskType, taskUUID: task.taskUUID }] });
});

describe('runware-video config', () => {
  it('refuses at start two services that differ only by case, which would share one alias entry', () => {
    expect(() => plugin.createProvider({ ...config, ANTSEED_ALLOWED_SERVICES: `${SERVICE},${SERVICE.toUpperCase()}` })).toThrow('differ only by case');
  });

  it('serves the models the CLI registry lists for it, so the CLI refuses the mappings this plugin would', async () => {
    // The registry's source module (it imports only types), so the lists are compared as values.
    const { knownUpstreamModels, requiresHttpsBaseUrl } = await import('../../../apps/cli/src/plugins/registry.js');
    expect(knownUpstreamModels('@antseed/provider-runware-video')).toEqual(KNOWN_UPSTREAM_MODELS);
    // And that it starts only on https, as the plugin refuses otherwise.
    expect(requiresHttpsBaseUrl('@antseed/provider-runware-video')).toBe(true);
  });

  it('requires a key, services, a known model and pricing', () => {
    expect(() => plugin.createProvider({ ...config, RUNWARE_VIDEO_API_KEY: '' })).toThrow('RUNWARE_VIDEO_API_KEY');
    expect(() => plugin.createProvider({ ...config, ANTSEED_ALLOWED_SERVICES: '' })).toThrow('ANTSEED_ALLOWED_SERVICES');
    expect(() => plugin.createProvider({ ...config, ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: '{}' })).toThrow('unit pricing');
    expect(() => plugin.createProvider({ ...config, ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ [SERVICE]: 'google:3@3' }) })).toThrow('Unsupported Runware model');
    expect(() => plugin.createProvider({ ...config, RUNWARE_VIDEO_BASE_URL: 'https://user:pass@example.com' })).toThrow('without credentials');
    expect(() => plugin.createProvider({ ...config, RUNWARE_VIDEO_MIN_BALANCE_USD: '-1' })).toThrow('RUNWARE_VIDEO_MIN_BALANCE_USD');
  });

  it('accepts a service named by its Runware model', () => {
    expect(() => plugin.createProvider({
      RUNWARE_VIDEO_API_KEY: 'k',
      ANTSEED_ALLOWED_SERVICES: 'bytedance:seedance@2.0',
      ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ 'bytedance:seedance@2.0': pricing }),
    })).not.toThrow();
  });

  it('announces the queue protocol, video output and each model\'s fields', () => {
    const p = provider();
    expect(p.serviceApiProtocols?.[SERVICE]).toEqual(['fal-video']);
    expect(p.serviceCapabilities?.[SERVICE]).toMatchObject({ outputs: ['video'], supportedParameters: supportedParameters(SEEDANCE) });
    expect(supportedParameters(SEEDANCE)).toEqual(expect.arrayContaining(['draft', 'task', 'video_urls', 'audio_urls', 'aspect_ratio']));
    expect(supportedParameters(SEEDANCE_2_0)).not.toContain('draft');
    expect(supportedParameters(SEEDANCE_2_0)).not.toContain('seed');
    expect(p.serviceCapabilities?.[KLING]?.supportedParameters).toEqual(expect.arrayContaining(['elements', 'multi_prompt', 'shot_type', 'negative_prompt', 'resolution']));
    expect(p.serviceCapabilities?.[KLING]?.supportedParameters).not.toContain('video_urls');
    // Kling takes the same output fields as Seedance, so it announces them.
    expect(p.serviceCapabilities?.[KLING]?.supportedParameters).toEqual(expect.arrayContaining(['bitrate_mode', 'codec', 'output_format']));
  });

  it('keeps the seller\'s configured capabilities', () => {
    const p = provider({ ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({ [SERVICE]: { supportedParameters: ['prompt', 'duration'], video: { resolutions: ['720p'] } } }) });
    expect(p.serviceCapabilities?.[SERVICE]).toMatchObject({ supportedParameters: ['prompt', 'duration'], video: { resolutions: ['720p'] } });
  });
});

describe('create', () => {
  it('refuses at start a model name that is an inherited property, and before payment an option that is not text', () => {
    expect(() => plugin.createProvider({ ...config, ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ [SERVICE]: 'constructor' }) })).toThrow('Unsupported Runware model');
    expect(provider().checkRequest?.(create({ model: SERVICE, prompt: 'x', duration: 5, resolution: '720p', codec: { toString: null } }))).toMatchObject({ statusCode: 422 });
  });


  it('submits an async task and returns its UUID with the time it was accepted', async () => {
    const fetchMock = runwareApi();
    vi.stubGlobal('fetch', fetchMock);
    const before = Date.now();
    const response = await provider().handleRequest(create());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${RUNWARE_DEFAULT_BASE_URL}/v1`);
    expect(init.headers).toMatchObject({ authorization: 'Bearer seller-secret' });
    const [task] = sentTasks(fetchMock);
    expect(task).toMatchObject({ taskType: 'videoInference', model: 'bytedance:seedance@2.5', deliveryMethod: 'async', positivePrompt: 'an ant', duration: 5, width: 1280, height: 720 });
    expect(response.statusCode).toBe(200);
    const answer = parse(response.body);
    expect(answer).toMatchObject({ model: SERVICE, status: 'IN_QUEUE' });
    expect(answer.request_id.startsWith(`${task.taskUUID}-`)).toBe(true);
    expect(parseInt(answer.request_id.slice(37), 36)).toBeGreaterThanOrEqual(before);
    expect(answer.request_id).toMatch(/^[A-Za-z0-9-]{1,128}$/);
  });

  it('sends inline media inside the one task, storing nothing upstream', async () => {
    const fetchMock = runwareApi();
    vi.stubGlobal('fetch', fetchMock);
    const response = await provider().handleRequest(create({ model: SERVICE, prompt: 'x', image_urls: ['data:image/png;base64,AAAA'], audio_urls: ['data:audio/mpeg;base64,BBBB'], duration: 5, resolution: '720p' }));
    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentTasks(fetchMock)[0]).toMatchObject({ taskType: 'videoInference', inputs: { referenceImages: ['data:image/png;base64,AAAA'], referenceAudios: ['data:audio/mpeg;base64,BBBB'] } });
  });

  it('answers 402 when the Runware account is out of credit', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [], errors: [{ code: 'insufficientCredits', message: 'Insufficient credits, please top up at https://my.runware.ai/wallet' }] }, 400)));
    const response = await provider().handleRequest(create());
    expect(response.statusCode).toBe(402);
    expect(parse(response.body).error.code).toBe('upstream_out_of_credit');
    expect(Buffer.from(response.body).toString()).not.toContain('runware.ai');
  });

  it.each([400, 200])('passes a refusal answered %i on with its reason', async (status) => {
    const fetchMock = vi.fn(async () => runware({ data: [], errors: [{ code: 'invalidDuration', message: 'Invalid value for duration.' }] }, status));
    vi.stubGlobal('fetch', fetchMock);
    const response = await provider().handleRequest(create());
    expect(response.statusCode).toBe(400);
    expect(parse(response.body).error).toEqual({ code: 'runware_request_rejected', message: 'Invalid value for duration.' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([401, 400, 200])('answers a key Runware refuses with HTTP %i as a bare 401, which the seller masks as its upstream being unavailable', async (status) => {
    const fetchMock = vi.fn(async () => runware({ data: [], errors: [{ code: 'invalidApiKey', message: 'Invalid API key: sk-seller-secret.' }] }, status));
    vi.stubGlobal('fetch', fetchMock);
    const response = await provider().handleRequest(create());
    expect(response.statusCode).toBe(401);
    expect(parse(response.body).error.code).toBe('upstream_auth_failed');
    expect(Buffer.from(response.body).toString()).not.toContain('sk-seller-secret');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('answers a bare HTTP 401 as the seller\'s refused key too, as soon as it arrives', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized', { status: 401 })));
    expect((await provider().handleRequest(create())).statusCode).toBe(401);
    // A body that breaks off after the 401 changes nothing, and nothing is looked up.
    const fetchMock = vi.fn(async () => new Response(brokenBody(), { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await provider().handleRequest(create())).statusCode).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('finds a refused key or an empty account in any error entry, not only the first', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ errors: [{ code: 'invalidDuration', message: 'Invalid value for duration.' }, { code: 'invalidApiKey' }] }, 400)));
    expect((await provider().handleRequest(create())).statusCode).toBe(401);
    vi.stubGlobal('fetch', vi.fn(async () => runware({ errors: [{ code: 'invalidDuration' }, { code: 'insufficientCredits' }] }, 400)));
    expect((await provider().handleRequest(create())).statusCode).toBe(402);
  });

  it('answers 502 on a server error, a missing acknowledgment or a network failure', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('oops', { status: 500 })));
    expect((await withoutWaiting(provider().handleRequest(create()))).statusCode).toBe(502);
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [] })));
    expect((await withoutWaiting(provider().handleRequest(create()))).statusCode).toBe(502);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    expect((await withoutWaiting(provider().handleRequest(create()))).statusCode).toBe(502);
  });

  /** Runware's answer to a poll: a task it took is its own `videoInference`, any other a `getResponse` that is `processing`. */
  const knowsTask = (known: boolean) => (init?: RequestInit) => {
    const [task] = JSON.parse(init!.body as string);
    return runware({ data: [{ taskType: known ? 'videoInference' : 'getResponse', taskUUID: task.taskUUID, status: 'processing' }] });
  };
  const timedOut = () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); };

  it.each([
    ['a create that timed out', timedOut],
    ['a server error', () => new Response('busy', { status: 502 })],
    ['an answer without the task', () => runware({ data: [] })],
    ['a server error that gives a reason', () => runware({ data: [], errors: [{ code: 'internalError', message: 'Try again.' }] }, 500)],
  ])('hands the buyer a job Runware took after %s, since Runware bills it to the seller', async (_name, createAnswer) => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => JSON.parse(init!.body as string)[0].taskType === 'videoInference' ? createAnswer() : knowsTask(true)(init));
    vi.stubGlobal('fetch', fetchMock);
    const response = await provider().handleRequest(create());
    expect(response.statusCode).toBe(200);
    expect(parse(response.body).request_id).toMatch(new RegExp(`^${sentTasks(fetchMock)[0].taskUUID}-[0-9a-z]+-[0-9a-f]{8}-${KEY}$`));
    expect(sentTasks(fetchMock, 1)).toEqual([{ taskType: 'getResponse', taskUUID: sentTasks(fetchMock)[0].taskUUID }]);
  });

  it('reports a create Runware did not take after looking it up three times: 504 after a timeout, 502 otherwise', async () => {
    vi.useFakeTimers();
    const answers = (createAnswer: () => Response) => vi.fn(async (_url: string, init?: RequestInit) => JSON.parse(init!.body as string)[0].taskType === 'videoInference' ? createAnswer() : knowsTask(false)(init));
    let fetchMock = answers(timedOut);
    vi.stubGlobal('fetch', fetchMock);
    expect(parse((await withoutWaiting(provider().handleRequest(create()))).body).error.code).toBe('upstream_timeout');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    // Only a large create is told its upload was too slow.
    const large = create({ model: SERVICE, prompt: 'x'.repeat(1_200_000), duration: 5, resolution: '720p' });
    expect(parse((await withoutWaiting(provider().handleRequest(large))).body).error).toMatchObject({ code: 'upstream_upload_timeout', message: expect.stringContaining('1.2 MB') });
    fetchMock = answers(() => runware({ data: [] }));
    vi.stubGlobal('fetch', fetchMock);
    expect(parse((await withoutWaiting(provider().handleRequest(create()))).body).error.code).toBe('runware_request_failed');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['a 401', () => new Response('unauthorized', { status: 401 })],
    ['a 401 whose body breaks off', () => new Response(brokenBody(), { status: 401 })],
    ['its invalidApiKey code', () => runware({ errors: [{ code: 'invalidApiKey', message: 'Invalid API key.' }] }, 403)],
  ])('stops looking a task up once Runware refuses the key with %s', async (_name, lookupAnswer) => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => JSON.parse(init!.body as string)[0].taskType === 'videoInference' ? timedOut() : lookupAnswer());
    vi.stubGlobal('fetch', fetchMock);
    expect((await withoutWaiting(provider().handleRequest(create()))).statusCode).toBe(504);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('looks a task up again after an edge\'s 403, which may pass', async () => {
    vi.useFakeTimers();
    let looks = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (JSON.parse(init!.body as string)[0].taskType === 'videoInference') return timedOut();
      return ++looks === 1 ? new Response('<html>forbidden</html>', { status: 403 }) : knowsTask(true)(init);
    }));
    expect((await withoutWaiting(provider().handleRequest(create()))).statusCode).toBe(200);
    expect(looks).toBe(2);
  });

  it('finds a task Runware registers only after the first look', async () => {
    vi.useFakeTimers();
    let looks = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => JSON.parse(init!.body as string)[0].taskType === 'videoInference' ? timedOut() : knowsTask(++looks > 1)(init)));
    expect((await withoutWaiting(provider().handleRequest(create()))).statusCode).toBe(200);
    expect(looks).toBe(2);
  });

  it('looks a lost create up only within the create\'s budget, so a job found still reaches the buyer in time', async () => {
    vi.useFakeTimers();
    let looks = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (JSON.parse(init!.body as string)[0].taskType !== 'videoInference') {
        looks += 1;
        return knowsTask(false)(init);
      }
      // A large create whose answer is lost almost at the end of the budget.
      vi.setSystemTime(Date.now() + CREATE_BUDGET_MS - 1_000);
      return timedOut();
    }));
    expect((await withoutWaiting(provider().handleRequest(create()))).statusCode).toBe(504);
    expect(looks).toBe(1);
  });

  it('caps the submit time of a large create so its lookups still fit the budget', () => {
    expect(createSubmitTimeoutMs(64 * 1024 * 1024)).toBeLessThanOrEqual(CREATE_BUDGET_MS - 19_000);
    expect(createSubmitTimeoutMs(1_000)).toBe(61_000);
  });

  it('passes a rate limit on with its retry hint as soon as it arrives, so the buyer backs off', async () => {
    const broken = () => new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('connection reset')); } });
    for (const body of [JSON.stringify({ errors: [{ code: 'tooManyRequests' }] }), broken()]) {
      const fetchMock = vi.fn(async () => new Response(body, { status: 429, headers: { 'retry-after': '7' } }));
      vi.stubGlobal('fetch', fetchMock);
      const response = await provider().handleRequest(create());
      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBe('7');
      expect(parse(response.body).error.code).toBe('upstream_rate_limited');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('passes on a rate limit Runware reports in a 2xx body, with its retry hint', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [], errors: [{ code: 'rateLimitExceeded', message: 'Slow down.' }] }), { status: 200, headers: { 'retry-after': '4' } }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await provider().handleRequest(create());
    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe('4');
    expect(parse(response.body).error.code).toBe('upstream_rate_limited');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('looks up a create answered with a bare HTTP 408, which a proxy may send after passing the create on', async () => {
    let created = '';
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const [task] = JSON.parse(init!.body as string);
      if (task.taskType === 'videoInference') {
        created = task.taskUUID;
        return new Response('Request Timeout', { status: 408 });
      }
      return runware({ data: [{ taskType: 'videoInference', taskUUID: created }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const response = await provider().handleRequest(create());
    expect(response.statusCode).toBe(200);
    expect(parse(response.body).status).toBe('IN_QUEUE');
    expect(sentTasks(fetchMock, 1)[0].taskType).toBe('getResponse');
  });

  it('looks up a create Runware answered with a temporary error, which is no refusal', async () => {
    let created = '';
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const [task] = JSON.parse(init!.body as string);
      if (task.taskType === 'videoInference') {
        created = task.taskUUID;
        return runware({ data: [], errors: [{ code: 'timeoutRequest', message: 'Timed out.', taskUUID: created }] });
      }
      return runware({ data: [{ taskType: 'videoInference', taskUUID: created }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const response = await provider().handleRequest(create());
    expect(response.statusCode).toBe(200);
    expect(parse(response.body).status).toBe('IN_QUEUE');
    expect(sentTasks(fetchMock, 1)[0].taskType).toBe('getResponse');
  });

  it('sends the seller key only over https, or plain http to this machine', () => {
    expect(() => provider({ RUNWARE_VIDEO_BASE_URL: 'http://runware.example' })).toThrow(/must use https/);
    expect(() => provider({ RUNWARE_VIDEO_BASE_URL: 'http://localhost:8080' })).not.toThrow();
    expect(() => provider({ RUNWARE_VIDEO_BASE_URL: 'https://runware.example' })).not.toThrow();
  });

  it.each([
    ['an explicit refusal', () => runware({ data: [], errors: [{ code: 'invalidDuration', message: 'Invalid value for duration.' }] }, 400)],
    ['a rejected key', () => runware({ errors: [{ code: 'invalidApiKey', message: 'Invalid API key.' }] }, 401)],
    ['a rate limit', () => new Response(JSON.stringify({ errors: [{ code: 'tooManyRequests', message: 'Slow down.' }] }), { status: 429, headers: { 'retry-after': '7' } })],
    ['a connection that never opened', () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) }); }],
  ])('looks nothing up after %s, a clear no', async (_name, answer) => {
    const fetchMock = vi.fn(async () => answer());
    vi.stubGlobal('fetch', fetchMock);
    await provider().handleRequest(create());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['aspect_ratio', { unit: 'video_seconds', priceUsd: 0.05, match: { aspect_ratio: '16:9' } }, [{}, { aspect_ratio: 'auto' }], { aspect_ratio: '16:9' }],
    ['generate_audio', { unit: 'video_seconds', priceUsd: 0.05, match: { audio: 'true' } }, [{}, { generate_audio: null }], { generate_audio: null, audio: false }],
  ])('refuses a create that leaves out %s when the price depends on it, before payment', (field, surcharge, leftOut, named) => {
    const priced = { 'fal-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.27, match: { resolution: '720p' } }, surcharge] } };
    const p = provider({ ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ [SERVICE]: priced, [KLING]: priced }) });
    for (const service of [SERVICE, KLING]) {
      for (const body of leftOut) {
        expect(p.checkRequest?.(create({ model: service, prompt: 'x', duration: 5, resolution: '720p', ...body }))).toMatchObject({ statusCode: 422, message: expect.stringContaining(`${field} is required`) });
      }
      expect(p.checkRequest?.(create({ model: service, prompt: 'x', duration: 5, resolution: '720p', ...named }))).toBeNull();
      // A value billing can't read is refused as such.
      expect(p.checkRequest?.(create({ model: service, prompt: 'x', duration: 5, resolution: '720p', audio: 'yes' }))).toMatchObject({ statusCode: 422, message: 'Video "audio" must be true or false' });
    }
  });

  it('asks for an option only where it decides the price: a ratio priced only at 4k is no concern at 720p', () => {
    const tiers = { 'fal-video': { version: 1, components: [
      { unit: 'video_seconds', priceUsd: 0.27, match: { resolution: '720p' } },
      { unit: 'video_seconds', priceUsd: 1.2, match: { resolution: '4k', aspect_ratio: '16:9' } },
      { unit: 'video_seconds', priceUsd: 1.1, match: { resolution: '4k', aspect_ratio: '9:16' } },
    ] } };
    const p = provider({ ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ [SERVICE]: tiers, [KLING]: tiers }) });
    expect(p.checkRequest?.(create({ model: SERVICE, prompt: 'x', duration: 5, resolution: '720p', aspect_ratio: 'auto' }))).toBeNull();
    expect(p.checkRequest?.(create({ model: SERVICE, prompt: 'x', duration: 5, resolution: '720p' }))).toBeNull();
    expect(p.checkRequest?.(create({ model: SERVICE, prompt: 'x', duration: 5, resolution: '4k', aspect_ratio: 'auto' })))
      .toMatchObject({ statusCode: 422, message: 'aspect_ratio is required: this service is priced by aspect ratio' });
    expect(p.checkRequest?.(create({ model: SERVICE, prompt: 'x', duration: 5, resolution: '4k', aspect_ratio: '9:16' }))).toBeNull();
    // Left out, the resolution itself still decides the price.
    expect(p.checkRequest?.(create({ model: SERVICE, prompt: 'x', duration: 5 }))).toMatchObject({ statusCode: 422, message: 'resolution is required: this service is priced by resolution' });
  });

  it('asks for an option only where the requested model\'s own price depends on it', () => {
    // One table for both services: the sound surcharge applies to Kling alone.
    const shared = { 'fal-video': { version: 1, components: [
      { unit: 'video_seconds', priceUsd: 0.27, match: { resolution: '720p' } },
      { unit: 'video_seconds', priceUsd: 0.1, match: { model: KLING, audio: 'true' } },
    ] } };
    const p = provider({ ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ [SERVICE]: shared, [KLING]: shared }) });
    expect(p.checkRequest?.(create({ model: SERVICE, prompt: 'x', duration: 5, resolution: '720p' }))).toBeNull();
    expect(p.checkRequest?.(create({ model: KLING, prompt: 'x', duration: 5, resolution: '720p' }))).toMatchObject({ statusCode: 422, message: 'generate_audio is required: this service is priced by audio' });
  });

  it('serves a create naming auto where a price for auto applies, as with a start image that keeps its own ratio', () => {
    const priced = (ratios: string[]) => JSON.stringify({ [SERVICE]: pricing, [KLING]: { 'fal-video': { version: 1,
      components: ratios.map(ratio => ({ unit: 'video_seconds', priceUsd: 0.3, match: { resolution: '720p', aspect_ratio: ratio } })) } } });
    const startImage = { model: KLING, prompt: 'x', duration: 5, resolution: '720p', image_url: 'https://example.com/a.png', aspect_ratio: 'auto' };
    expect(provider({ ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: priced(['16:9', 'auto']) }).checkRequest?.(create(startImage))).toBeNull();
    expect(provider({ ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: priced(['16:9']) }).checkRequest?.(create(startImage)))
      .toMatchObject({ statusCode: 422, message: 'aspect_ratio is required: this service is priced by aspect ratio' });
  });

  it('refuses reference videos whose matching price is free, since Runware bills their seconds', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const freeReference = { 'fal-video': { version: 1, components: [
      { unit: 'video_seconds', priceUsd: 0.27, match: { resolution: '720p' } },
      { unit: 'video_generations', priceUsd: 0 },
      { unit: 'video_generations', priceUsd: 0, match: { reference_video: 'true' } },
    ] } };
    const p = provider({ ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ [SERVICE]: freeReference, [KLING]: pricing }) });
    const req = create({ model: SERVICE, prompt: 'x', duration: 5, resolution: '720p', video_urls: ['https://a/v.mp4'] });
    expect(p.checkRequest?.(req)).toMatchObject({ statusCode: 400, code: 'unsupported_video_input' });
    expect((await p.handleRequest(req)).statusCode).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses reference videos and extensions the price does not cover, before payment', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const p = provider();
    for (const body of [
      { video_urls: ['https://a/v.mp4'] },
      { reference_video_urls: ['https://a/v.mp4'] },
      { task: 'extension', video_urls: ['https://a/v.mp4'] },
    ]) {
      const req = create({ model: SERVICE, prompt: 'x', duration: 5, resolution: '720p', ...body });
      expect(p.checkRequest?.(req)).toMatchObject({ statusCode: 400, code: 'unsupported_video_input' });
      expect((await p.handleRequest(req)).statusCode).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('takes reference videos only where a reference_video price applies to the create', () => {
    const referencePricing = { 'fal-video': { version: 1, components: [
      { unit: 'video_seconds', priceUsd: 0.27, match: { resolution: '720p' } },
      { unit: 'video_seconds', priceUsd: 0.13, match: { resolution: '480p' } },
      { unit: 'video_generations', priceUsd: 5.13, match: { resolution: '720p', reference_video: 'true' } },
    ] } };
    const p = provider({ ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ [SERVICE]: referencePricing, [KLING]: pricing }) });
    expect(p.checkRequest?.(create({ model: SERVICE, prompt: 'x', video_urls: ['https://a/v.mp4'], duration: 5, resolution: '720p' }))).toBeNull();
    expect(p.checkRequest?.(create({ model: SERVICE, prompt: 'x', video_urls: ['https://a/v.mp4'], duration: 5, resolution: '480p' })))
      .toMatchObject({ statusCode: 400, code: 'unsupported_video_input' });
  });

  it('needs a resolution, spelled as priced, when the service is priced by resolution', () => {
    const p = provider();
    expect(p.checkRequest?.(create({ model: SERVICE, prompt: 'x', duration: 5 }))).toMatchObject({ statusCode: 422, message: expect.stringContaining('resolution is required') });
    expect(p.checkRequest?.(create({ model: SERVICE, prompt: 'x', duration: 5, resolution: '720P' }))).toMatchObject({ statusCode: 422, message: expect.stringContaining('resolution must be one of') });
    // A flat price needs none: the model renders its default resolution.
    const flat = provider({ ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ [SERVICE]: pricing, [KLING]: { 'fal-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.15 }] } } }) });
    expect(flat.checkRequest?.(create({ model: KLING, prompt: 'x', duration: 5 }))).toBeNull();
  });

  it('refuses before payment and without calling upstream', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const p = provider();
    expect(p.checkRequest?.(create({ model: SERVICE, prompt: 'x' }))).toMatchObject({ statusCode: 422, code: 'invalid_video_request' });
    expect(p.checkRequest?.(create({ model: KLING, prompt: 'x', duration: 5, resolution: '1080p' }))).toMatchObject({ statusCode: 422 });
    expect(p.checkRequest?.(create({ model: SERVICE, prompt: 'x', duration: 5, output_format: 'mov' }))).toMatchObject({ statusCode: 422 });
    expect(p.checkRequest?.(create())).toBeNull();
    expect((await p.handleRequest(create({ model: SERVICE, prompt: 'x', duration: 5, video_url: 'https://a/v.mp4' }))).statusCode).toBe(422);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown service', async () => {
    expect((await provider().handleRequest(create({ model: 'other', prompt: 'x', duration: 5 }))).statusCode).toBe(400);
  });
});

describe('retrieve', () => {
  it('polls the task by its UUID and reports it in progress', async () => {
    const fetchMock = vi.fn(async () => runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'processing', progress: 40 }] }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await stream(provider());
    expect(sentTasks(fetchMock)).toEqual([{ taskType: 'getResponse', taskUUID: TASK }]);
    expect(parse(response.body)).toEqual({ status: 'IN_PROGRESS' });
  });

  it('reports a task with no result yet as queued', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [] })));
    expect(parse((await stream(provider())).body)).toEqual({ status: 'IN_QUEUE' });
  });

  it('answers 404 for a request_id this plugin did not make, without asking Runware', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const requestId of [TASK, 'not-a-job', `${TASK}-`, `${TASK}-zzzzzzzzzzzz`]) {
      const req = request('/fal/v1/video/retrieve', { model: SERVICE, request_id: requestId }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
      expect((await stream(provider(), req)).statusCode).toBe(404);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a failed task as FAILED with the reason', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [], errors: [{ code: 'timeoutProvider', status: 'error', message: 'The external provider did not respond.', taskUUID: TASK }] })));
    const response = await stream(provider());
    expect(response.statusCode).toBe(200);
    expect(parse(response.body)).toEqual({ status: 'FAILED', error: 'The external provider did not respond.' });
  });

  it('ends a job Runware no longer knows as FAILED, so its payment channel is released', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [], errors: [{ code: 'taskNotFound', status: 'error', message: 'Task not found', taskUUID: TASK }] }, 400)));
    const response = await stream(provider());
    expect(response.statusCode).toBe(200);
    expect(parse(response.body)).toEqual({ status: 'FAILED', error: 'Runware no longer has this job' });
  });

  it('leaves a job open when a key other than the one that submitted it reports it lost, and delivers it if that key\'s account has it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dataDir = mkdtempSync(join(tmpdir(), 'runware-video-'));
    // The seller switched to another key (or provider) while the job was out: that account may not know the task.
    const other = provider({ RUNWARE_VIDEO_API_KEY: 'other-key', ANTSEED_DATA_DIR: dataDir });
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [], errors: [{ code: 'taskNotFound', status: 'error', message: 'Task not found', taskUUID: TASK }] }, 400)));
    const lost = await stream(other);
    expect(lost.statusCode).toBe(502);
    expect(Buffer.from(lost.body).toString()).not.toContain('FAILED');
    expect(existsSync(join(dataDir, FAILED_JOBS_DIR))).toBe(false);
    // The same account under a new key still has it: delivered.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === `${RUNWARE_DEFAULT_BASE_URL}/v1`
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/v.mp4' }] })
      : new Response(Buffer.from('mp4-bytes'), { status: 200, headers: { 'content-type': 'video/mp4' } })));
    expect((await stream(other)).headers['content-type']).not.toBe('application/json');
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('ends a job on a failure Runware reports for it under a new key of the same account', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [], errors: [{ code: 'contentModerated', status: 'error', message: 'Content moderated', taskUUID: TASK }] }, 400)));
    expect(parse((await stream(provider({ RUNWARE_VIDEO_API_KEY: 'rotated-key' }))).body)).toEqual({ status: 'FAILED', error: 'Content moderated' });
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('remembers a deadline failure it could not save, so a seller clock set back can\'t reopen the job', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dataDir = mkdtempSync(join(tmpdir(), 'runware-video-'));
    const records = join(dataDir, FAILED_JOBS_DIR);
    mkdirSync(records);
    // Records read but can't be written.
    chmodSync(records, 0o500);
    try {
      const fetchMock = vi.fn(async () => runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/v.mp4' }] }));
      vi.stubGlobal('fetch', fetchMock);
      const late = retrieve(JOB_DEADLINE_MS + 1);
      const p = provider({ ANTSEED_DATA_DIR: dataDir });
      expect(parse((await stream(p, late)).body)).toMatchObject({ status: 'FAILED' });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() - 10 * 60_000);
      expect(parse((await stream(p, late)).body)).toMatchObject({ status: 'FAILED', error: expect.stringContaining('deadline') });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      chmodSync(records, 0o700);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each([401, 429, 503])('answers a poll Runware answers %i without waiting for its body, which may never come', async (status) => {
    const stalled = new ReadableStream<Uint8Array>({ start() {} });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stalled, { status })));
    const response = await stream(provider());
    expect(response.statusCode).toBe(502);
    expect(parse(response.body).error.code).toBe('video_status_unavailable');
  });

  it.each([
    ['an out-of-credit account', () => runware({ data: [], errors: [{ code: 'insufficientCredits', message: 'Insufficient credits', taskUUID: TASK }] }, 400)],
    ['a rejected key', () => runware({ errors: [{ code: 'invalidApiKey', taskUUID: 'N/A' }] }, 401)],
    ['a server error', () => new Response('busy', { status: 503 })],
    ['an unreadable answer', () => new Response('<html>busy</html>', { status: 200 })],
    ['an entry without a status', () => runware({ data: [{}] })],
    ['an entry that is not an object', () => runware({ data: [null] })],
    ['an error that names no task', () => runware({ data: [], errors: [{}] })],
    ['an error for another task', () => runware({ data: [], errors: [{ code: 'timeoutProvider', taskUUID: '00000000-0000-4000-8000-000000000000' }] })],
  ])('keeps the job open on %s before the deadline', async (_name, answer) => {
    vi.stubGlobal('fetch', vi.fn(async () => answer()));
    const response = await stream(provider(), retrieve(JOB_DEADLINE_MS - 60_000));
    expect(response.statusCode).toBe(502);
    expect(parse(response.body).status).not.toBe('FAILED');
  });

  it('ends a job past the deadline without asking Runware, so an upstream that keeps failing cannot hold its payment channel', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => new Response('busy', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await stream(provider(), retrieve(JOB_DEADLINE_MS + 1));
    expect(parse(response.body)).toMatchObject({ status: 'FAILED', error: expect.stringContaining('60-minute deadline') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['still processing', { data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'processing' }] }],
    ['never queued', { data: [] }],
    ['finished only after the deadline', { data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/v.mp4' }] }],
  ])('ends a job %s past the deadline as FAILED', async (_name, answer) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => runware(answer)));
    const early = await stream(provider(), retrieve(JOB_DEADLINE_MS - 60_000));
    expect(early.statusCode === 200 && early.body.length > 0 ? parse(early.body).status : 'streamed').not.toBe('FAILED');
    const late = await stream(provider(), retrieve(JOB_DEADLINE_MS + 1));
    expect(late.statusCode).toBe(200);
    expect(parse(late.body)).toMatchObject({ status: 'FAILED', error: expect.stringContaining('60-minute deadline') });
  });

  it('streams the finished video without sending the seller key to the result URL', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => url === `${RUNWARE_DEFAULT_BASE_URL}/v1`
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/video.mp4', cost: 1.15 }] })
      : new Response(Buffer.from('mp4-bytes'), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '9' } }));
    vi.stubGlobal('fetch', fetchMock);
    const chunks: Uint8Array[] = [];
    const response = await stream(provider(), retrieve(), { onResponseChunk(chunk) { if (chunk.data.length > 0) chunks.push(chunk.data); } });
    expect(response.statusCode).toBe(200);
    expect(Buffer.concat(chunks).toString()).toBe('mp4-bytes');
    expect(fetchMock.mock.calls[0]![1]?.headers).toMatchObject({ authorization: 'Bearer seller-secret' });
    expect(fetchMock.mock.calls[1]![0]).toBe('https://vm.runware.ai/video.mp4');
    expect(JSON.stringify(fetchMock.mock.calls[1]![1]?.headers)).not.toContain('seller-secret');
    // A redirect could send the seller anywhere, plain HTTP included.
    expect(fetchMock.mock.calls[1]![1]?.redirect).toBe('error');
  });

  it('keeps a job open past its deadline while a retrieve admitted before it is still delivering the video, and while its charge settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const acceptedAt = Date.now() - JOB_DEADLINE_MS + 60_000;
    const retrieveJob = () => request('/fal/v1/video/retrieve', { model: SERVICE, request_id: jobRequestId(TASK, acceptedAt, SERVICE, KEY) }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
    let finish!: () => void;
    const video = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(4)); finish = () => controller.close(); } });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === `${RUNWARE_DEFAULT_BASE_URL}/v1`
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/video.mp4' }] })
      : new Response(video, { status: 200, headers: { 'content-type': 'video/mp4' } })));
    const p = provider();
    let started = false;
    const first = stream(p, retrieveJob(), { onResponseStart() { started = true; } });
    await vi.waitFor(() => expect(started).toBe(true));
    // The deadline passes while the video is still on its way.
    vi.spyOn(Date, 'now').mockReturnValue(acceptedAt + JOB_DEADLINE_MS + 1);
    expect(parse((await stream(p, retrieveJob())).body)).toEqual({ status: 'IN_PROGRESS' });
    finish();
    await first;
    // The seller charges the video after the retrieve returns, so the channel stays open a while longer.
    expect(parse((await stream(p, retrieveJob())).body)).toEqual({ status: 'IN_PROGRESS' });
    vi.advanceTimersByTime(60_000);
    expect(parse((await stream(p, retrieveJob())).body)).toMatchObject({ status: 'FAILED' });
  });

  it('keeps a job open when another poll reports it lost while a retrieve is still delivering the video', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let finish!: () => void;
    const video = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(4)); finish = () => controller.close(); } });
    let polls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url !== `${RUNWARE_DEFAULT_BASE_URL}/v1`) return new Response(video, { status: 200, headers: { 'content-type': 'video/mp4' } });
      // The first poll finds the video; a later one, from another client, gets Runware's "not found".
      return (polls += 1) === 1
        ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/video.mp4' }] })
        : runware({ data: [], errors: [{ code: 'taskNotFound', status: 'error', message: 'Task not found', taskUUID: TASK }] }, 400);
    }));
    const p = provider();
    let started = false;
    const first = stream(p, retrieve(), { onResponseStart() { started = true; } });
    await vi.waitFor(() => expect(started).toBe(true));
    expect(parse((await stream(p, retrieve())).body)).toEqual({ status: 'IN_PROGRESS' });
    finish();
    await first;
  });

  it('remembers a job it reported failed across a restart, in the seller\'s data directory', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dataDir = mkdtempSync(join(tmpdir(), 'runware-video-'));
    const fetchMock = vi.fn(async () => runware({ data: [], errors: [{ code: 'taskNotFound', status: 'error', message: 'Task not found', taskUUID: TASK }] }, 400));
    vi.stubGlobal('fetch', fetchMock);
    expect(parse((await stream(provider({ ANTSEED_DATA_DIR: dataDir }), retrieve())).body)).toMatchObject({ status: 'FAILED' });
    // A new seller process reads the record and never asks Runware about the job again.
    expect(parse((await stream(provider({ ANTSEED_DATA_DIR: dataDir }), retrieve())).body)).toEqual({ status: 'FAILED', error: 'Runware no longer has this job' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('keeps the failed jobs of every Runware provider that shares the data directory', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dataDir = mkdtempSync(join(tmpdir(), 'runware-video-'));
    const OTHER = '1c9e0d4f-7b63-4d2a-8e66-3a1d7c2b8b21';
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const [task] = JSON.parse(init!.body as string);
      return runware({ data: [], errors: [{ code: 'taskNotFound', status: 'error', message: 'Task not found', taskUUID: task.taskUUID }] }, 400);
    }));
    const retrieveTask = (taskUUID: string) => request('/fal/v1/video/retrieve', { model: SERVICE, request_id: jobRequestId(taskUUID, Date.now(), SERVICE, KEY) }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
    // Two providers, each failing its own job, each saving the file after the other loaded it.
    const first = provider({ ANTSEED_DATA_DIR: dataDir });
    const second = provider({ ANTSEED_DATA_DIR: dataDir });
    await stream(first, retrieveTask(TASK));
    await stream(second, retrieveTask(OTHER));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const restarted = provider({ ANTSEED_DATA_DIR: dataDir });
    for (const taskUUID of [TASK, OTHER]) expect(parse((await stream(restarted, retrieveTask(taskUUID))).body)).toMatchObject({ status: 'FAILED' });
    expect(fetchMock).not.toHaveBeenCalled();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('leaves a job open, not failed, when it can\'t save the failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A file where the data directory should be: nothing can be saved in it.
    const dir = mkdtempSync(join(tmpdir(), 'runware-video-'));
    const notADir = join(dir, 'file');
    writeFileSync(notADir, '');
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [], errors: [{ code: 'taskNotFound', status: 'error', message: 'Task not found', taskUUID: TASK }] }, 400)));
    const response = await stream(provider({ ANTSEED_DATA_DIR: notADir }), retrieve());
    expect(response.statusCode).toBe(502);
    expect(Buffer.from(response.body).toString()).not.toContain('FAILED');
    rmSync(dir, { recursive: true, force: true });
  });

  it('saves no upstream reason for a content-free seller, which keeps no request content', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('ANTSEED_CONTENT_FREE_LOGS', '1');
    const dataDir = mkdtempSync(join(tmpdir(), 'runware-video-'));
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [], errors: [{ code: 'contentModerated', status: 'error', message: 'The prompt "a secret plan" was refused', taskUUID: TASK }] }, 400)));
    // The buyer still gets Runware's reason; the record on disk does not.
    expect(parse((await stream(provider({ ANTSEED_DATA_DIR: dataDir }), retrieve())).body)).toEqual({ status: 'FAILED', error: 'The prompt "a secret plan" was refused' });
    const saved = readFileSync(join(dataDir, FAILED_JOBS_DIR, `${TASK}.json`), 'utf8');
    expect(saved).not.toContain('secret');
    expect(JSON.parse(saved).reason).toBe('Runware reports the job failed');
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('ends a job at its deadline even when nothing can be saved, since the deadline follows from the request ID', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), 'runware-video-'));
    const notADir = join(dir, 'file');
    writeFileSync(notADir, '');
    vi.stubGlobal('fetch', vi.fn());
    expect(parse((await stream(provider({ ANTSEED_DATA_DIR: notADir }), retrieve(JOB_DEADLINE_MS + 1))).body)).toMatchObject({ status: 'FAILED' });
    rmSync(dir, { recursive: true, force: true });
  });

  it('saves a deadline failure, so a seller clock set back afterwards can\'t reopen the job', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dataDir = mkdtempSync(join(tmpdir(), 'runware-video-'));
    const fetchMock = vi.fn(async () => runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/v.mp4' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const late = retrieve(JOB_DEADLINE_MS + 1);
    const p = provider({ ANTSEED_DATA_DIR: dataDir });
    expect(parse((await stream(p, late)).body)).toMatchObject({ status: 'FAILED', error: expect.stringContaining('deadline') });
    // The clock set back ten minutes puts the job before its deadline again; it stays failed, also after a restart.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - 10 * 60_000);
    for (const again of [p, provider({ ANTSEED_DATA_DIR: dataDir })]) {
      expect(parse((await stream(again, late)).body)).toMatchObject({ status: 'FAILED', error: expect.stringContaining('deadline') });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('serves a job only under the service that accepted it', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    // A job of the Seedance service, fetched under the Kling one.
    const crossed = request('/fal/v1/video/retrieve', { model: KLING, request_id: jobId() }, { 'x-antseed-service': KLING, 'x-antseed-video-download': 'video-stream-v1' });
    const response = await stream(provider(), crossed);
    expect(response.statusCode).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('polls nothing it might have failed while its saved record can\'t be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dataDir = mkdtempSync(join(tmpdir(), 'runware-video-'));
    mkdirSync(join(dataDir, FAILED_JOBS_DIR));
    writeFileSync(join(dataDir, FAILED_JOBS_DIR, `${TASK}.json`), '{ broken');
    const fetchMock = vi.fn(async () => runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/v.mp4' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const p = provider({ ANTSEED_DATA_DIR: dataDir });
    expect((await stream(p, retrieve())).statusCode).toBe(502);
    expect(fetchMock).not.toHaveBeenCalled();
    // Its deadline still ends the job, whose record then holds that failure.
    expect(parse((await stream(p, retrieve(JOB_DEADLINE_MS + 1))).body)).toMatchObject({ status: 'FAILED' });
    expect(JSON.parse(readFileSync(join(dataDir, FAILED_JOBS_DIR, `${TASK}.json`), 'utf8'))).toMatchObject({ reason: expect.stringContaining('deadline') });
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('delivers a job whose poll first met a task-scoped rate limit, which never ends it', async () => {
    let polls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url !== `${RUNWARE_DEFAULT_BASE_URL}/v1`) return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4' } });
      return (polls += 1) === 1
        ? runware({ data: [], errors: [{ code: 'tooManyRequests', message: 'Slow down.', taskUUID: TASK }] })
        : runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/video.mp4' }] });
    }));
    const p = provider();
    expect((await stream(p, retrieve())).statusCode).toBe(502);
    expect((await stream(p, retrieve())).statusCode).toBe(200);
  });

  it('removes failed jobs a day past their deadline when it starts', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'runware-video-'));
    const OLD = '1c9e0d4f-7b63-4d2a-8e66-3a1d7c2b8b21';
    const records = join(dataDir, FAILED_JOBS_DIR);
    mkdirSync(records);
    writeFileSync(join(records, `${TASK}.json`), JSON.stringify({ acceptedAt: Date.now() - JOB_DEADLINE_MS - 1, reason: 'past its deadline' }));
    writeFileSync(join(records, `${OLD}.json`), JSON.stringify({ acceptedAt: Date.now() - FAILED_JOB_RETENTION_MS - 1, reason: 'expired' }));
    provider({ ANTSEED_DATA_DIR: dataDir });
    expect(readdirSync(records)).toEqual([`${TASK}.json`]);
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('never delivers a job it reported failed, even when Runware later finds it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let polls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url !== `${RUNWARE_DEFAULT_BASE_URL}/v1`) return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4' } });
      return (polls += 1) === 1
        ? runware({ data: [], errors: [{ code: 'taskNotFound', status: 'error', message: 'Task not found', taskUUID: TASK }] }, 400)
        : runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/video.mp4' }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const p = provider();
    expect(parse((await stream(p, retrieve())).body)).toEqual({ status: 'FAILED', error: 'Runware no longer has this job' });
    // FAILED closed the job's payment channel: the next retrieve answers the same without asking Runware.
    expect(parse((await stream(p, retrieve())).body)).toEqual({ status: 'FAILED', error: 'Runware no longer has this job' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('releases a job at the deadline when the video it fetched was never sent', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const acceptedAt = Date.now() - JOB_DEADLINE_MS + 60_000;
    const retrieveJob = () => request('/fal/v1/video/retrieve', { model: SERVICE, request_id: jobRequestId(TASK, acceptedAt, SERVICE, KEY) }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
    // The result link answers with something other than a video, so the streamer refuses it before sending anything.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === `${RUNWARE_DEFAULT_BASE_URL}/v1`
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/video.mp4' }] })
      : new Response('<html>error</html>', { status: 200, headers: { 'content-type': 'text/html' } })));
    const p = provider();
    expect((await stream(p, retrieveJob())).statusCode).not.toBe(200);
    vi.spyOn(Date, 'now').mockReturnValue(acceptedAt + JOB_DEADLINE_MS + 1);
    expect(parse((await stream(p, retrieveJob())).body)).toMatchObject({ status: 'FAILED' });
  });

  it.each([404, 410])('keeps the job open when the result link answers %i, so the buyer polls for a fresh one', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === `${RUNWARE_DEFAULT_BASE_URL}/v1`
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/video.mp4' }] })
      : new Response('gone', { status })));
    const response = await stream(provider());
    expect(response.statusCode).toBe(502);
    expect(parse(response.body).error.code).toBe('video_download_unavailable');
  });

  it.each(['https://169.254.169.254/latest/meta-data', 'https://files.internal.example/v.mp4', 'https://runware.ai.example/v.mp4'])('never contacts a result host other than Runware\'s own, such as %s', async (videoURL) => {
    const fetchMock = vi.fn(async (url: string) => url === `${RUNWARE_DEFAULT_BASE_URL}/v1`
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL }] })
      : new Response(Buffer.from('mp4-bytes'), { status: 200, headers: { 'content-type': 'video/mp4' } }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await stream(provider());
    // A retryable error, not FAILED: the job's channel stays open, and its deadline still ends it.
    expect(response.statusCode).toBe(502);
    expect(Buffer.from(response.body).toString()).not.toContain('FAILED');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ends a job Runware reports failed even when two retrieves learn of it together', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    let polls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      polls += 1;
      await answered;
      return runware({ data: [], errors: [{ code: 'contentModerated', status: 'error', message: 'Content moderated', taskUUID: TASK }] }, 400);
    }));
    const p = provider();
    const both = [stream(p), stream(p)];
    await vi.waitFor(() => expect(polls).toBe(2));
    answer();
    const statuses = (await Promise.all(both)).map((response) => parse(response.body).status);
    expect(statuses).toContain('FAILED');
  });

  it('opens no result file while every download slot is taken', async () => {
    let release!: () => void;
    const holding = new Promise<void>((resolve) => { release = resolve; });
    const mediaFetches: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === `${RUNWARE_DEFAULT_BASE_URL}/v1`) return runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/v.mp4' }] });
      mediaFetches.push(url);
      await holding;
      return new Response(Buffer.from('mp4-bytes'), { status: 200, headers: { 'content-type': 'video/mp4' } });
    }));
    const p = provider({ ANTSEED_MAX_VIDEO_DOWNLOADS: '1' });
    const first = stream(p);
    await vi.waitFor(() => expect(mediaFetches).toHaveLength(1));
    const busy = await stream(p);
    expect(busy.statusCode).toBe(429);
    expect(parse(busy.body).error.code).toBe('video_download_busy');
    expect(mediaFetches).toHaveLength(1);
    release();
    await first;
  });

  it('enforces ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES and negotiates buyer x-antseed-video-max-bytes', async () => {
    expect(plugin.configSchema?.some(field => field.key === 'ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES')).toBe(true);
    expect(() => provider({ ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES: '0' })).toThrow('ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES');

    const bytes = 70 * 1024 * 1024;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === `${RUNWARE_DEFAULT_BASE_URL}/v1`
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.runware.ai/v.mp4' }] })
      : new Response(new ReadableStream<Uint8Array>({}), {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(bytes) },
        })));

    const p = provider({ ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES: String(100 * 1024 * 1024) });
    const legacy = await stream(p, retrieve());
    expect(legacy.statusCode).toBe(413);
    expect(parse(legacy.body)).toMatchObject({
      error: { code: 'video_too_large', bytes, max_bytes: 64 * 1024 * 1024, seller_max_bytes: 100 * 1024 * 1024 },
      retryable: false,
    });

    const capped = provider({ ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES: '100' });
    const reqWithHeader = request('/fal/v1/video/retrieve', { model: SERVICE, request_id: jobId() }, {
      'x-antseed-service': SERVICE,
      'x-antseed-video-download': 'video-stream-v1',
      'x-antseed-video-max-bytes': String(200 * 1024 * 1024),
    });
    const tooLarge = await stream(capped, reqWithHeader);
    expect(tooLarge.statusCode).toBe(413);
    expect(parse(tooLarge.body)).toMatchObject({
      error: { code: 'video_too_large', bytes, max_bytes: 100, seller_max_bytes: 100 },
      retryable: false,
    });
  });

  it('refuses a result that is not https', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [{ taskUUID: TASK, status: 'success', videoURL: 'http://vm.runware.ai/video.mp4' }] })));
    expect((await stream(provider())).statusCode).toBe(502);
  });

  it('requires a streaming download', async () => {
    const req = request('/fal/v1/video/retrieve', { model: SERVICE, request_id: jobId() }, { 'x-antseed-service': SERVICE });
    expect((await stream(provider(), req)).statusCode).toBe(400);
  });
});

describe('checkUpstreamAccount', () => {
  it('reads Runware\'s account error codes whatever the status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ errors: [{ code: 'invalidApiKey', message: 'Invalid API key.' }] }, 400)));
    expect(await provider().checkUpstreamAccount!()).toMatchObject({ status: 'unavailable' });
    vi.stubGlobal('fetch', vi.fn(async () => runware({ errors: [{ code: 'insufficientCredits', message: 'Top up.' }] }, 400)));
    expect(await provider().checkUpstreamAccount!()).toMatchObject({ status: 'unavailable', outOfCredit: true });
  });

  const account = (balance: unknown) => vi.fn(async () => runware({ data: [{ taskType: 'accountManagement', operation: 'getDetails', balance }] }));

  it('reads the balance with a free account call', async () => {
    const fetchMock = account(12.5);
    vi.stubGlobal('fetch', fetchMock);
    expect(await provider().checkUpstreamAccount!()).toEqual({ status: 'available', balanceUsd: 12.5 });
    expect(sentTasks(fetchMock)[0]).toMatchObject({ taskType: 'accountManagement', operation: 'getDetails' });
  });

  it('reports a balance at or below the minimum as out of credit', async () => {
    vi.stubGlobal('fetch', account(0));
    expect(await provider().checkUpstreamAccount!()).toMatchObject({ status: 'unavailable', outOfCredit: true });
    vi.stubGlobal('fetch', account(4));
    expect(await provider({ RUNWARE_VIDEO_MIN_BALANCE_USD: '5' }).checkUpstreamAccount!()).toMatchObject({ status: 'unavailable', outOfCredit: true });
  });

  it('reports a rejected key as unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ errors: [{ code: 'invalidApiKey' }] }, 401)));
    expect(await provider().checkUpstreamAccount!()).toMatchObject({ status: 'unavailable' });
    vi.stubGlobal('fetch', vi.fn(async () => runware({ errors: [{ code: 'invalidApiKey', message: 'Invalid API key.' }] }, 403)));
    expect(await provider().checkUpstreamAccount!()).toMatchObject({ status: 'unavailable' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })));
    expect(await provider().checkUpstreamAccount!()).toMatchObject({ status: 'unavailable' });
    // Read by its status alone: a body that breaks off after the 401 leaves the check no less clear.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(brokenBody(), { status: 401 })));
    expect(await provider().checkUpstreamAccount!()).toMatchObject({ status: 'unavailable' });
  });

  it('counts a bare 403, which an edge in front of Runware may answer, as unclear', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>forbidden</html>', { status: 403 })));
    expect(await provider().checkUpstreamAccount!()).toMatchObject({ status: 'unknown' });
  });

  it('never counts an unclear answer against the seller', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    expect((await provider().checkUpstreamAccount!()).status).toBe('unknown');
    vi.stubGlobal('fetch', account(undefined));
    expect((await provider().checkUpstreamAccount!()).status).toBe('unknown');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    expect((await provider().checkUpstreamAccount!()).status).toBe('unknown');
  });
});
