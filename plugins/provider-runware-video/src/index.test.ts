import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Provider, ProviderStreamCallbacks, SerializedHttpRequest } from '@antseed/node';
import { jobsFileName, runwareAccountId } from './jobs.js';
import plugin, { JOB_DEADLINE_MS, RUNWARE_DEFAULT_BASE_URL, RUNWARE_VIDEO_MODELS, inlineMedia, supportedParameters, runwareErrorReason, runwareRequestProblem, runwareTask } from './index.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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
/** The ledger file of the test key's Runware account. */
const JOBS_FILE = jobsFileName(runwareAccountId(RUNWARE_DEFAULT_BASE_URL, 'seller-secret'));
/** A data directory whose saved jobs are `jobs`, as a seller left them before a restart. */
const dataDirWith = (jobs: Record<string, { acceptedAt: number; media: string[]; ended: boolean }> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'runware-video-'));
  writeFileSync(join(dir, JOBS_FILE), JSON.stringify(jobs));
  return dir;
};
const savedJobs = (dir: string) => JSON.parse(readFileSync(join(dir, JOBS_FILE), 'utf8'));
const json = (body: object) => Buffer.from(JSON.stringify(body));
const request = (path: string, body: object, headers: Record<string, string> = {}): SerializedHttpRequest => ({
  requestId: 'r', method: 'POST', path, headers: { 'content-type': 'application/json', ...headers }, body: json(body),
});
const create = (body: object = { model: SERVICE, prompt: 'an ant', duration: 5, resolution: '720p' }) => request('/fal/v1/video/queue', body);
const TASK = '0b8f9c3e-6a52-4c1f-9d55-2f0f6c1b7a10';
/** A provider that accepted TASK `ageMs` ago. */
const accepted = (ageMs = 0, overrides: Record<string, string> = {}) =>
  provider({ ANTSEED_DATA_DIR: dataDirWith({ [TASK]: { acceptedAt: Date.now() - ageMs, media: [], ended: false } }), ...overrides });
const retrieve = () => request('/fal/v1/video/retrieve', { model: SERVICE, request_id: TASK }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
const stream = (p: Provider, req = retrieve(), callbacks: Partial<ProviderStreamCallbacks> = {}) =>
  p.handleRequestStream!(req, { signal: new AbortController().signal, onResponseStart() {}, onResponseChunk() {}, ...callbacks });
const parse = (body: Uint8Array) => JSON.parse(Buffer.from(body).toString());
const runware = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
const tasksOf = (call: unknown[]) => JSON.parse((call as [string, RequestInit])[1].body as string);
const sentTasks = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => tasksOf(fetchMock.mock.calls[call]!);
/** Runware stores an upload under a fresh UUID and acknowledges an async create by echoing its task UUID. */
const runwareApi = () => vi.fn(async (_url: string, init?: RequestInit) => {
  const [task] = JSON.parse(init!.body as string);
  if (task.taskType === 'mediaStorage') return runware({ data: [{ taskType: 'mediaStorage', operation: task.operation, mediaUUID: `stored-${task.media.length}` }] });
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
    expect(p.serviceCapabilities?.[KLING]?.supportedParameters).toEqual(expect.arrayContaining(['elements', 'multi_prompt', 'shot_type', 'negative_prompt']));
    expect(p.serviceCapabilities?.[KLING]?.supportedParameters).not.toContain('video_urls');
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

  it('caps references at what each model takes, before any upload', () => {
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
    // fal's Kling image-to-video has no ratio: the image decides.
    expect(runwareRequestProblem(KLING_STANDARD, { image_url: 'https://a/1.png', duration: 5, aspect_ratio: '4:3' })).toBeNull();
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
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', task: 'extension', video_urls: ['https://a/1.mp4', 'https://a/2.mp4'], duration: 4 })).toContain('exactly one');
    expect(runwareRequestProblem(SEEDANCE_2_0, { prompt: 'x', task: 'extension', video_urls: ['https://a/v.mp4'], duration: 4 })).toContain('not supported');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', task: 'extension', video_urls: ['https://a/v.mp4'], duration: 4, aspect_ratio: '9:16' })).toContain('source\'s ratio');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', task: 'remix', duration: 4 })).toContain('task must be');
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

  it('sends reference images, videos and audio, with uploaded inputs by their stored UUID', () => {
    const uploaded = new Map([['data:audio/mpeg;base64,AAAA', 'audio-uuid']]);
    const task = runwareTask('bytedance:seedance@2.5', SEEDANCE, {
      prompt: 'x', image_urls: ['https://a/1.png', 7], video_urls: ['https://a/v.mp4'], audio_urls: ['data:audio/mpeg;base64,AAAA'], duration: 5, resolution: '480p',
    }, 'u', uploaded);
    expect(task.inputs).toEqual({ referenceImages: ['https://a/1.png'], referenceVideos: ['https://a/v.mp4'], referenceAudios: ['audio-uuid'] });
  });

  it('edits a source at its own length and extends one by the paid duration', () => {
    const source = sourceMp4(6_100);
    const edit = runwareTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'night', task: 'editing', video_urls: [source], duration: 6, resolution: '480p' }, 'u', new Map([[source, 'src-uuid']]));
    expect(edit).toMatchObject({ duration: 'auto', resolution: '480p', inputs: { video: 'src-uuid' }, settings: { operation: 'edit' } });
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

  it('translates Kling elements, their prompt names, shots and the intelligent shot type', () => {
    const task = runwareTask('klingai:kling-video@3-standard', KLING_STANDARD, {
      image_url: 'https://a/1.png', prompt: '@Element1 meets @Element2', duration: 5,
      elements: [{ frontal_image_url: 'https://a/f.png', reference_image_urls: ['https://a/r.png'] }, { video_url: 'data:video/mp4;base64,AAAA' }],
    }, 'u', new Map([['data:video/mp4;base64,AAAA', 'clip-uuid']]));
    expect(task).toMatchObject({
      positivePrompt: '<<<element_1>>> meets <<<element_2>>>',
      inputs: {
        frameImages: ['https://a/1.png'],
        elements: [
          { id: 'element_1', description: 'Element 1', frontalImage: 'https://a/f.png', images: ['https://a/r.png'] },
          { id: 'element_2', description: 'Element 2', videos: ['clip-uuid'] },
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

describe('inlineMedia', () => {
  it('lists inline videos and audio, which Runware takes only after an upload', () => {
    expect(inlineMedia(SEEDANCE, { image_url: 'data:image/png;base64,AA', video_urls: ['data:video/mp4;base64,BB', 'https://a/v.mp4'], audio_urls: ['data:audio/mpeg;base64,CC'] }))
      .toEqual(['data:video/mp4;base64,BB', 'data:audio/mpeg;base64,CC']);
    expect(inlineMedia(KLING_STANDARD, { elements: [{ video_url: 'data:video/mp4;base64,DD' }, { frontal_image_url: 'data:image/png;base64,EE' }] }))
      .toEqual(['data:video/mp4;base64,DD']);
  });
});

describe('runwareErrorReason', () => {
  it('drops account links, then falls back to the code', () => {
    expect(runwareErrorReason({ code: 'insufficientCredits', message: 'Insufficient credits, please add your credit card and top-up your balance at https://my.runware.ai/wallet' })).toBe('Insufficient credits');
    expect(runwareErrorReason({ code: 'invalidDuration', message: 'Invalid value for duration.' })).toBe('Invalid value for duration.');
    expect(runwareErrorReason({ code: 'timeoutProvider' })).toBe('timeoutProvider');
    expect(runwareErrorReason(undefined)).toBeUndefined();
  });
});

describe('create', () => {
  it('submits an async task and returns its UUID', async () => {
    const fetchMock = runwareApi();
    vi.stubGlobal('fetch', fetchMock);
    const response = await provider().handleRequest(create());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${RUNWARE_DEFAULT_BASE_URL}/v1`);
    expect(init.headers).toMatchObject({ authorization: 'Bearer seller-secret' });
    const [task] = sentTasks(fetchMock);
    expect(task).toMatchObject({ taskType: 'videoInference', model: 'bytedance:seedance@2.5', deliveryMethod: 'async', positivePrompt: 'an ant', duration: 5, width: 1280, height: 720 });
    expect(response.statusCode).toBe(200);
    expect(parse(response.body)).toEqual({ model: SERVICE, request_id: task.taskUUID, status: 'IN_QUEUE' });
  });

  it('uploads inline media first, and deletes it once the job is delivered', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== `${RUNWARE_DEFAULT_BASE_URL}/v1`) return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4' } });
      const [task] = JSON.parse(init!.body as string);
      if (task.taskType === 'mediaStorage') return runware({ data: [{ operation: task.operation, mediaUUID: 'audio-uuid' }] });
      if (task.taskType === 'getResponse') return runware({ data: [{ taskUUID: task.taskUUID, status: 'success', videoURL: 'https://vm.example/v.mp4' }] });
      return runware({ data: [{ taskUUID: task.taskUUID }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const p = provider();
    const created = await p.handleRequest(create({ model: SERVICE, prompt: 'x', audio_urls: ['data:audio/mpeg;base64,AAAA'], duration: 5, resolution: '720p' }));
    expect(created.statusCode).toBe(200);
    expect(sentTasks(fetchMock, 0)[0]).toMatchObject({ taskType: 'mediaStorage', operation: 'upload', media: 'data:audio/mpeg;base64,AAAA' });
    expect(sentTasks(fetchMock, 1)[0].inputs).toEqual({ referenceAudios: ['audio-uuid'] });
    const requestId = parse(created.body).request_id;
    const req = request('/fal/v1/video/retrieve', { model: SERVICE, request_id: requestId }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
    expect((await stream(p, req)).statusCode).toBe(200);
    const apiTasks = () => fetchMock.mock.calls
      .map(call => call as unknown as [string, RequestInit | undefined])
      .filter(([url]) => url.endsWith('/v1'))
      .map(([, init]) => JSON.parse(init!.body as string)[0]);
    await vi.waitFor(() => expect(apiTasks().find(task => task.operation === 'delete')).toMatchObject({ taskType: 'mediaStorage', media: 'audio-uuid' }));
  });

  it('deletes what it uploaded, in one request, when the create is refused', async () => {
    let stored = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const [task] = JSON.parse(init!.body as string);
      if (task.taskType === 'mediaStorage') return runware({ data: [{ operation: task.operation, mediaUUID: `audio-${++stored}` }] });
      return runware({ data: [], errors: [{ code: 'invalidDuration', message: 'Reference audio must be 2 to 30 seconds.' }] }, 400);
    });
    vi.stubGlobal('fetch', fetchMock);
    const response = await provider().handleRequest(create({ model: SERVICE, prompt: 'x', audio_urls: ['data:audio/mpeg;base64,AAAA', 'data:audio/mpeg;base64,BBBB'], duration: 5, resolution: '720p' }));
    expect(response.statusCode).toBe(400);
    expect(parse(response.body).error.message).toContain('Reference audio');
    await vi.waitFor(() => expect(fetchMock.mock.calls.map(call => tasksOf(call)).find(tasks => tasks[0].operation === 'delete')).toEqual([
      expect.objectContaining({ taskType: 'mediaStorage', operation: 'delete', media: expect.stringMatching(/^audio-/) }),
      expect.objectContaining({ taskType: 'mediaStorage', operation: 'delete', media: expect.stringMatching(/^audio-/) }),
    ]));
  });

  it('refuses reference videos, edits and extensions the price does not cover, before payment', async () => {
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

  it('answers 402 when the Runware account is out of credit', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [], errors: [{ code: 'insufficientCredits', message: 'Insufficient credits, please top up at https://my.runware.ai/wallet' }] }, 400)));
    const response = await provider().handleRequest(create());
    expect(response.statusCode).toBe(402);
    expect(parse(response.body).error.code).toBe('upstream_out_of_credit');
    expect(Buffer.from(response.body).toString()).not.toContain('runware.ai');
    const upload = await provider().handleRequest(create({ model: SERVICE, prompt: 'x', audio_urls: ['data:audio/mpeg;base64,AAAA'], duration: 5, resolution: '720p' }));
    expect(upload.statusCode).toBe(402);
  });

  it('passes a refusal on with its reason', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [], errors: [{ code: 'invalidDuration', message: 'Invalid value for duration.' }] }, 400)));
    const response = await provider().handleRequest(create());
    expect(response.statusCode).toBe(400);
    expect(parse(response.body).error).toEqual({ code: 'runware_request_rejected', message: 'Invalid value for duration.' });
  });

  it('answers 502 on a rejected key, a server error, a missing acknowledgment or a network failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ errors: [{ code: 'invalidApiKey', message: 'Invalid API key.' }] }, 401)));
    expect((await provider().handleRequest(create())).statusCode).toBe(502);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('oops', { status: 500 })));
    expect((await provider().handleRequest(create())).statusCode).toBe(502);
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [] })));
    expect((await provider().handleRequest(create())).statusCode).toBe(502);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    expect((await provider().handleRequest(create())).statusCode).toBe(502);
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
    const response = await stream(accepted());
    expect(sentTasks(fetchMock)).toEqual([{ taskType: 'getResponse', taskUUID: TASK }]);
    expect(parse(response.body)).toEqual({ status: 'IN_PROGRESS' });
  });

  it('reports a task with no result yet as queued', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [] })));
    expect(parse((await stream(accepted())).body)).toEqual({ status: 'IN_QUEUE' });
  });

  it('reports a failed task as FAILED with the reason', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [], errors: [{ code: 'timeoutProvider', status: 'error', message: 'The external provider did not respond.', taskUUID: TASK }] })));
    const response = await stream(accepted());
    expect(response.statusCode).toBe(200);
    expect(parse(response.body)).toEqual({ status: 'FAILED', error: 'The external provider did not respond.' });
  });

  it.each([
    ['an out-of-credit account', () => runware({ data: [], errors: [{ code: 'insufficientCredits', message: 'Insufficient credits', taskUUID: TASK }] }, 400)],
    ['a rejected key', () => runware({ errors: [{ code: 'invalidApiKey', taskUUID: 'N/A' }] }, 401)],
    ['a server error', () => new Response('busy', { status: 503 })],
  ])('keeps the job open on %s', async (_name, answer) => {
    vi.stubGlobal('fetch', vi.fn(async () => answer()));
    const response = await stream(accepted());
    expect(response.statusCode).toBe(502);
    expect(parse(response.body).status).not.toBe('FAILED');
  });

  it('ends an accepted job Runware no longer knows as FAILED, so its payment channel is released', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [], errors: [{ code: 'taskNotFound', message: 'Task not found', taskUUID: TASK }] }, 400)));
    const response = await stream(accepted());
    expect(response.statusCode).toBe(200);
    expect(parse(response.body)).toEqual({ status: 'FAILED', error: 'Runware no longer has this job' });
  });

  it('keeps an expired job open on an unreadable answer, and delivers it on the next good one', async () => {
    const p = accepted(JOB_DEADLINE_MS + 1);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>busy</html>', { status: 200 })));
    const unreadable = await stream(p);
    expect(unreadable.statusCode).toBe(502);
    expect(parse(unreadable.body).status).not.toBe('FAILED');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === `${RUNWARE_DEFAULT_BASE_URL}/v1`
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.example/v.mp4' }] })
      : new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4' } })));
    expect((await stream(p)).statusCode).toBe(200);
  });

  it('streams the finished video without sending the seller key to the result URL', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => url === `${RUNWARE_DEFAULT_BASE_URL}/v1`
      ? runware({ data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'success', videoURL: 'https://vm.example/video.mp4', cost: 1.15 }] })
      : new Response(Buffer.from('mp4-bytes'), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '9' } }));
    vi.stubGlobal('fetch', fetchMock);
    const chunks: Uint8Array[] = [];
    const response = await stream(accepted(), retrieve(), { onResponseChunk(chunk) { if (chunk.data.length > 0) chunks.push(chunk.data); } });
    expect(response.statusCode).toBe(200);
    expect(Buffer.concat(chunks).toString()).toBe('mp4-bytes');
    expect(fetchMock.mock.calls[0]![1]?.headers).toMatchObject({ authorization: 'Bearer seller-secret' });
    expect(fetchMock.mock.calls[1]![0]).toBe('https://vm.example/video.mp4');
    expect(JSON.stringify(fetchMock.mock.calls[1]![1]?.headers)).not.toContain('seller-secret');
  });

  it('refuses a result that is not https', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ data: [{ taskUUID: TASK, status: 'success', videoURL: 'http://vm.example/video.mp4' }] })));
    expect((await stream(accepted())).statusCode).toBe(502);
  });

  it('requires a streaming download', async () => {
    const req = request('/fal/v1/video/retrieve', { model: SERVICE, request_id: TASK }, { 'x-antseed-service': SERVICE });
    expect((await stream(provider(), req)).statusCode).toBe(400);
  });
});

describe('jobs across restarts and deadlines', () => {
  it('answers 404 for a job this seller never accepted, without asking Runware', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect((await stream(provider())).statusCode).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['still processing', { data: [{ taskType: 'videoInference', taskUUID: TASK, status: 'processing' }] }],
    ['never queued', { data: [] }],
  ])('ends a job %s past the deadline as FAILED', async (_name, answer) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => runware(answer)));
    expect(parse((await stream(accepted(JOB_DEADLINE_MS - 60_000))).body).status).not.toBe('FAILED');
    const late = await stream(accepted(JOB_DEADLINE_MS + 1));
    expect(late.statusCode).toBe(200);
    expect(parse(late.body)).toMatchObject({ status: 'FAILED', error: expect.stringContaining('60 minutes') });
  });

  it('deletes a job\'s uploaded inputs after a seller restart, once the buyer fetches the video', async () => {
    const dir = dataDirWith();
    let deleteTasks: { taskUUID: string; media: string }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== `${RUNWARE_DEFAULT_BASE_URL}/v1`) return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4' } });
      const tasks = JSON.parse(init!.body as string);
      const [task] = tasks;
      if (task.operation === 'upload') return runware({ data: [{ operation: 'upload', mediaUUID: 'audio-uuid' }] });
      if (task.operation === 'delete') {
        deleteTasks = tasks;
        return runware({ data: [{ taskType: 'mediaStorage', taskUUID: task.taskUUID, operation: 'delete', mediaUUID: task.media, status: 'deleted' }] });
      }
      if (task.taskType === 'getResponse') return runware({ data: [{ taskUUID: task.taskUUID, status: 'success', videoURL: 'https://vm.example/v.mp4' }] });
      return runware({ data: [{ taskUUID: task.taskUUID }] });
    }));
    const created = await provider({ ANTSEED_DATA_DIR: dir }).handleRequest(create({ model: SERVICE, prompt: 'x', audio_urls: ['data:audio/mpeg;base64,AAAA'], duration: 5, resolution: '720p' }));
    const requestId = parse(created.body).request_id;
    expect(savedJobs(dir)[requestId]).toMatchObject({ media: ['audio-uuid'], ended: false });

    const restarted = provider({ ANTSEED_DATA_DIR: dir });
    const req = request('/fal/v1/video/retrieve', { model: SERVICE, request_id: requestId }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
    expect((await stream(restarted, req)).statusCode).toBe(200);
    await vi.waitFor(() => expect(savedJobs(dir)[requestId]).toMatchObject({ media: [], ended: true }));
    expect(deleteTasks).toEqual([expect.objectContaining({ taskType: 'mediaStorage', operation: 'delete', media: 'audio-uuid' })]);
  });

  it('keeps inputs Runware did not confirm deleted, and counts unknown media as gone', async () => {
    const dir = dataDirWith({ [TASK]: { acceptedAt: Date.now(), media: ['kept-uuid', 'gone-uuid', 'unknown-uuid'], ended: false } });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== `${RUNWARE_DEFAULT_BASE_URL}/v1`) return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4' } });
      const tasks = JSON.parse(init!.body as string) as { taskType: string; taskUUID: string; media?: string }[];
      if (tasks[0]!.taskType === 'getResponse') return runware({ data: [{ taskUUID: TASK, status: 'success', videoURL: 'https://vm.example/v.mp4' }] });
      const byMedia = Object.fromEntries(tasks.map(task => [task.media, task.taskUUID]));
      return runware({
        data: [{ taskType: 'mediaStorage', taskUUID: byMedia['gone-uuid'], operation: 'delete', mediaUUID: 'gone-uuid', status: 'deleted' }],
        errors: [
          { code: 'mediaNotFound', message: 'No media found', taskUUID: byMedia['unknown-uuid'] },
          { code: 'serverError', message: 'Try again', taskUUID: byMedia['kept-uuid'] },
        ],
      }, 207);
    }));
    const req = request('/fal/v1/video/retrieve', { model: SERVICE, request_id: TASK }, { 'x-antseed-service': SERVICE, 'x-antseed-video-download': 'video-stream-v1' });
    expect((await stream(provider({ ANTSEED_DATA_DIR: dir }), req)).statusCode).toBe(200);
    await vi.waitFor(() => expect(savedJobs(dir)[TASK]).toMatchObject({ media: ['kept-uuid'], ended: true }));
  });

  it('stores at most three inputs at once', async () => {
    let storing = 0;
    let most = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const [task] = JSON.parse(init!.body as string);
      if (task.operation === 'upload') {
        storing += 1; most = Math.max(most, storing);
        await new Promise(resolve => setTimeout(resolve, 5));
        storing -= 1;
        return runware({ data: [{ operation: 'upload', mediaUUID: `stored-${task.media.slice(-4)}` }] });
      }
      return runware({ data: [{ taskUUID: task.taskUUID }] });
    }));
    const audio = ['AAAA', 'BBBB', 'CCCC', 'DDDD', 'EEEE', 'FFFF'].map(b64 => `data:audio/mpeg;base64,${b64}`);
    const response = await provider().handleRequest(create({ model: SERVICE, prompt: 'x', audio_urls: audio, duration: 5, resolution: '720p' }));
    expect(response.statusCode).toBe(200);
    expect(most).toBe(3);
  });
});

describe('checkUpstreamAccount', () => {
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
