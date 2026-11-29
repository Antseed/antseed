import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Provider, ProviderStreamCallbacks, SerializedHttpRequest } from '@antseed/node';
import { CREATE_BUDGET_MS, createSubmitTimeoutMs, JOB_DEADLINE_MS, jobRequestId } from './api.js';
import plugin, { RUNWARE_DEFAULT_BASE_URL } from './index.js';
import { RUNWARE_VIDEO_MODELS, runwareRequestProblem, runwareTask, supportedParameters } from './translate.js';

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
const SEEDANCE_FAST = RUNWARE_VIDEO_MODELS['bytedance:seedance@2.0-fast']!;
const KLING_STANDARD = RUNWARE_VIDEO_MODELS['klingai:kling-video@3-standard']!;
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
const jobId = (ageMs = 0) => jobRequestId(TASK, Date.now() - ageMs, SERVICE);
const retrieve = (ageMs = 0) => request('/fal/v1/video/retrieve', { model: SERVICE, request_id: jobId(ageMs) }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
const stream = (p: Provider, req = retrieve(), callbacks: Partial<ProviderStreamCallbacks> = {}) =>
  p.handleRequestStream!(req, { signal: new AbortController().signal, onResponseStart() {}, onResponseChunk() {}, ...callbacks });
const parse = (body: Uint8Array) => JSON.parse(Buffer.from(body).toString());
const runware = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
const tasksOf = (call: unknown[]) => JSON.parse((call as [string, RequestInit])[1].body as string);
const sentTasks = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => tasksOf(fetchMock.mock.calls[call]!);
/** Runware acknowledges an async create by echoing its task UUID. */
const runwareApi = () => vi.fn(async (_url: string, init?: RequestInit) => {
  const [task] = JSON.parse(init!.body as string);
  return runware({ data: [{ taskType: task.taskType, taskUUID: task.taskUUID }] });
});

/** A minimal MP4 of `ms` milliseconds, as an inline source. */
const sourceMp4 = (ms: number) => {
  const box = (type: string, ...children: Buffer[]) => {
    const head = Buffer.alloc(8);
    head.write(type, 4, 'latin1');
    const out = Buffer.concat([head, ...children]);
    out.writeUInt32BE(out.length);
    return out;
  };
  const u32 = (...values: number[]) => Buffer.concat(values.map(value => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; }));
  const header = u32(0, 0, 0, 1000, ms);
  const mp4 = Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\0\0isom', 'latin1')),
    box('moov', box('mvhd', header), box('trak', box('mdia', box('mdhd', header), box('hdlr', u32(0, 0), Buffer.from('vide'), u32(0, 0, 0), Buffer.alloc(1)),
      box('minf', box('stbl', box('stts', u32(0, 1, 1, ms)), box('stsz', u32(0, 0, 1))))))),
    box('mdat', Buffer.alloc(64)),
  ]);
  return `data:video/mp4;base64,${mp4.toString('base64')}`;
};

describe('runware-video config', () => {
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

describe('runwareRequestProblem', () => {
  it('requires a whole-second duration', () => {
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x' })).toContain('duration is required');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: null })).toContain('duration is required');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 2.5 })).toContain('whole number');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: '5s' })).toBeNull();
  });

  it.each(['video_url', 'audio_url'])('refuses an unpriced source in %s', (field) => {
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, [field]: 'https://example.com/a' })).toContain(field);
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, [field]: 'https://example.com/a' })).toContain(field);
  });

  it('refuses each family\'s inputs on the other', () => {
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, reference_image_urls: ['https://a/1.png'] })).toContain('reference_image_urls');
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, video_urls: ['https://a/v.mp4'] })).toContain('video_urls');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, multi_prompt: [] })).toContain('multi_prompt');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, elements: [] })).toContain('elements');
  });

  it('refuses a resolution or aspect ratio the model has no size for', () => {
    expect(runwareRequestProblem(SEEDANCE_FAST, { prompt: 'x', duration: 5, resolution: '1080p' })).toContain('resolution must be one of 480p, 720p');
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, resolution: '1080p' })).toContain('resolution must be one of 720p');
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, aspect_ratio: '4:3' })).toContain('aspect_ratio must be one of auto, 16:9, 1:1, 9:16');
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, aspect_ratio: 'auto' })).toBeNull();
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, resolution: '4k', aspect_ratio: '21:9' })).toBeNull();
    // Billing prices the resolution as spelled, so only the model's own spelling is taken.
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, resolution: '4K' })).toContain('resolution must be one of 480p, 720p, 1080p, 4k');
  });

  it('reads sizes only from the model\'s own table, never an inherited property', () => {
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, aspect_ratio: 'constructor' })).toContain('aspect_ratio must be one of');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, resolution: 'toString' })).toContain('resolution must be one of');
    expect(runwareRequestProblem(SEEDANCE_2_0, { image_url: 'https://a/1.png', duration: 5, aspect_ratio: 'hasOwnProperty' })).toContain('aspect_ratio must be one of');
    expect(() => plugin.createProvider({ ...config, ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ [SERVICE]: 'constructor' }) })).toThrow('Unsupported Runware model');
  });

  it('caps references at what each model takes', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `https://a/${i}.mp4`);
    expect(runwareRequestProblem(SEEDANCE_2_0, { prompt: 'x', duration: 5, video_urls: many(4) })).toContain('at most 3 reference videos');
    expect(runwareRequestProblem(SEEDANCE_2_0, { prompt: 'x', duration: 5, video_urls: many(3) })).toBeNull();
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, audio_urls: many(11) })).toContain('at most 10 reference audio');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, image_urls: many(31) })).toContain('at most 30 reference images');
  });

  it('takes a ratio beside a start image only where Runware can size it', () => {
    expect(runwareRequestProblem(SEEDANCE_2_0, { image_url: 'https://a/1.png', duration: 5, aspect_ratio: '9:16' })).toBeNull();
    expect(runwareRequestProblem(SEEDANCE_2_0, { image_url: 'https://a/1.png', duration: 5, aspect_ratio: '5:4' })).toContain('aspect_ratio must be one of');
    expect(runwareRequestProblem(SEEDANCE, { image_url: 'https://a/1.png', duration: 5, aspect_ratio: '9:16' })).toContain('keeps the image\'s ratio');
    expect(runwareRequestProblem(SEEDANCE, { image_url: 'https://a/1.png', duration: 5, aspect_ratio: 'auto' })).toBeNull();
    // A start image decides Kling's ratio, so a requested one (which billing would price) is refused.
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, aspect_ratio: '16:9' })).toContain('keeps the image\'s ratio');
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, aspect_ratio: 'auto' })).toBeNull();
  });

  it('refuses frame and reference combinations Runware cannot take', () => {
    expect(runwareRequestProblem(SEEDANCE, { end_image_url: 'https://a/2.png', duration: 5 })).toContain('needs a start image');
    expect(runwareRequestProblem(SEEDANCE, { image_url: 'https://a/1.png', reference_image_urls: ['https://a/2.png'], duration: 5 })).toContain('cannot be combined');
    expect(runwareRequestProblem(SEEDANCE, { image_url: 'https://a/1.png', audio_urls: ['https://a/a.mp3'], duration: 5 })).toContain('cannot be combined');
  });

  it('takes only MP4 output, since only MP4 counts as delivered', () => {
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, output_format: 'mov' })).toContain('output_format must be mp4');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, output_format: 'mp4', codec: 'H264', bitrate_mode: 'high' })).toBeNull();
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, codec: 'H265' })).toContain('codec');
  });

  it('sends a seed in Runware\'s range on Seedance 2.5, and drops it on models that take none, as it does cfg_scale', () => {
    for (const seed of [0, 7, 2_147_483_647]) expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, seed })).toBeNull();
    for (const seed of [-1, 1.5, '7', 2_147_483_648]) {
      expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, seed })).toBe('seed must be a whole number from 0 to 2147483647');
    }
    expect(runwareRequestProblem(SEEDANCE_2_0, { prompt: 'x', duration: 5, resolution: '720p', seed: 7 })).toBeNull();
    expect(runwareTask('bytedance:seedance@2.0', SEEDANCE_2_0, { prompt: 'x', duration: 5, resolution: '720p', seed: 7 }, 'u')).not.toHaveProperty('seed');
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, seed: 7 })).toBeNull();
    expect(runwareTask('klingai:kling-video@3-standard', KLING_STANDARD, { prompt: 'x', duration: 5, seed: 7 }, 'u')).not.toHaveProperty('seed');
  });

  it('refuses both names of one kind of reference, and malformed Kling elements, rather than drop what it would not send', () => {
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, reference_image_urls: ['https://a/1.png'], image_urls: ['https://a/2.png'] }))
      .toBe('send reference_image_urls or image_urls, not both');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, reference_image_urls: [], image_urls: ['https://a/2.png'] })).toBeNull();
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, reference_video_urls: ['https://a/1.mp4'], video_urls: ['https://a/2.mp4'] })).toContain('not both');
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, elements: { frontal_image_url: 'https://a/f.png' } })).toBe('elements must be a list of objects');
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, elements: ['https://a/f.png'] })).toBe('elements must be a list of objects');
  });

  it('refuses a Kling video element that also lists reference images, which would be left out', () => {
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, elements: [{ video_url: 'https://a/v.mp4', reference_image_urls: ['https://a/r.png'] }] }))
      .toBe('an element with video_url takes no reference_image_urls');
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, elements: [{ video_url: 'https://a/v.mp4', reference_image_urls: [] }] })).toBeNull();
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, elements: [{ frontal_image_url: 'https://a/f.png', reference_image_urls: ['https://a/r.png'] }] })).toBeNull();
  });

  it('refuses a task or draft that is not its plain type, which would fall back to the default unseen', () => {
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, task: ['editing'] })).toBe('task must be reference, auto, editing or extension');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, resolution: '480p', draft: 'true' })).toBe('draft must be true or false');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, resolution: '480p', draft: false })).toBeNull();
  });

  it('refuses an aspect ratio that is empty or not text, which would leave the task without a size', () => {
    for (const aspect_ratio of ['', ' ', 7, ['16:9']]) {
      expect(runwareRequestProblem(SEEDANCE_2_0, { prompt: 'x', duration: 5, resolution: '720p', aspect_ratio })).toContain('aspect_ratio must be one of auto');
    }
  });

  it('refuses option fields that are not text, rather than read an array or object as its text', () => {
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, shot_type: ['intelligent'] })).toBe('shot_type must be customize or intelligent');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, output_format: ['mp4'] })).toBe('output_format must be mp4');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, codec: { toString: null } })).toBe('codec must be auto or H264');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, bitrate_mode: ['high'] })).toBe('bitrate_mode must be standard or high');
    expect(provider().checkRequest?.(create({ model: SERVICE, prompt: 'x', duration: 5, resolution: '720p', codec: { toString: null } }))).toMatchObject({ statusCode: 422 });
  });

  it('refuses a media list with an entry it would not send, since billing counts the list as given', () => {
    for (const videos of [[''], [42], ['https://a/v.mp4', null], 'https://a/v.mp4']) {
      expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, video_urls: videos })).toBe('video_urls must be a list of URLs');
    }
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, reference_image_urls: [''] })).toBe('reference_image_urls must be a list of URLs');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, video_urls: [] })).toBeNull();
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, elements: [{ frontal_image_url: 'https://a/f.png', reference_image_urls: [7] }] }))
      .toContain('must be a list of URLs');
  });

  it('takes a draft only at 480p on Seedance 2.5', () => {
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, draft: true, resolution: '480p' })).toBeNull();
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, draft: true, resolution: '720p' })).toContain('480p');
    expect(runwareRequestProblem(SEEDANCE_2_0, { prompt: 'x', duration: 5, draft: true, resolution: '480p' })).toContain('not supported');
  });

  it('edits only an inline source as long as the paid duration, and extends any one source', () => {
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', task: 'editing', video_urls: [sourceMp4(6_100)], duration: 6 })).toBeNull();
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', task: 'editing', video_urls: [sourceMp4(6_100)], duration: 10 })).toContain('source length');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', task: 'editing', video_urls: ['https://a/v.mp4'], duration: 6 })).toContain('inline');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', task: 'extension', video_urls: ['https://a/v.mp4'], duration: 4 })).toBeNull();
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', task: 'extension', video_urls: [sourceMp4(3_000)], duration: 4 })).toBeNull();
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', task: 'extension', video_urls: ['https://a/1.mp4', 'https://a/2.mp4'], duration: 4 })).toContain('exactly one');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', task: 'extension', video_urls: ['https://a/v.mp4'], duration: 4, aspect_ratio: '9:16' })).toContain('source\'s ratio');
    expect(runwareRequestProblem(SEEDANCE_2_0, { prompt: 'x', task: 'extension', video_urls: ['https://a/v.mp4'], duration: 4 })).toContain('not supported');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', task: 'remix', duration: 4 })).toContain('task must be');
  });

  it('takes media inline or as public https URLs, and nothing that could name media in the seller\'s account', () => {
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, video_urls: ['data:video/mp4;base64,AAAA'], audio_urls: ['data:audio/mpeg;base64,AAAA'] })).toBeNull();
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, image_urls: ['DATA:image/png;base64,AAAA'], audio_urls: ['https://a/a.mp3'] })).toBeNull();
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, elements: [{ video_url: 'data:video/mp4;base64,AAAA' }] })).toBeNull();
    const refused = 'send media as public https URLs or inline data: URLs';
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, video_urls: ['http://a/v.mp4'] })).toBe(refused);
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, audio_urls: ['67558f64-a03b-42f6-b0ee-4053e3eb381c'] })).toBe(refused);
    expect(runwareRequestProblem(SEEDANCE, { image_url: 'https://user:pw@a/1.png', duration: 5 })).toBe(refused);
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', task: 'extension', video_urls: ['00000000-0000-4000-8000-000000000000'], duration: 4 })).toBe(refused);
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, elements: [{ frontal_image_url: 'file:///etc/passwd' }] })).toBe(refused);
  });

  it('checks Kling elements, shots and shot type', () => {
    const element = { frontal_image_url: 'https://a/f.png', reference_image_urls: ['https://a/r.png'] };
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, elements: [element] })).toContain('need a start image');
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', prompt: '@Element1 waves', duration: 5, elements: [element] })).toBeNull();
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, elements: [element, element, element, element] })).toContain('at most 3');
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, elements: [{ video_url: 'https://a/1.mp4' }, { video_url: 'https://a/2.mp4' }] })).toContain('one element');
    expect(runwareRequestProblem(KLING_STANDARD, { duration: 5, multi_prompt: [{ prompt: 'a', duration: '2' }, { prompt: 'b', duration: 3 }] })).toBeNull();
    expect(runwareRequestProblem(KLING_STANDARD, { duration: 5, multi_prompt: [{ prompt: 'a', duration: 2 }] })).toContain('add up');
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, multi_prompt: [{ prompt: 'a', duration: 5 }] })).toContain('not both');
    expect(runwareRequestProblem(KLING_STANDARD, { duration: 5, shot_type: 'intelligent', multi_prompt: [{ prompt: 'a', duration: 5 }] })).toContain('cannot be combined');
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, shot_type: 'wide' })).toContain('shot_type');
  });
});

describe('runwareTask', () => {
  it('translates a Seedance text request with the size for its resolution, 16:9 by default', () => {
    expect(runwareTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'an ant', duration: '5s', resolution: '720p', generate_audio: false, seed: 7 }, 'u')).toEqual({
      taskType: 'videoInference', taskUUID: 'u', model: 'bytedance:seedance@2.5', deliveryMethod: 'async', includeCost: true,
      positivePrompt: 'an ant', duration: 5, width: 1280, height: 720, seed: 7, settings: { audio: false },
    });
  });

  it('sends the model\'s size for an aspect ratio, and the default size for auto', () => {
    expect(runwareTask('bytedance:seedance@2.0', SEEDANCE_2_0, { prompt: 'x', duration: 5, resolution: '480p', aspect_ratio: '9:16' }, 'u')).toMatchObject({ width: 496, height: 864 });
    expect(runwareTask('bytedance:seedance@2.0', SEEDANCE_2_0, { prompt: 'x', duration: 5, resolution: '1080p', aspect_ratio: 'auto' }, 'u')).toMatchObject({ width: 1920, height: 1080 });
  });

  it('sends frames with the resolution, or with a size where the model takes one beside them', () => {
    const task = runwareTask('bytedance:seedance@2.5', SEEDANCE, { start_image_url: 'https://a/1.png', end_image_url: 'https://a/2.png', duration: 5, resolution: '1080p' }, 'u');
    expect(task).toMatchObject({ resolution: '1080p', inputs: { frameImages: ['https://a/1.png', 'https://a/2.png'] } });
    expect(task).not.toHaveProperty('width');
    const sized = runwareTask('bytedance:seedance@2.0', SEEDANCE_2_0, { image_url: 'data:image/png;base64,AAAA', aspect_ratio: '1:1', duration: 5, resolution: '480p' }, 'u');
    expect(sized).toMatchObject({ width: 640, height: 640, inputs: { frameImages: ['data:image/png;base64,AAAA'] } });
    expect(sized).not.toHaveProperty('resolution');
  });

  it('sends the reference videos billing counts, from whichever of the two names lists any', () => {
    expect(runwareTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'x', reference_video_urls: [], video_urls: ['https://a/v.mp4'], duration: 5, resolution: '480p' }, 'u').inputs)
      .toEqual({ referenceVideos: ['https://a/v.mp4'] });
  });

  it('sends reference images, videos and audio as given, inline or by URL', () => {
    const task = runwareTask('bytedance:seedance@2.5', SEEDANCE, {
      prompt: 'x', image_urls: ['https://a/1.png', 7], video_urls: ['https://a/v.mp4'], audio_urls: ['data:audio/mpeg;base64,AAAA'], duration: 5, resolution: '480p',
    }, 'u');
    expect(task.inputs).toEqual({ referenceImages: ['https://a/1.png'], referenceVideos: ['https://a/v.mp4'], referenceAudios: ['data:audio/mpeg;base64,AAAA'] });
  });

  it('edits a source at its own length and extends one by the paid duration', () => {
    const source = sourceMp4(6_100);
    const edit = runwareTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'night', task: 'editing', video_urls: [source], duration: 6, resolution: '480p' }, 'u');
    expect(edit).toMatchObject({ duration: 'auto', resolution: '480p', inputs: { video: source }, settings: { operation: 'edit' } });
    expect(edit).not.toHaveProperty('width');
    const extend = runwareTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'go on', task: 'extension', video_urls: ['https://a/v.mp4'], duration: 4, resolution: '480p' }, 'u');
    expect(extend).toMatchObject({ duration: 4, resolution: '480p', inputs: { video: 'https://a/v.mp4' }, settings: { operation: 'extend' } });
    expect(extend).not.toHaveProperty('width');
  });

  it('sends a draft and the high bitrate', () => {
    expect(runwareTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'x', duration: 5, resolution: '480p', draft: true, bitrate_mode: 'high' }, 'u'))
      .toMatchObject({ outputQuality: 99, settings: { draft: true } });
  });

  it('turns Kling sound on unless the create turns it off, as fal does', () => {
    expect(runwareTask('klingai:kling-video@3-standard', KLING_STANDARD, { prompt: 'x', negative_prompt: 'blur', duration: 5, cfg_scale: 0.7 }, 'u')).toEqual({
      taskType: 'videoInference', taskUUID: 'u', model: 'klingai:kling-video@3-standard', deliveryMethod: 'async', includeCost: true,
      positivePrompt: 'x', negativePrompt: 'blur', duration: 5, width: 1280, height: 720, providerSettings: { klingai: { sound: true } },
    });
    expect(runwareTask('klingai:kling-video@3-standard', KLING_STANDARD, { prompt: 'x', duration: 5, generate_audio: false, aspect_ratio: '9:16' }, 'u'))
      .toMatchObject({ width: 720, height: 1280, providerSettings: { klingai: { sound: false } } });
  });

  it('sends Kling the same output quality as Seedance (Runware prices it the same: measured at the plain per-second rate)', () => {
    expect(runwareTask('klingai:kling-video@3-standard', KLING_STANDARD, { prompt: 'x', duration: 5, bitrate_mode: 'high', output_format: 'mp4', codec: 'H264' }, 'u'))
      .toMatchObject({ outputQuality: 99 });
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, output_format: 'webm' })).toContain('output_format must be mp4');
  });

  it('translates Kling elements, their prompt names, shots and the intelligent shot type', () => {
    const task = runwareTask('klingai:kling-video@3-standard', KLING_STANDARD, {
      image_url: 'https://a/1.png', prompt: '@Element1 meets @Element2', duration: 5,
      elements: [{ frontal_image_url: 'https://a/f.png', reference_image_urls: ['https://a/r.png'] }, { video_url: 'https://a/clip.mp4' }],
    }, 'u');
    expect(task).toMatchObject({
      positivePrompt: '<<<element_1>>> meets <<<element_2>>>',
      inputs: {
        frameImages: ['https://a/1.png'],
        elements: [
          { id: 'element_1', description: 'Element 1', frontalImage: 'https://a/f.png', images: ['https://a/r.png'] },
          { id: 'element_2', description: 'Element 2', videos: ['https://a/clip.mp4'] },
        ],
      },
    });
    expect(task).not.toHaveProperty('width');
    expect(runwareTask('klingai:kling-video@3-standard', KLING_STANDARD, { duration: 5, multi_prompt: [{ prompt: 'a @Element1', duration: '2' }, { prompt: 'b', duration: 3 }] }, 'u'))
      .toMatchObject({ providerSettings: { klingai: { sound: true, multiPrompt: [{ prompt: 'a <<<element_1>>>', duration: 2 }, { prompt: 'b', duration: 3 }] } } });
    expect(runwareTask('klingai:kling-video@3-standard', KLING_STANDARD, { prompt: 'x', duration: 5, shot_type: 'intelligent' }, 'u'))
      .toMatchObject({ providerSettings: { klingai: { shotType: 'intelligence' } } });
  });

  it('never forwards fields it does not translate', () => {
    expect(runwareTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'x', duration: 5, num_videos: 4, webhook_url: 'https://a', return_last_frame: true }, 'u')).toEqual({
      taskType: 'videoInference', taskUUID: 'u', model: 'bytedance:seedance@2.5', deliveryMethod: 'async', includeCost: true,
      positivePrompt: 'x', duration: 5, width: 1280, height: 720,
    });
  });
});

describe('create', () => {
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

  it('answers 502 on a rejected key, a server error, a missing acknowledgment or a network failure', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => runware({ errors: [{ code: 'invalidApiKey', message: 'Invalid API key.' }] }, 401)));
    expect((await provider().handleRequest(create())).statusCode).toBe(502);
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
    expect(parse(response.body).request_id).toMatch(new RegExp(`^${sentTasks(fetchMock)[0].taskUUID}-[0-9a-z]+-[0-9a-f]{8}$`));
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
    ['generate_audio', { unit: 'video_seconds', priceUsd: 0.05, match: { audio: 'true' } }, [{}, { generate_audio: null }, { audio: 'yes' }], { generate_audio: null, audio: false }],
  ])('refuses a create that leaves out %s when the price depends on it, before payment', (field, surcharge, leftOut, named) => {
    const priced = { 'fal-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.27, match: { resolution: '720p' } }, surcharge] } };
    const p = provider({ ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ [SERVICE]: priced, [KLING]: priced }) });
    for (const service of [SERVICE, KLING]) {
      for (const body of leftOut) {
        expect(p.checkRequest?.(create({ model: service, prompt: 'x', duration: 5, resolution: '720p', ...body }))).toMatchObject({ statusCode: 422, message: expect.stringContaining(`${field} is required`) });
      }
      expect(p.checkRequest?.(create({ model: service, prompt: 'x', duration: 5, resolution: '720p', ...named }))).toBeNull();
    }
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
    ['finished only after the deadline', { data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.example/v.mp4' }] }],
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
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.example/video.mp4', cost: 1.15 }] })
      : new Response(Buffer.from('mp4-bytes'), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '9' } }));
    vi.stubGlobal('fetch', fetchMock);
    const chunks: Uint8Array[] = [];
    const response = await stream(provider(), retrieve(), { onResponseChunk(chunk) { if (chunk.data.length > 0) chunks.push(chunk.data); } });
    expect(response.statusCode).toBe(200);
    expect(Buffer.concat(chunks).toString()).toBe('mp4-bytes');
    expect(fetchMock.mock.calls[0]![1]?.headers).toMatchObject({ authorization: 'Bearer seller-secret' });
    expect(fetchMock.mock.calls[1]![0]).toBe('https://vm.example/video.mp4');
    expect(JSON.stringify(fetchMock.mock.calls[1]![1]?.headers)).not.toContain('seller-secret');
    // A redirect could send the seller anywhere, plain HTTP included.
    expect(fetchMock.mock.calls[1]![1]?.redirect).toBe('error');
  });

  it('keeps a job open past its deadline while a retrieve admitted before it is still delivering the video, and while its charge settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const acceptedAt = Date.now() - JOB_DEADLINE_MS + 60_000;
    const retrieveJob = () => request('/fal/v1/video/retrieve', { model: SERVICE, request_id: jobRequestId(TASK, acceptedAt, SERVICE) }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
    let finish!: () => void;
    const video = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(4)); finish = () => controller.close(); } });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === `${RUNWARE_DEFAULT_BASE_URL}/v1`
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.example/video.mp4' }] })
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
        ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.example/video.mp4' }] })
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
    const retrieveTask = (taskUUID: string) => request('/fal/v1/video/retrieve', { model: SERVICE, request_id: jobRequestId(taskUUID, Date.now(), SERVICE) }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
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
    const saved = readFileSync(join(dataDir, 'runware-video-failed-jobs.json'), 'utf8');
    expect(saved).not.toContain('secret');
    expect(JSON.parse(saved)[TASK].reason).toBe('Runware reports the job failed');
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

  it('serves a job only under the service that accepted it', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    // A job of the Seedance service, fetched under the Kling one.
    const crossed = request('/fal/v1/video/retrieve', { model: KLING, request_id: jobId() }, { 'x-antseed-service': KLING, 'x-antseed-video-download': 'video-stream-v1' });
    const response = await stream(provider(), crossed);
    expect(response.statusCode).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('polls nothing it might have failed while the saved record can\'t be read, and never overwrites it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dataDir = mkdtempSync(join(tmpdir(), 'runware-video-'));
    writeFileSync(join(dataDir, 'runware-video-failed-jobs.json'), '{ broken');
    const fetchMock = vi.fn(async () => runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.example/v.mp4' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const p = provider({ ANTSEED_DATA_DIR: dataDir });
    expect((await stream(p, retrieve())).statusCode).toBe(502);
    expect(fetchMock).not.toHaveBeenCalled();
    // Its deadline still ends the job, and the unreadable file stays as it was.
    expect(parse((await stream(p, retrieve(JOB_DEADLINE_MS + 1))).body)).toMatchObject({ status: 'FAILED' });
    expect(readFileSync(join(dataDir, 'runware-video-failed-jobs.json'), 'utf8')).toBe('{ broken');
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('delivers a job whose poll first met a task-scoped rate limit, which never ends it', async () => {
    let polls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url !== `${RUNWARE_DEFAULT_BASE_URL}/v1`) return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4' } });
      return (polls += 1) === 1
        ? runware({ data: [], errors: [{ code: 'tooManyRequests', message: 'Slow down.', taskUUID: TASK }] })
        : runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.example/video.mp4' }] });
    }));
    const p = provider();
    expect((await stream(p, retrieve())).statusCode).toBe(502);
    expect((await stream(p, retrieve())).statusCode).toBe(200);
  });

  it('removes failed jobs past their deadline from the saved file when it starts', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'runware-video-'));
    const OLD = '1c9e0d4f-7b63-4d2a-8e66-3a1d7c2b8b21';
    writeFileSync(join(dataDir, 'runware-video-failed-jobs.json'), JSON.stringify({
      [TASK]: { acceptedAt: Date.now(), reason: 'recent' },
      [OLD]: { acceptedAt: Date.now() - JOB_DEADLINE_MS - 1, reason: 'expired' },
    }));
    provider({ ANTSEED_DATA_DIR: dataDir });
    expect(Object.keys(JSON.parse(readFileSync(join(dataDir, 'runware-video-failed-jobs.json'), 'utf8')))).toEqual([TASK]);
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('never delivers a job it reported failed, even when Runware later finds it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let polls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url !== `${RUNWARE_DEFAULT_BASE_URL}/v1`) return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4' } });
      return (polls += 1) === 1
        ? runware({ data: [], errors: [{ code: 'taskNotFound', status: 'error', message: 'Task not found', taskUUID: TASK }] }, 400)
        : runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.example/video.mp4' }] });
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
    const retrieveJob = () => request('/fal/v1/video/retrieve', { model: SERVICE, request_id: jobRequestId(TASK, acceptedAt, SERVICE) }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
    // The result link answers with something other than a video, so the streamer refuses it before sending anything.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === `${RUNWARE_DEFAULT_BASE_URL}/v1`
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.example/video.mp4' }] })
      : new Response('<html>error</html>', { status: 200, headers: { 'content-type': 'text/html' } })));
    const p = provider();
    expect((await stream(p, retrieveJob())).statusCode).not.toBe(200);
    vi.spyOn(Date, 'now').mockReturnValue(acceptedAt + JOB_DEADLINE_MS + 1);
    expect(parse((await stream(p, retrieveJob())).body)).toMatchObject({ status: 'FAILED' });
  });

  it.each([404, 410])('keeps the job open when the result link answers %i, so the buyer polls for a fresh one', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === `${RUNWARE_DEFAULT_BASE_URL}/v1`
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.example/video.mp4' }] })
      : new Response('gone', { status })));
    const response = await stream(provider());
    expect(response.statusCode).toBe(502);
    expect(parse(response.body).error.code).toBe('video_download_unavailable');
  });

  it('refuses a result that is not https', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [{ taskUUID: TASK, status: 'success', videoURL: 'http://vm.example/video.mp4' }] })));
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
