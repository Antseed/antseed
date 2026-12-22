import { afterEach, describe, expect, it, vi, onTestFinished } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Provider, ProviderStreamCallbacks, SerializedHttpRequest } from '@antseed/node';
import plugin, { VENICE_MAX_BODY_BYTES, veniceAcceptsEndFrame, isVeniceEditModel, veniceEditCapabilities, veniceInputParameters, veniceReferenceImages, terminalRetrieveFailure, unannouncedVideoOption, withAnnouncedVideoOptions } from './index.js';

afterEach(() => vi.unstubAllGlobals());

const config = {
  VENICE_VIDEO_API_KEY: 'seller-secret',
  ANTSEED_ALLOWED_SERVICES: 'wan-2.5',
  ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ 'wan-2.5': { 'venice-video': { version: 1, components: [{ unit: 'video_generations', priceUsd: 0.1 }] } } }),
};
const json = (body: object) => Buffer.from(JSON.stringify(body));

/** Inline MP4 source whose video track plays `ms` milliseconds. */
const sourceMp4 = (ms: number) => {
  const box = (type: string, ...children: Buffer[]) => {
    const head = Buffer.alloc(8);
    head.write(type, 4, 'latin1');
    const out = Buffer.concat([head, ...children]);
    out.writeUInt32BE(out.length);
    return out;
  };
  const u32 = (...values: number[]) => Buffer.concat(values.map(value => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; }));
  // mvhd and mdhd: version/flags, times, timescale 1000, duration. One sample of `ms`.
  const header = u32(0, 0, 0, 1000, ms);
  const mp4 = Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\0\0isom', 'latin1')),
    box('moov', box('mvhd', header), box('trak', box('mdia', box('mdhd', header), box('hdlr', u32(0, 0), Buffer.from('vide'), u32(0, 0, 0), Buffer.alloc(1)),
      box('minf', box('stbl', box('stts', u32(0, 1, 1, ms)), box('stsz', u32(0, 0, 1))))))),
    box('mdat', Buffer.alloc(64)),
  ]);
  return `data:video/mp4;base64,${mp4.toString('base64')}`;
};
const request = (path: string, body: object, headers: Record<string, string> = {}): SerializedHttpRequest => ({
  requestId: 'r', method: 'POST', path, headers: { 'content-type': 'application/json', ...headers }, body: json(body),
});
const retrieve = (body: object = { model: 'other', queue_id: 'queue-1', delete_media_on_completion: true }) =>
  request('/api/v1/video/retrieve', body, { 'x-antseed-service': 'wan-2.5', 'x-antseed-video-download': 'video-stream-v1' });
const stream = (provider: Provider, req = retrieve(), callbacks: Partial<ProviderStreamCallbacks> = {}) =>
  provider.handleRequestStream!(req, { signal: new AbortController().signal, onResponseStart() {}, onResponseChunk() {}, ...callbacks });

it('advertises Venice video services and requires seller configuration', () => {
  expect(plugin.name).toBe('venice-video');
  expect(() => plugin.createProvider({ ...config, VENICE_VIDEO_API_KEY: ' ' })).toThrow('VENICE_VIDEO_API_KEY');
  expect(() => plugin.createProvider({ ...config, ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: '{}' })).toThrow('Missing venice-video unit pricing');
  const provider = plugin.createProvider(config) as Provider;
  expect(provider.serviceApiProtocols).toEqual({ 'wan-2.5': ['venice-video'] });
  expect(provider.serviceCapabilities?.['wan-2.5']).toMatchObject({ outputs: ['video'] });
});

const veniceModel = (id: string, constraints: Record<string, unknown>) => ({ id, model_spec: { constraints } });

it('derives each model\'s queue fields from Venice constraints and the announced frames', () => {
  const imageToVideo = veniceModel('seedance', { model_type: 'image-to-video', resolutions: ['720p'], aspect_ratios: [], audio_configurable: true });
  expect(veniceInputParameters(imageToVideo)).toEqual(['audio', 'duration', 'image_url', 'prompt', 'resolution']);
  expect(veniceInputParameters(imageToVideo, ['first_frame', 'last_frame'])).toEqual(['audio', 'duration', 'end_image_url', 'image_url', 'prompt', 'resolution']);
  expect(veniceInputParameters(veniceModel('wan', { model_type: 'text-to-video', resolutions: ['720p'], aspect_ratios: ['16:9'], audio_configurable: false }), []))
    .toEqual(['aspect_ratio', 'duration', 'prompt', 'resolution']);
  expect(veniceInputParameters(undefined)).toBeNull();
});

it('announces audio_url for models that take an audio input, following the announced inputs', () => {
  const lipSync = veniceModel('seedance-2-5-reference-to-video-basic', {
    model_type: 'image-to-video', resolutions: ['1080p', '720p'], aspect_ratios: ['16:9'], audio_configurable: true, audio_input: true,
  });
  // Inputs not announced: Venice's audio_input decides.
  expect(veniceInputParameters(lipSync)).toEqual(['aspect_ratio', 'audio', 'audio_url', 'duration', 'image_url', 'prompt', 'resolution']);
  // Announced inputs are the complete list: audio only when listed.
  expect(veniceInputParameters(lipSync, ['first_frame', 'reference_image', 'audio']))
    .toEqual(['aspect_ratio', 'audio', 'audio_url', 'duration', 'image_url', 'prompt', 'reference_audio_urls', 'reference_image_urls', 'resolution']);
  // Reference audio only next to reference images or videos; a reference video input adds reference_video_urls.
  expect(veniceInputParameters(lipSync, ['reference_video', 'audio']))
    .toEqual(['aspect_ratio', 'audio', 'audio_url', 'duration', 'prompt', 'reference_audio_urls', 'reference_video_urls', 'resolution']);
  expect(veniceInputParameters(lipSync, ['first_frame', 'audio'])).toEqual(['aspect_ratio', 'audio', 'audio_url', 'duration', 'image_url', 'prompt', 'resolution']);
  expect(veniceInputParameters(lipSync, ['first_frame'])).toEqual(['aspect_ratio', 'audio', 'duration', 'image_url', 'prompt', 'resolution']);
  const silent = veniceModel('kling', { model_type: 'image-to-video', resolutions: ['720p'], aspect_ratios: [], audio_input: false });
  expect(veniceInputParameters(silent)).toEqual(['duration', 'image_url', 'prompt', 'resolution']);
});

it('relays the audio_url of a lip-synced video create to Venice unchanged', async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ model: 'wan-2.5', queue_id: 'queue-9' }));
  vi.stubGlobal('fetch', fetchMock);
  const provider = plugin.createProvider(config) as Provider;
  const body = { model: 'wan-2.5', prompt: 'she says hello', duration: '5s', image_url: 'https://example.com/face.png', audio_url: 'https://example.com/hello.mp3' };
  const response = await provider.handleRequest(request('/api/v1/video/queue', body));
  expect(response.statusCode).toBe(200);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe('https://api.venice.ai/api/v1/video/queue');
  expect(JSON.parse(Buffer.from(init.body as Uint8Array).toString())).toEqual(body);
});

it('announces queue fields from the Venice model list and keeps configured ones', async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: [
    veniceModel('wan-2.5', { model_type: 'image-to-video', resolutions: ['720p'], aspect_ratios: [], audio_configurable: false }),
  ] }));
  vi.stubGlobal('fetch', fetchMock);
  const provider = plugin.createProvider({ ...config, ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({ 'wan-2.5': { video: { inputs: ['first_frame', 'last_frame'] } } }) }) as Provider;
  await provider.init!();
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toBe('https://api.venice.ai/api/v1/models?type=video');
  expect(init).toMatchObject({ redirect: 'error', headers: { authorization: 'Bearer seller-secret' } });
  expect(provider.serviceCapabilities?.['wan-2.5']?.supportedParameters).toEqual(['duration', 'end_image_url', 'image_url', 'prompt', 'resolution']);

  fetchMock.mockClear();
  const configured = plugin.createProvider({ ...config, ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({ 'wan-2.5': { supportedParameters: ['prompt'] } }) }) as Provider;
  await configured.init!();
  // The free model list is still read (video-to-video rules come from it), but no model is probed.
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://api.venice.ai/api/v1/models?type=video']);
  expect(configured.serviceCapabilities?.['wan-2.5']?.supportedParameters).toEqual(['prompt']);
});

const invalid = (details: Record<string, unknown>) => Response.json({ error: 'Invalid request parameters', details: { _errors: [], duration: { _errors: ['Invalid enum value'] }, ...details } }, { status: 400 });

it('asks Venice for free whether a model takes a last frame', async () => {
  const fetchMock = vi.fn().mockResolvedValue(invalid({}));
  vi.stubGlobal('fetch', fetchMock);
  expect(await veniceAcceptsEndFrame('https://api.venice.ai', 'seller-secret', 'seedance')).toBe(true);
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toBe('https://api.venice.ai/api/v1/video/queue');
  expect(JSON.parse(init.body)).toMatchObject({ model: 'seedance', prompt: '', duration: '999s' });

  fetchMock.mockResolvedValue(invalid({ end_image_url: { _errors: ['This model does not support end_image_url'] } }));
  expect(await veniceAcceptsEndFrame('https://api.venice.ai', 'k', 'wan-2.6')).toBe(false);
  fetchMock.mockResolvedValue(Response.json({ queue_id: 'started' }));
  expect(await veniceAcceptsEndFrame('https://api.venice.ai', 'k', 'm')).toBeNull();
  fetchMock.mockResolvedValue(Response.json({ error: 'Invalid request parameters', details: { prompt: { _errors: ['required'] } } }, { status: 400 }));
  expect(await veniceAcceptsEndFrame('https://api.venice.ai', 'k', 'm')).toBeNull();
  fetchMock.mockResolvedValue(Response.json({ error: 'Too many requests' }, { status: 429 }));
  expect(await veniceAcceptsEndFrame('https://api.venice.ai', 'k', 'm')).toBeNull();
});

it('announces end_image_url for image-to-video models Venice says take a last frame, unless frames are configured', async () => {
  const models = Response.json({ data: [veniceModel('wan-2.5', { model_type: 'image-to-video', resolutions: [], aspect_ratios: [], audio_configurable: false })] });
  const fetchMock = vi.fn().mockResolvedValueOnce(models.clone()).mockResolvedValueOnce(invalid({}));
  vi.stubGlobal('fetch', fetchMock);
  const provider = plugin.createProvider(config) as Provider;
  await provider.init!();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(provider.serviceCapabilities?.['wan-2.5']?.supportedParameters).toEqual(['duration', 'end_image_url', 'image_url', 'prompt']);

  fetchMock.mockReset().mockResolvedValueOnce(models.clone()).mockResolvedValueOnce(invalid({ end_image_url: { _errors: ['This model does not support end_image_url'] } }));
  const firstOnly = plugin.createProvider(config) as Provider;
  await firstOnly.init!();
  expect(firstOnly.serviceCapabilities?.['wan-2.5']?.supportedParameters).toEqual(['duration', 'image_url', 'prompt']);

  fetchMock.mockReset().mockResolvedValueOnce(models.clone());
  const configured = plugin.createProvider({ ...config, ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({ 'wan-2.5': { video: { inputs: ['first_frame'] } } }) }) as Provider;
  await configured.init!();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(configured.serviceCapabilities?.['wan-2.5']?.supportedParameters).toEqual(['duration', 'image_url', 'prompt']);
});

it('starts without queue fields when the Venice model list is unavailable or lacks the model', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  const offline = plugin.createProvider(config) as Provider;
  await offline.init!();
  expect(offline.serviceCapabilities?.['wan-2.5']).toEqual({ outputs: ['video'] });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: [] })));
  const missing = plugin.createProvider(config) as Provider;
  await missing.init!();
  expect(missing.serviceCapabilities?.['wan-2.5']).toEqual({ outputs: ['video'] });
});

it('relays queue bodies without the Antseed service field, with seller auth and without Antseed headers', async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ model: 'wan-2.5', queue_id: 'queue-1' }));
  vi.stubGlobal('fetch', fetchMock);
  const fields = { model: 'wan-2.5', prompt: 'cat', image_url: 'data:image/png;base64,aW1hZ2U=' };
  const body = Buffer.from(JSON.stringify({ ...fields, service: 'wan-2.5' }));
  const response = await (plugin.createProvider(config) as Provider).handleRequest({
    ...request('/api/v1/video/queue?api_key=buyer', {}, { authorization: 'buyer-key', 'x-antseed-buyer-peer-id': 'buyer' }), body,
  });
  expect(response.statusCode).toBe(200);
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toBe('https://api.venice.ai/api/v1/video/queue');
  expect(init.headers).toMatchObject({ authorization: 'Bearer seller-secret' });
  expect(Object.keys(init.headers).some(key => key.startsWith('x-antseed-'))).toBe(false);
  expect(JSON.parse(Buffer.from(init.body).toString())).toEqual(fields);
});

describe('announced aspect ratios and audio', () => {
  // Venice prices Seedance by aspect ratio and Veo by audio, at the same resolution and duration.
  const SEEDANCE = veniceModel('wan-2.5', { model_type: 'text-to-video', aspect_ratios: ['21:9', '16:9', '1:1'], resolutions: ['480p'], durations: ['4s'], audio_configurable: true });
  const announced = (video: object) => ({
    ...config,
    ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({ 'wan-2.5': { video } }),
  });
  const ready = async (video: object) => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) =>
      String(url).endsWith('/api/v1/models?type=video') ? Response.json({ data: [SEEDANCE] }) : Response.json({ model: 'wan-2.5', queue_id: 'queue-1' }));
    vi.stubGlobal('fetch', fetchMock);
    const provider = plugin.createProvider(announced(video)) as Provider;
    await provider.init!();
    return { provider, fetchMock };
  };
  const create = (body: object) => request('/api/v1/video/queue', { model: 'wan-2.5', prompt: 'cat', duration: '4s', ...body });
  const sent = (fetchMock: ReturnType<typeof vi.fn>) => JSON.parse(Buffer.from(fetchMock.mock.calls.at(-1)![1].body).toString());

  it('names the option a create asks for that the seller did not announce', () => {
    const video = { aspectRatios: ['16:9', '9:16'], audio: true };
    expect(unannouncedVideoOption(video, { aspect_ratio: '16:9', audio: true })).toBeNull();
    expect(unannouncedVideoOption(video, {})).toBeNull();
    expect(unannouncedVideoOption(video, { aspect_ratio: '21:9' })).toBe('aspect_ratio must be one of: 16:9, 9:16');
    expect(unannouncedVideoOption(video, { aspect_ratio: 16 })).toBe('aspect_ratio must be one of: 16:9, 9:16');
    // A service that makes audio may be asked for silence: its price can match `audio`.
    expect(unannouncedVideoOption(video, { audio: false })).toBeNull();
    expect(unannouncedVideoOption({ audio: false }, { audio: true })).toContain('silent');
    expect(unannouncedVideoOption(undefined, { aspect_ratio: '21:9', audio: false })).toBeNull();
  });

  it('fills an omitted option with the announced one', () => {
    expect(withAnnouncedVideoOptions({ aspectRatios: ['16:9', '9:16'] }, { prompt: 'cat' }, true)).toEqual({ prompt: 'cat', aspect_ratio: '16:9' });
    expect(withAnnouncedVideoOptions({ aspectRatios: ['16:9'] }, { aspect_ratio: '16:9' }, true)).toBeNull();
    expect(withAnnouncedVideoOptions({ audio: false }, { prompt: 'cat' }, true)).toEqual({ prompt: 'cat', audio: false });
    // Venice rejects `audio` for a model whose audio can't be turned off.
    expect(withAnnouncedVideoOptions({ audio: false }, { prompt: 'cat' }, false)).toBeNull();
    expect(withAnnouncedVideoOptions({ audio: true }, { prompt: 'cat' }, true)).toBeNull();
    expect(withAnnouncedVideoOptions(undefined, { prompt: 'cat' }, true)).toBeNull();
  });

  it('refuses an unannounced aspect ratio or audio setting before payment and before calling Venice', async () => {
    const { provider, fetchMock } = await ready({ aspectRatios: ['16:9'], audio: false });
    const calls = fetchMock.mock.calls.length;
    expect(provider.checkRequest!(create({ aspect_ratio: '21:9' })))
      .toEqual({ statusCode: 422, code: 'unsupported_video_option', message: 'aspect_ratio must be one of: 16:9' });
    expect(provider.checkRequest!(create({ audio: true }))).toMatchObject({ statusCode: 422, code: 'unsupported_video_option' });
    expect(provider.checkRequest!(create({ aspect_ratio: '16:9', audio: false }))).toBeNull();
    const response = await provider.handleRequest(create({ aspect_ratio: '1:1' }));
    expect(response.statusCode).toBe(422);
    expect(JSON.parse(Buffer.from(response.body).toString()).error).toMatchObject({ code: 'unsupported_video_option' });
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it('sends Venice the announced aspect ratio and silence when the create omits them', async () => {
    const { provider, fetchMock } = await ready({ aspectRatios: ['16:9', '9:16'], audio: false });
    expect((await provider.handleRequest(create({}))).statusCode).toBe(200);
    expect(sent(fetchMock)).toEqual({ model: 'wan-2.5', prompt: 'cat', duration: '4s', aspect_ratio: '16:9', audio: false });
    expect((await provider.handleRequest(create({ aspect_ratio: '9:16', audio: false }))).statusCode).toBe(200);
    expect(sent(fetchMock)).toEqual({ model: 'wan-2.5', prompt: 'cat', duration: '4s', aspect_ratio: '9:16', audio: false });
  });

  it('refuses an omitted audio on a silent service while Venice\'s model details are unknown', async () => {
    expect(unannouncedVideoOption({ audio: false }, {})).toBe('This service generates silent video: send audio: false');
    expect(unannouncedVideoOption({ audio: false }, {}, true)).toBeNull();
    expect(unannouncedVideoOption({ audio: false }, {}, false)).toBeNull();
    for (const models of [vi.fn().mockRejectedValue(new Error('offline')), vi.fn().mockResolvedValue(Response.json({ data: [] }))]) {
      vi.stubGlobal('fetch', models);
      const provider = plugin.createProvider(announced({ audio: false })) as Provider;
      await provider.init!();
      expect(provider.checkRequest!(create({}))).toMatchObject({ statusCode: 422, code: 'unsupported_video_option' });
      const fetchMock = vi.fn().mockResolvedValue(Response.json({ model: 'wan-2.5', queue_id: 'queue-1' }));
      vi.stubGlobal('fetch', fetchMock);
      expect((await provider.handleRequest(create({}))).statusCode).toBe(422);
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await provider.handleRequest(create({ audio: false }))).statusCode).toBe(200);
      expect(sent(fetchMock)).toMatchObject({ audio: false });
    }
  });

  it('relays a create unchanged when the seller announced neither option', async () => {
    const { provider, fetchMock } = await ready({ resolutions: ['480p'] });
    expect((await provider.handleRequest(create({ aspect_ratio: '21:9', audio: false }))).statusCode).toBe(200);
    expect(sent(fetchMock)).toEqual({ model: 'wan-2.5', prompt: 'cat', duration: '4s', aspect_ratio: '21:9', audio: false });
  });
});

it('rejects unsupported endpoints, services, and non-streamed retrieves before calling Venice', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const provider = plugin.createProvider(config) as Provider;
  expect((await provider.handleRequest(request('/api/v1/video/complete', { model: 'wan-2.5', queue_id: 'queue-1' }))).statusCode).toBe(400);
  expect((await provider.handleRequest(request('/api/v1/video/queue', { model: 'other', prompt: 'cat' }))).statusCode).toBe(400);
  expect((await provider.handleRequest(retrieve())).statusCode).toBe(400);
  expect((await stream(provider, retrieve({ model: 'wan-2.5' }))).statusCode).toBe(400);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('rebuilds retrieve requests and returns Venice JSON status', async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ status: 'PROCESSING' }));
  vi.stubGlobal('fetch', fetchMock);
  const response = await stream(plugin.createProvider(config) as Provider);
  expect(JSON.parse(Buffer.from(response.body).toString())).toEqual({ status: 'PROCESSING' });
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toBe('https://api.venice.ai/api/v1/video/retrieve');
  expect(init).toMatchObject({ redirect: 'error', headers: { authorization: 'Bearer seller-secret' } });
  expect(JSON.parse(Buffer.from(init.body).toString())).toEqual({ model: 'wan-2.5', queue_id: 'queue-1', delete_media_on_completion: true });
});

it('streams finished MP4s in bounded chunks', async () => {
  const bytes = new Uint8Array(3 * 1024 * 1024 + 17).fill(7);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(bytes, { headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length) } })));
  let received = 0;
  let headers: Record<string, string> | undefined;
  const response = await stream(plugin.createProvider(config) as Provider, retrieve(), {
    onResponseStart(start) { headers = start.headers; },
    onResponseChunk(chunk) { expect(chunk.data.length).toBeLessThanOrEqual(65536); received += chunk.data.length; },
  });
  expect(response.statusCode).toBe(200);
  expect(headers).toMatchObject({ 'content-type': 'video/mp4', 'x-antseed-video-download': 'video-stream-v1' });
  expect(received).toBe(bytes.length);
});

it('keeps private-model download URLs on the seller and streams the file on retrieve', async () => {
  const bytes = new Uint8Array(70_000).fill(5);
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ model: 'wan-2.5', queue_id: 'queue-1', download_url: 'https://files.venice.ai/v/queue-1?sig=abc' }))
    .mockResolvedValueOnce(Response.json({ status: 'COMPLETED', average_execution_time: 1, execution_duration: 1 }))
    .mockResolvedValueOnce(new Response(bytes, { headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length) } }));
  vi.stubGlobal('fetch', fetchMock);
  const provider = plugin.createProvider(config) as Provider;

  const created = await provider.handleRequest(request('/api/v1/video/queue', { model: 'wan-2.5', prompt: 'cat' }));
  expect(JSON.parse(Buffer.from(created.body).toString())).toEqual({ model: 'wan-2.5', queue_id: 'queue-1' });

  let received = 0;
  const response = await stream(provider, retrieve(), { onResponseChunk(chunk) { received += chunk.data.length; } });
  expect(response.headers).toMatchObject({ 'content-type': 'video/mp4' });
  expect(received).toBe(bytes.length);
  const [url, init] = fetchMock.mock.calls[2]!;
  expect(url).toBe('https://files.venice.ai/v/queue-1?sig=abc');
  expect(init.headers).not.toHaveProperty('authorization');
});

it('opens no private-model file while every download slot is taken', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // The first retrieve streams an MP4 that holds the only slot until released.
  const held = new ReadableStream<Uint8Array>({ async pull(controller) { await gate; controller.enqueue(new Uint8Array(10)); controller.close(); } });
  const signedFetches: string[] = [];
  let retrieves = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('https://files.venice.ai/')) {
      signedFetches.push(url);
      return new Response(new Uint8Array(10), { headers: { 'content-type': 'video/mp4' } });
    }
    if (url.endsWith('/video/queue')) return Response.json({ model: 'wan-2.5', queue_id: 'queue-1', download_url: 'https://files.venice.ai/v/queue-1?sig=abc' });
    retrieves += 1;
    return retrieves === 1 ? new Response(held, { headers: { 'content-type': 'video/mp4' } }) : Response.json({ status: 'COMPLETED' });
  }));
  const provider = plugin.createProvider({ ...config, ANTSEED_MAX_VIDEO_DOWNLOADS: '1' }) as Provider;
  await provider.handleRequest(request('/api/v1/video/queue', { model: 'wan-2.5', prompt: 'cat' }));
  const first = stream(provider, retrieve({ model: 'other', queue_id: 'queue-0' }));
  await vi.waitFor(() => expect(retrieves).toBe(1));
  const busy = await stream(provider);
  expect(busy.statusCode).toBe(429);
  expect(signedFetches).toEqual([]);
  release();
  await first;
});

it('claims a download slot before calling Venice with delete_media_on_completion=true, while still allowing non-deleting status polls', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const held = new ReadableStream<Uint8Array>({ async pull(controller) { await gate; controller.enqueue(new Uint8Array(10)); controller.close(); } });
  const veniceCalls: Array<{ queue_id?: string; delete_media_on_completion?: boolean }> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(Buffer.from(init?.body as Uint8Array).toString()) as { queue_id?: string; delete_media_on_completion?: boolean };
    veniceCalls.push(body);
    if (body.queue_id === 'queue-0') return new Response(held, { headers: { 'content-type': 'video/mp4' } });
    if (body.queue_id === 'queue-done') return new Response(new Uint8Array(12).fill(9), { headers: { 'content-type': 'video/mp4', 'content-length': '12' } });
    return Response.json({ status: 'PROCESSING' });
  }));
  const provider = plugin.createProvider({ ...config, ANTSEED_MAX_VIDEO_DOWNLOADS: '1' }) as Provider;
  let started = false;
  const first = stream(provider, retrieve({ model: 'wan-2.5', queue_id: 'queue-0' }), { onResponseStart() { started = true; } });
  await vi.waitFor(() => expect(started).toBe(true));

  // A retrieve with delete_media_on_completion=true must not call Venice while all slots are busy.
  const busyDelete = await stream(provider, retrieve({ model: 'wan-2.5', queue_id: 'queue-delete', delete_media_on_completion: true }));
  expect(busyDelete.statusCode).toBe(429);
  expect(JSON.parse(Buffer.from(busyDelete.body).toString()).error.code).toBe('video_download_busy');
  expect(veniceCalls).toHaveLength(1);

  // A status poll without delete_media_on_completion=true can still check status while slots are busy.
  const status = await stream(provider, retrieve({ model: 'wan-2.5', queue_id: 'queue-poll' }));
  expect(status.statusCode).toBe(200);
  expect(JSON.parse(Buffer.from(status.body).toString())).toEqual({ status: 'PROCESSING' });
  expect(veniceCalls).toHaveLength(2);

  release();
  await first;

  // Once a slot is free, delete_media_on_completion=true returns JSON status (and releases its slot)
  // and streams binary video/mp4 cleanly.
  const freeStatus = await stream(provider, retrieve({ model: 'wan-2.5', queue_id: 'queue-delete', delete_media_on_completion: true }));
  expect(freeStatus.statusCode).toBe(200);
  expect(JSON.parse(Buffer.from(freeStatus.body).toString())).toEqual({ status: 'PROCESSING' });
  expect(veniceCalls.at(-1)).toEqual({ model: 'wan-2.5', queue_id: 'queue-delete', delete_media_on_completion: true });

  let received = 0;
  const freeVideo = await stream(provider, retrieve({ model: 'wan-2.5', queue_id: 'queue-done', delete_media_on_completion: true }), {
    onResponseChunk(chunk) { received += chunk.data.length; },
  });
  expect(freeVideo.statusCode).toBe(200);
  expect(freeVideo.headers['content-type']).toBe('video/mp4');
  expect(received).toBe(12);
  expect(veniceCalls.at(-1)).toEqual({ model: 'wan-2.5', queue_id: 'queue-done', delete_media_on_completion: true });
});

it('enforces ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES and negotiates buyer x-antseed-video-max-bytes', async () => {
  expect(plugin.configSchema?.some(field => field.key === 'ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES')).toBe(true);
  expect(() => plugin.createProvider({ ...config, ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES: '0' })).toThrow('ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES');

  const bytes = 70 * 1024 * 1024;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream<Uint8Array>({}), {
    status: 200,
    headers: { 'content-type': 'video/mp4', 'content-length': String(bytes) },
  })));
  const provider = plugin.createProvider({ ...config, ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES: String(100 * 1024 * 1024) }) as Provider;

  // Legacy buyer (no header) is capped at 64 MiB.
  const legacy = await stream(provider, retrieve({ model: 'wan-2.5', queue_id: 'q1' }));
  expect(legacy.statusCode).toBe(413);
  expect(JSON.parse(Buffer.from(legacy.body).toString())).toMatchObject({
    error: { code: 'video_too_large', bytes, max_bytes: 64 * 1024 * 1024, seller_max_bytes: 100 * 1024 * 1024 },
    retryable: false,
  });

  // File larger than seller cap reports seller_max_bytes < bytes.
  const sellerTooSmall = plugin.createProvider({ ...config, ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES: '100' }) as Provider;
  const reqWithHeader = request('/api/v1/video/retrieve', { model: 'wan-2.5', queue_id: 'q2' }, {
    'x-antseed-service': 'wan-2.5',
    'x-antseed-video-download': 'video-stream-v1',
    'x-antseed-video-max-bytes': String(200 * 1024 * 1024),
  });
  const tooLarge = await stream(sellerTooSmall, reqWithHeader);
  expect(tooLarge.statusCode).toBe(413);
  expect(JSON.parse(Buffer.from(tooLarge.body).toString())).toMatchObject({
    error: { code: 'video_too_large', bytes, max_bytes: 100, seller_max_bytes: 100 },
    retryable: false,
  });
});

it('keeps private-model download URLs across a seller restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'venice-video-'));
  try {
    const bytes = new Uint8Array(1_000).fill(5);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ model: 'wan-2.5', queue_id: 'queue-1', download_url: 'https://files.venice.ai/v/queue-1?sig=abc' }))
      .mockResolvedValueOnce(Response.json({ status: 'COMPLETED' }))
      .mockResolvedValueOnce(new Response(bytes, { headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length) } }));
    vi.stubGlobal('fetch', fetchMock);
    await (plugin.createProvider({ ...config, ANTSEED_DATA_DIR: dataDir }) as Provider)
      .handleRequest(request('/api/v1/video/queue', { model: 'wan-2.5', prompt: 'cat' }));

    const restarted = plugin.createProvider({ ...config, ANTSEED_DATA_DIR: dataDir }) as Provider;
    const response = await stream(restarted);

    expect(response.headers).toMatchObject({ 'content-type': 'video/mp4' });
    expect(fetchMock.mock.calls[2]![0]).toBe('https://files.venice.ai/v/queue-1?sig=abc');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

describe('checkServiceHealth and checkUpstreamAccount', () => {
  const twoModels = { ...config, ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({
    'wan-2.5': { 'venice-video': { version: 1, components: [{ unit: 'video_generations', priceUsd: 0.1 }] } },
    'kling-2': { 'venice-video': { version: 1, components: [{ unit: 'video_generations', priceUsd: 0.1 }] } },
  }), ANTSEED_ALLOWED_SERVICES: 'wan-2.5,kling-2' };
  const account = (data: object, status = 200) => Response.json({ data }, { status });
  const models = (ids: string[]) => Response.json({ data: ids.map(id => ({ id, model_spec: { offline: false } })) });
  const mockVenice = (accountResponse: Response | Error, modelsResponse: Response | Error = models(['wan-2.5', 'kling-2'])) => {
    const fetchMock = vi.fn(async (url: string) => {
      const response = url.includes('/api_keys/rate_limits') ? accountResponse : modelsResponse;
      if (response instanceof Error) throw response;
      return response;
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const provider = (cfg: Record<string, string> = twoModels) => plugin.createProvider(cfg) as Provider;
  const check = (cfg?: Record<string, string>) => provider(cfg).checkServiceHealth!(['wan-2.5', 'kling-2']);
  const checkAccount = (cfg?: Record<string, string>) => provider(cfg).checkUpstreamAccount!();
  const funded = { accessPermitted: true, balances: { USD: 3, DIEM: 1.5, BUNDLED_CREDITS: 0 } };

  it('reads the key and total balance from the free account endpoint', async () => {
    const fetchMock = mockVenice(account(funded));
    expect(await checkAccount()).toEqual({ status: 'available', balanceUsd: 4.5 });
    const [accountUrl, accountInit] = fetchMock.mock.calls[0]!;
    expect(accountUrl).toBe('https://api.venice.ai/api/v1/api_keys/rate_limits');
    expect(accountInit).toMatchObject({ headers: { authorization: 'Bearer seller-secret' } });
    expect(accountInit?.method).toBeUndefined();
  });

  it('reports an empty balance or one at the configured minimum as unavailable', async () => {
    mockVenice(account({ accessPermitted: true, balances: { USD: 0, DIEM: 0 } }));
    expect(await checkAccount()).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('$0.00') });
    mockVenice(account(funded));
    expect(await checkAccount({ ...twoModels, VENICE_VIDEO_MIN_BALANCE_USD: '5' })).toMatchObject({ status: 'unavailable' });
    expect(() => plugin.createProvider({ ...twoModels, VENICE_VIDEO_MIN_BALANCE_USD: '-1' })).toThrow('VENICE_VIDEO_MIN_BALANCE_USD');
  });

  it('reports a rejected key or blocked API access as unavailable', async () => {
    mockVenice(Response.json({ error: 'Authentication failed' }, { status: 401 }));
    expect(await checkAccount()).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('HTTP 401') });
    mockVenice(account({ ...funded, accessPermitted: false }));
    expect(await checkAccount()).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('not permitted') });
    expect((await checkAccount()).outOfCredit).toBeUndefined();
    // Venice blocks access to a key whose balance is empty: that is credit, not the key.
    mockVenice(account({ accessPermitted: false, balances: { USD: 0, DIEM: 0 } }));
    expect(await checkAccount()).toMatchObject({ status: 'unavailable', outOfCredit: true, reason: 'Venice balance is empty' });
  });

  it('checks each model against Venice\'s public model list, without the key', async () => {
    const fetchMock = mockVenice(account(funded), models(['wan-2.5']));
    expect(await check()).toEqual({
      'wan-2.5': { status: 'available' },
      'kling-2': { status: 'unavailable', reason: 'Venice no longer offers this model' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.venice.ai/api/v1/models?type=video');
    expect(init?.headers).toBeUndefined();
  });

  it('reports unknown when the model list can not be read', async () => {
    for (const response of [new Error('network down'), Response.json({}, { status: 503 }), Response.json({ data: [] })]) {
      mockVenice(account(funded), response);
      expect((await check())['wan-2.5']).toMatchObject({ status: 'unknown' });
    }
  });

  it('reports unknown when the account can not be read', async () => {
    mockVenice(new Error('network down'));
    expect(await checkAccount()).toMatchObject({ status: 'unknown' });
    mockVenice(Response.json({}, { status: 500 }));
    expect(await checkAccount()).toMatchObject({ status: 'unknown' });
  });
});

describe('video-to-video models', () => {
  // Constraints as Venice's model list gives them (2026-10-23).
  const RECAST = veniceModel('minimax-h3-max-recast', { model_type: 'video', aspect_ratios: [], resolutions: ['768P', '1080P'], durations: ['Auto'], audio_configurable: false, video_input: true });
  const MOTION = veniceModel('kling-v3-standard-motion-control', { model_type: 'video', aspect_ratios: [], resolutions: [], durations: ['Auto'], audio_configurable: false, video_input: true });
  const WAN = veniceModel('wan-2-7-video-to-video', { model_type: 'video', aspect_ratios: [], resolutions: ['1080p', '720p'], durations: ['Auto'], audio_configurable: false, video_input: true });
  const GROK = veniceModel('grok-imagine-video-to-video-private', { model_type: 'video', aspect_ratios: [], resolutions: ['480p', '720p'], durations: ['5s', '10s', '15s'], video_input: true });
  const TEXT = veniceModel('wan-2.5-preview-text-to-video', { model_type: 'text-to-video', aspect_ratios: ['16:9'], resolutions: ['720p'], durations: ['5s'] });
  const LIPSYNC = veniceModel('lipsync-video-to-video', { model_type: 'video', aspect_ratios: [], resolutions: [], durations: ['Auto'], audio_configurable: false, video_input: true, audio_input: true });
  // Venice's validation answers to an empty `reference_image_urls` (captured 2026-10-23).
  const referenceAnswer = (model: string) => Response.json({ error: 'Invalid request parameters', details: {
    _errors: [], duration: { _errors: ['duration must not exceed 300 seconds for upscale models'] },
    ...(model === 'minimax-h3-max-recast' ? { reference_image_urls: { _errors: ['At least one reference is required for this model (reference_image_urls, reference_video_urls, image_references, or video_references when supported)'] } } : {}),
    ...(model.includes('motion-control') || model.startsWith('wan-') ? { reference_image_urls: { _errors: ['This model does not support reference images'] } } : {}),
  } }, { status: 400 });
  const editConfig = (service: string, capabilities?: object) => ({
    VENICE_VIDEO_API_KEY: 'seller-secret',
    ANTSEED_ALLOWED_SERVICES: service,
    ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ [service]: { 'venice-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.4 }] } } }),
    ...(capabilities ? { ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({ [service]: capabilities }) } : {}),
  });
  const ready = async (model: { id: string }, capabilities?: object) => {
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/v1/models?type=video')) return Response.json({ data: [RECAST, MOTION, WAN, GROK, TEXT, LIPSYNC] });
      if (String(url).endsWith('/api/v1/video/queue')) {
        const body = JSON.parse(String(init?.body));
        return body.duration === '999s' ? referenceAnswer(body.model) : Response.json({ model: body.model, queue_id: 'queue-1' });
      }
      return new Response('unexpected', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const provider = plugin.createProvider(editConfig(model.id, capabilities)) as Provider;
    await provider.init!();
    return { provider, fetchMock };
  };
  const create = (model: string, body: object, requestId = 'r') => ({ ...request('/api/v1/video/queue', { model, ...body }), requestId });
  const parse = (body: Uint8Array) => JSON.parse(Buffer.from(body).toString());
  it('detects video-to-video models from Venice constraints', () => {
    expect(isVeniceEditModel(RECAST)).toBe(true);
    expect(isVeniceEditModel(GROK)).toBe(true);
    expect(isVeniceEditModel(TEXT)).toBe(false);
    expect(isVeniceEditModel(undefined)).toBe(false);
  });

  it('asks Venice for free whether a model takes reference images', async () => {
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => referenceAnswer(JSON.parse(String(init.body)).model));
    vi.stubGlobal('fetch', fetchMock);
    expect(await veniceReferenceImages('https://api.venice.ai', 'k', 'minimax-h3-max-recast')).toBe('required');
    expect(await veniceReferenceImages('https://api.venice.ai', 'k', 'kling-v3-standard-motion-control')).toBe('none');
    expect(await veniceReferenceImages('https://api.venice.ai', 'k', 'happyhorse-1-0-video-to-video')).toBe('optional');
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ model: 'minimax-h3-max-recast', prompt: '', duration: '999s', reference_image_urls: [] });
    fetchMock.mockResolvedValue(Response.json({ queue_id: 'started' }));
    expect(await veniceReferenceImages('https://api.venice.ai', 'k', 'm')).toBeNull();
  });

  it('announces the source video, the image and the reference images Venice says a model takes', async () => {
    const recast = (await ready(RECAST)).provider.serviceCapabilities?.['minimax-h3-max-recast'];
    expect(recast).toEqual({
      outputs: ['video'],
      supportedParameters: ['duration', 'image_url', 'prompt', 'reference_image_urls', 'resolution', 'video_url'],
      video: { inputs: ['video', 'reference_image'], requiredInputs: ['video', 'reference_image'], resolutions: ['768P', '1080P'] },
    });
    // Every video-to-video model takes `image_url` (motion control's character); no model name decides it.
    const motion = (await ready(MOTION)).provider.serviceCapabilities?.['kling-v3-standard-motion-control'];
    expect(motion?.supportedParameters).toEqual(['duration', 'image_url', 'prompt', 'video_url']);
    expect(motion?.video).toEqual({ inputs: ['video', 'reference_image'], requiredInputs: ['video'] });
    const wan = (await ready(WAN)).provider.serviceCapabilities?.['wan-2-7-video-to-video'];
    expect(wan?.supportedParameters).toEqual(['duration', 'image_url', 'prompt', 'resolution', 'video_url']);
    expect(wan?.video).toEqual({ inputs: ['video', 'reference_image'], requiredInputs: ['video'], resolutions: ['1080p', '720p'] });
    expect(veniceEditCapabilities({ video: { inputs: ['video'], requiredInputs: ['video'], durationsSeconds: [5], resolutions: ['768P'] } }, RECAST, 'required').video)
      .toEqual({ inputs: ['video', 'reference_image'], requiredInputs: ['video'], durationsSeconds: [5], resolutions: ['768P'] });
  });

  it('announces audio_url for an edit model Venice says takes audio, unless inputs are configured', async () => {
    const lipsync = (await ready(LIPSYNC)).provider.serviceCapabilities?.[LIPSYNC.id];
    expect(lipsync?.video?.inputs).toEqual(['video', 'reference_image', 'audio']);
    expect(lipsync?.supportedParameters).toContain('audio_url');
    const configured = (await ready(LIPSYNC, { video: { inputs: ['video'] } })).provider.serviceCapabilities?.[LIPSYNC.id];
    expect(configured?.video?.inputs).toEqual(['video', 'reference_image']);
    expect(configured?.supportedParameters).not.toContain('audio_url');
  });

  it('forwards a create as sent', async () => {
    const { provider, fetchMock } = await ready(RECAST);
    const body = { video_url: sourceMp4(10_400), reference_image_urls: ['data:image/png;base64,AAAA'], resolution: '768P', duration: '10s' };
    const response = await provider.handleRequest(create('minimax-h3-max-recast', body));
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(fetchMock.mock.calls.at(-1)![1].body)).toEqual({ model: 'minimax-h3-max-recast', ...body });
  });

  it('refuses an edit unless duration is the measured source length', async () => {
    const { provider, fetchMock } = await ready(WAN);
    const calls = fetchMock.mock.calls.length;
    const refused = async (body: object) => {
      const response = await provider.handleRequest(create(WAN.id, { prompt: 'snow', ...body }));
      expect(response.statusCode).toBe(422);
      return parse(response.body).error;
    };
    expect(await refused({ video_url: sourceMp4(12_400), duration: '3s' })).toMatchObject({ code: 'invalid_video_duration', message: expect.stringContaining(': 12') });
    expect((await refused({ video_url: 'https://example.com/source.mp4', duration: '12s' })).message).toContain('inline');
    expect(fetchMock.mock.calls.length).toBe(calls);
    // Grok takes its own duration (5s/10s/15s): one past the source would be delivered short and never charged.
    const grok = await ready(GROK);
    const grokCreate = (body: object) => grok.provider.handleRequest(create(GROK.id, { prompt: 'snow', ...body }));
    expect(parse((await grokCreate({ video_url: sourceMp4(5_400), duration: '10s' })).body).error).toMatchObject({ code: 'invalid_video_duration', message: expect.stringContaining(': 5') });
    expect((await grokCreate({ video_url: 'https://example.com/source.mp4', duration: '5s' })).statusCode).toBe(422);
    expect((await grokCreate({ video_url: sourceMp4(5_400), duration: '5s' })).statusCode).toBe(200);
  });

  it('refuses the same edits before payment', async () => {
    const { provider } = await ready(WAN);
    expect(provider.checkRequest!(create(WAN.id, { prompt: 'snow', video_url: sourceMp4(12_400), duration: '3s' })))
      .toEqual({ statusCode: 422, code: 'invalid_video_duration', message: 'duration must be the source length in whole seconds, rounded down: 12' });
    expect(provider.checkRequest!(create(WAN.id, { prompt: 'snow', video_url: sourceMp4(12_400), duration: '12s' }))).toBeNull();
    expect(provider.checkRequest!(create(WAN.id, { prompt: 'snow', duration: '5s' }))).toBeNull();
  });

  it('turns Venice\'s HTML 413 into JSON', async () => {
    const provider = plugin.createProvider(editConfig(RECAST.id)) as Provider;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html><title>413 Request Entity Too Large</title></html>', { status: 413, headers: { 'content-type': 'text/html' } })));
    const response = await provider.handleRequest(create('minimax-h3-max-recast', { duration: '10s' }));
    expect(response.statusCode).toBe(413);
    expect(parse(response.body).error).toMatchObject({ code: 'request_too_large', message: expect.stringContaining(`${VENICE_MAX_BODY_BYTES / 1_000_000} MB`) });
  });

  it('turns Venice\'s JSON refusal of a rejected job into FAILED', () => {
    expect(terminalRetrieveFailure(400, Buffer.from(JSON.stringify({ message: 'No person detected', status: 400 })))).toBe('No person detected');
    expect(terminalRetrieveFailure(422, Buffer.from(JSON.stringify({ error: { message: 'bad source' } })))).toBe('bad source');
    expect(terminalRetrieveFailure(422, Buffer.from('{}'))).toBe('Venice answered HTTP 422 with no reason');
    expect(terminalRetrieveFailure(429, Buffer.from(JSON.stringify({ message: 'slow down' })))).toBeNull();
    expect(terminalRetrieveFailure(500, Buffer.from(JSON.stringify({ message: 'oops' })))).toBeNull();
    expect(terminalRetrieveFailure(400, Buffer.from('<html>'))).toBeNull();
  });
});

it('refuses reference videos before payment unless the service prices them', async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ model: 'wan-2.5', queue_id: 'queue-1' }));
  vi.stubGlobal('fetch', fetchMock);
  const create = (body: object) => request('/api/v1/video/queue', { model: 'wan-2.5', prompt: 'dance', duration: '5s', reference_image_urls: ['https://x/i.png'], ...body });
  const unpriced = plugin.createProvider(config) as Provider;
  expect(unpriced.checkRequest!(create({ reference_video_urls: ['https://x/v.mp4'] })))
    .toEqual({ statusCode: 400, code: 'unsupported_video_input', message: 'This service does not take reference videos at these options' });
  expect((await unpriced.handleRequest(create({ reference_video_urls: ['https://x/v.mp4'] }))).statusCode).toBe(400);
  expect(unpriced.checkRequest!(create({ reference_audio_urls: ['https://x/a.mp3'] }))).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
  const priced = plugin.createProvider({
    ...config,
    ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ 'wan-2.5': { 'venice-video': { version: 1, components: [
      { unit: 'video_generations', priceUsd: 0.1 },
      { unit: 'video_generations', priceUsd: 0.8, match: { reference_video: 'true' } },
    ] } } }),
  }) as Provider;
  expect(priced.checkRequest!(create({ reference_video_urls: ['https://x/v.mp4'] }))).toBeNull();
  expect((await priced.handleRequest(create({ reference_video_urls: ['https://x/v.mp4'] }))).statusCode).toBe(200);
});

it('refuses a create the busy relay would refuse before payment, after the checks of its options', async () => {
  vi.stubEnv('ANTSEED_SELLER_LANES', 'on');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  let finish!: (response: Response) => void;
  const fetchMock = vi.fn().mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
  vi.stubGlobal('fetch', fetchMock);
  const provider = plugin.createProvider({ ...config, ANTSEED_MAX_CONCURRENCY: '1' }) as Provider;
  const create = (buyer: string, body: object = {}) =>
    request('/api/v1/video/queue', { model: 'wan-2.5', prompt: 'dance', duration: '5s', ...body }, { 'x-antseed-buyer-peer-id': buyer });
  expect(provider.checkRequest!(create('b'))).toBeNull();
  // One create holds the only slot: another one would wait longer than the cold lane allows.
  const running = provider.handleRequest(create('a'));
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(provider.checkRequest!(create('b'))).toMatchObject({
    statusCode: 429,
    code: 'seller_busy',
    headers: { 'x-antseed-lane-refusal': 'cold_full' },
  });
  // A create the seller can't price is still refused for that first.
  expect(provider.checkRequest!(create('b', { reference_image_urls: ['https://x/i.png'], reference_video_urls: ['https://x/v.mp4'] })))
    .toMatchObject({ statusCode: 400, code: 'unsupported_video_input' });
  finish(Response.json({ model: 'wan-2.5', queue_id: 'queue-1' }));
  expect((await running).statusCode).toBe(200);
  expect(provider.checkRequest!(create('b'))).toBeNull();
});

it('forwards the disconnect signal through buffered handleRequest to cancel a queued create', async () => {
  vi.stubEnv('ANTSEED_SELLER_LANES', 'on');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  let f1!: (response: Response) => void;
  let f2!: (response: Response) => void;
  const fetchMock = vi.fn()
    .mockReturnValueOnce(new Promise<Response>((resolve) => { f1 = resolve; }))
    .mockReturnValueOnce(new Promise<Response>((resolve) => { f2 = resolve; }));
  vi.stubGlobal('fetch', fetchMock);
  const provider = plugin.createProvider({ ...config, ANTSEED_MAX_CONCURRENCY: '2' }) as Provider;
  const create = (id: string, buyer: string) => ({
    ...request('/api/v1/video/queue', { model: 'wan-2.5', prompt: 'dance', duration: '5s' }, { 'x-antseed-buyer-peer-id': buyer }),
    requestId: id,
  });
  const r1 = provider.handleRequest(create('r1', 'a'));
  const r2 = provider.handleRequest(create('r2', 'b'));
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  const ac = new AbortController();
  const queued = provider.handleRequest(create('r3', 'c'), ac.signal);
  ac.abort();
  await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
  f1(Response.json({ model: 'wan-2.5', queue_id: 'q1' }));
  f2(Response.json({ model: 'wan-2.5', queue_id: 'q2' }));
  await Promise.all([r1, r2]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
