import { describe, expect, it } from 'vitest';
import { checkRunwareCreate, RUNWARE_VIDEO_MODELS, runwareTask, type RunwareVideoModel } from './translate.js';

/** Why `checkRunwareCreate` refuses a create, or null when it takes it. */
function runwareRequestProblem(model: RunwareVideoModel, input: Record<string, unknown>): string | null {
  const checked = checkRunwareCreate(model, input);
  return 'problem' in checked ? checked.problem : null;
}

// The request checks and the task built from a create, apart from the provider's network, timers and saved state.
const SEEDANCE = RUNWARE_VIDEO_MODELS['bytedance:seedance@2.5']!;
const SEEDANCE_2_0 = RUNWARE_VIDEO_MODELS['bytedance:seedance@2.0']!;
const SEEDANCE_FAST = RUNWARE_VIDEO_MODELS['bytedance:seedance@2.0-fast']!;
const KLING_STANDARD = RUNWARE_VIDEO_MODELS['klingai:kling-video@3-standard']!;

/** The task a create that passes the checks is sent as, built from what they checked. */
const checkedTask = (air: string, model: RunwareVideoModel, input: Record<string, unknown>, taskUUID: string) => {
  const checked = checkRunwareCreate(model, input);
  if ('problem' in checked) throw new Error(checked.problem);
  return runwareTask(air, model, checked.create, taskUUID);
};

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
    expect(checkedTask('bytedance:seedance@2.0', SEEDANCE_2_0, { prompt: 'x', duration: 5, resolution: '720p', seed: 7 }, 'u')).not.toHaveProperty('seed');
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, seed: 7 })).toBeNull();
    expect(checkedTask('klingai:kling-video@3-standard', KLING_STANDARD, { prompt: 'x', duration: 5, seed: 7 }, 'u')).not.toHaveProperty('seed');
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

  it('refuses a frame field that is not a URL, which would be left out of a paid video', () => {
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, start_image_url: 'https://example.com/a.png', end_image_url: ['https://example.com/b.png'] })).toBe('end_image_url must be a URL');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, image_url: '' })).toBe('image_url must be a URL');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, start_image_url: { url: 'https://example.com/a.png' } })).toBe('start_image_url must be a URL');
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, start_image_url: 'https://example.com/a.png', end_image_url: null })).toBeNull();
  });

  it('refuses two different first frames, since only one is sent', () => {
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, start_image_url: 'https://example.com/a.png', image_url: 'https://example.com/b.png' })).toBe('send start_image_url or image_url, not both');
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, start_image_url: 'https://example.com/a.png', image_url: 'https://example.com/a.png' })).toBeNull();
  });

  it('refuses a task or draft that is not its plain type, which would fall back to the default unseen', () => {
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, task: ['editing'] })).toBe('task must be reference, auto, editing or extension');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, resolution: '480p', draft: 'true' })).toBe('draft must be true or false');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, task: null })).toBe('task must be reference, auto, editing or extension');
    expect(runwareRequestProblem(SEEDANCE, { prompt: 'x', duration: 5, resolution: '480p', draft: null })).toBe('draft must be true or false');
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
    expect(checkedTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'an ant', duration: '5s', resolution: '720p', generate_audio: false, seed: 7 }, 'u')).toEqual({
      taskType: 'videoInference', taskUUID: 'u', model: 'bytedance:seedance@2.5', deliveryMethod: 'async', includeCost: true,
      positivePrompt: 'an ant', duration: 5, width: 1280, height: 720, seed: 7, settings: { audio: false },
    });
  });

  it('sends the model\'s size for an aspect ratio, and the default size for auto', () => {
    expect(checkedTask('bytedance:seedance@2.0', SEEDANCE_2_0, { prompt: 'x', duration: 5, resolution: '480p', aspect_ratio: '9:16' }, 'u')).toMatchObject({ width: 496, height: 864 });
    expect(checkedTask('bytedance:seedance@2.0', SEEDANCE_2_0, { prompt: 'x', duration: 5, resolution: '1080p', aspect_ratio: 'auto' }, 'u')).toMatchObject({ width: 1920, height: 1080 });
  });

  it('sends frames with the resolution, or with a size where the model takes one beside them', () => {
    const task = checkedTask('bytedance:seedance@2.5', SEEDANCE, { start_image_url: 'https://a/1.png', end_image_url: 'https://a/2.png', duration: 5, resolution: '1080p' }, 'u');
    expect(task).toMatchObject({ resolution: '1080p', inputs: { frameImages: ['https://a/1.png', 'https://a/2.png'] } });
    expect(task).not.toHaveProperty('width');
    const sized = checkedTask('bytedance:seedance@2.0', SEEDANCE_2_0, { image_url: 'data:image/png;base64,AAAA', aspect_ratio: '1:1', duration: 5, resolution: '480p' }, 'u');
    expect(sized).toMatchObject({ width: 640, height: 640, inputs: { frameImages: ['data:image/png;base64,AAAA'] } });
    expect(sized).not.toHaveProperty('resolution');
  });

  it('sends the reference videos billing counts, from whichever of the two names lists any', () => {
    expect(checkedTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'x', reference_video_urls: [], video_urls: ['https://a/v.mp4'], duration: 5, resolution: '480p' }, 'u').inputs)
      .toEqual({ referenceVideos: ['https://a/v.mp4'] });
  });

  it('sends reference images, videos and audio as given, inline or by URL', () => {
    const task = checkedTask('bytedance:seedance@2.5', SEEDANCE, {
      prompt: 'x', image_urls: ['https://a/1.png'], video_urls: ['https://a/v.mp4'], audio_urls: ['data:audio/mpeg;base64,AAAA'], duration: 5, resolution: '480p',
    }, 'u');
    expect(task.inputs).toEqual({ referenceImages: ['https://a/1.png'], referenceVideos: ['https://a/v.mp4'], referenceAudios: ['data:audio/mpeg;base64,AAAA'] });
  });

  it('edits a source at its own length and extends one by the paid duration', () => {
    const source = sourceMp4(6_100);
    const edit = checkedTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'night', task: 'editing', video_urls: [source], duration: 6, resolution: '480p' }, 'u');
    expect(edit).toMatchObject({ duration: 'auto', resolution: '480p', inputs: { video: source }, settings: { operation: 'edit' } });
    expect(edit).not.toHaveProperty('width');
    const extend = checkedTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'go on', task: 'extension', video_urls: ['https://a/v.mp4'], duration: 4, resolution: '480p' }, 'u');
    expect(extend).toMatchObject({ duration: 4, resolution: '480p', inputs: { video: 'https://a/v.mp4' }, settings: { operation: 'extend' } });
    expect(extend).not.toHaveProperty('width');
  });

  it('sends a draft and the high bitrate', () => {
    expect(checkedTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'x', duration: 5, resolution: '480p', draft: true, bitrate_mode: 'high' }, 'u'))
      .toMatchObject({ outputQuality: 99, settings: { draft: true } });
  });

  it('turns Kling sound on unless the create turns it off, as fal does', () => {
    expect(checkedTask('klingai:kling-video@3-standard', KLING_STANDARD, { prompt: 'x', negative_prompt: 'blur', duration: 5, cfg_scale: 0.7 }, 'u')).toEqual({
      taskType: 'videoInference', taskUUID: 'u', model: 'klingai:kling-video@3-standard', deliveryMethod: 'async', includeCost: true,
      positivePrompt: 'x', negativePrompt: 'blur', duration: 5, width: 1280, height: 720, providerSettings: { klingai: { sound: true } },
    });
    expect(checkedTask('klingai:kling-video@3-standard', KLING_STANDARD, { prompt: 'x', duration: 5, generate_audio: false, aspect_ratio: '9:16' }, 'u'))
      .toMatchObject({ width: 720, height: 1280, providerSettings: { klingai: { sound: false } } });
  });

  it('sends Kling the same output quality as Seedance (Runware prices it the same: measured at the plain per-second rate)', () => {
    expect(checkedTask('klingai:kling-video@3-standard', KLING_STANDARD, { prompt: 'x', duration: 5, bitrate_mode: 'high', output_format: 'mp4', codec: 'H264' }, 'u'))
      .toMatchObject({ outputQuality: 99 });
    expect(runwareRequestProblem(KLING_STANDARD, { prompt: 'x', duration: 5, output_format: 'webm' })).toContain('output_format must be mp4');
  });

  it('translates Kling elements, their prompt names, shots and the intelligent shot type', () => {
    const task = checkedTask('klingai:kling-video@3-standard', KLING_STANDARD, {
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
    expect(checkedTask('klingai:kling-video@3-standard', KLING_STANDARD, { duration: 5, multi_prompt: [{ prompt: 'a @Element1', duration: '2' }, { prompt: 'b', duration: 3 }] }, 'u'))
      .toMatchObject({ providerSettings: { klingai: { sound: true, multiPrompt: [{ prompt: 'a <<<element_1>>>', duration: 2 }, { prompt: 'b', duration: 3 }] } } });
    expect(checkedTask('klingai:kling-video@3-standard', KLING_STANDARD, { prompt: 'x', duration: 5, shot_type: 'intelligent' }, 'u'))
      .toMatchObject({ providerSettings: { klingai: { shotType: 'intelligence' } } });
  });

  it('never forwards fields it does not translate', () => {
    expect(checkedTask('bytedance:seedance@2.5', SEEDANCE, { prompt: 'x', duration: 5, num_videos: 4, webhook_url: 'https://a', return_last_frame: true }, 'u')).toEqual({
      taskType: 'videoInference', taskUUID: 'u', model: 'bytedance:seedance@2.5', deliveryMethod: 'async', includeCost: true,
      positivePrompt: 'x', duration: 5, width: 1280, height: 720,
    });
  });
});
