import { randomUUID } from 'node:crypto';
import type { AntseedProviderPlugin, Provider, ProviderRequestRefusal, SerializedHttpRequest, ServiceCapabilities, UpstreamAccountStatus } from '@antseed/node';
import { MAX_SERVICE_NAME_LENGTH, VIDEO_DOWNLOAD_STREAM_HEADER, VIDEO_DOWNLOAD_STREAM_VERSION, isContentFreeLogging } from '@antseed/node';
import {
  REFERENCE_VIDEO_FIELDS as REFERENCE_VIDEO_FIELDS_BY_PROTOCOL,
  VIDEO_SOURCE_FIELDS,
  nativeVideoRoute,
  parseJsonObject,
  referenceVideoPriceProblem,
  requestService,
  videoSourceLengthProblem,
} from '@antseed/api-adapter';
import {
  buildServiceApiProtocols,
  parseCsv,
  parseServiceAliasMap,
  parseServiceCapabilitiesJson,
  parseServiceUnitBillingModelsJson,
  MAX_VIDEO_DOWNLOADS_CONFIG_FIELD,
  createVideoResponseStreamer,
  firstVideoField as firstString,
  parseMaxVideoDownloads,
  videoDurationSeconds as durationSeconds,
  readVideoJson as readJson,
  videoDownloadError as error,
  videoDownloadSignal,
  videoJsonResponse as json,
  videoSubmitTimeoutMs,
} from '@antseed/provider-core';
import { JOB_DEADLINE_MS, RunwareJobs } from './jobs.js';

export { JOB_DEADLINE_MS, JOBS_FILE } from './jobs.js';

export const RUNWARE_DEFAULT_BASE_URL = 'https://api.runware.ai';

/**
 * Antseed's queue paths and request shape for video, which buyers already speak.
 * The seller translates them to Runware's task API.
 */
const PROTOCOL = 'fal-video';
const API_PATH = '/v1';
const HEALTH_CHECK_TIMEOUT_MS = 15_000;
/** Inline inputs stored in Runware at once, across all creates. */
const MAX_PARALLEL_UPLOADS = 3;
/** How often stored inputs of ended or abandoned jobs are deleted again after a failed delete. */
const SWEEP_INTERVAL_MS = 10 * 60_000;

/** Width and height by resolution, then aspect ratio, as each model's schema lists them. */
type Dimensions = Readonly<Record<string, Readonly<Record<string, readonly [number, number]>>>>;

interface RunwareVideoModel {
  /** Request shape: Seedance takes `resolution` and `settings`; Kling takes only sizes and `providerSettings.klingai`. */
  family: 'seedance' | 'kling';
  dimensions: Dimensions;
  /** Resolution Runware renders when a create names none. */
  defaultResolution: string;
  /** Whether a size can go beside frame images (Seedance 2.0). Otherwise the video keeps the image's ratio. */
  sizeWithFrames?: boolean;
  /** Seedance 2.5 only: draft previews, `seed`, and editing or extending a source video. */
  seedance25?: boolean;
  /** Seedance: the most reference images, videos and audio Runware takes in one create. */
  maxReferences?: { images: number; videos: number; audios: number };
}

const SEEDANCE_720P = { '16:9': [1280, 720], '4:3': [1112, 834], '1:1': [960, 960], '3:4': [834, 1112], '9:16': [720, 1280], '21:9': [1470, 630] } as const;
const SEEDANCE_1080P = { '16:9': [1920, 1080], '4:3': [1664, 1248], '1:1': [1440, 1440], '3:4': [1248, 1664], '9:16': [1080, 1920], '21:9': [2206, 946] } as const;
const SEEDANCE_2_0_480P = { '16:9': [864, 496], '4:3': [752, 560], '1:1': [640, 640], '3:4': [560, 752], '9:16': [496, 864], '21:9': [992, 432] } as const;

/**
 * The Runware models this plugin can price and translate, by AIR. A model's
 * request shape and sizes differ by family, so an unlisted model is refused
 * at start instead of being sent a shape it may misread.
 */
export const RUNWARE_VIDEO_MODELS: Readonly<Record<string, RunwareVideoModel>> = {
  'bytedance:seedance@2.5': {
    family: 'seedance',
    defaultResolution: '720p',
    seedance25: true,
    maxReferences: { images: 30, videos: 10, audios: 10 },
    dimensions: {
      '480p': { '16:9': [854, 480], '4:3': [752, 560], '1:1': [640, 640], '3:4': [560, 752], '9:16': [480, 854], '21:9': [992, 432] },
      '720p': SEEDANCE_720P,
      '1080p': SEEDANCE_1080P,
      '4k': { '16:9': [3840, 2160], '4:3': [3326, 2494], '1:1': [2880, 2880], '3:4': [2494, 3326], '9:16': [2160, 3840], '21:9': [4398, 1886] },
    },
  },
  'bytedance:seedance@2.0': {
    family: 'seedance',
    defaultResolution: '720p',
    sizeWithFrames: true,
    maxReferences: { images: 9, videos: 3, audios: 3 },
    dimensions: {
      '480p': SEEDANCE_2_0_480P,
      '720p': SEEDANCE_720P,
      '1080p': SEEDANCE_1080P,
      '4k': { '16:9': [3840, 2160], '4:3': [3326, 2494], '1:1': [2880, 2880], '3:4': [2496, 3328], '9:16': [2160, 3840], '21:9': [4398, 1886] },
    },
  },
  'bytedance:seedance@2.0-fast': {
    family: 'seedance',
    defaultResolution: '720p',
    sizeWithFrames: true,
    maxReferences: { images: 9, videos: 3, audios: 3 },
    dimensions: { '480p': SEEDANCE_2_0_480P, '720p': SEEDANCE_720P },
  },
  'klingai:kling-video@3-standard': {
    family: 'kling',
    defaultResolution: '720p',
    dimensions: { '720p': { '16:9': [1280, 720], '1:1': [960, 960], '9:16': [720, 1280] } },
  },
  'klingai:kling-video@3-pro': {
    family: 'kling',
    defaultResolution: '1080p',
    dimensions: { '1080p': { '16:9': [1920, 1080], '1:1': [1440, 1440], '9:16': [1080, 1920] } },
  },
};

const COMMON_PARAMETERS = ['aspect_ratio', 'audio', 'duration', 'end_image_url', 'generate_audio', 'image_url', 'prompt', 'start_image_url'];
const SEEDANCE_PARAMETERS = [
  ...COMMON_PARAMETERS, 'audio_urls', 'bitrate_mode', 'codec', 'image_urls', 'output_format', 'reference_audio_urls',
  'reference_image_urls', 'reference_video_urls', 'resolution', 'video_urls',
];

/** Request fields the seller translates for a model, announced to buyers unless the seller configured its own list. */
export function supportedParameters(model: RunwareVideoModel): string[] {
  const fields = model.family === 'kling'
    ? [...COMMON_PARAMETERS, 'elements', 'multi_prompt', 'negative_prompt', 'shot_type']
    : [...SEEDANCE_PARAMETERS, ...(model.seedance25 ? ['draft', 'seed', 'task'] : [])];
  return fields.sort();
}

/** Fields that carry reference videos, as billing reads them: a create with one is priced with `reference_video: "true"`. */
const REFERENCE_VIDEO_FIELDS = REFERENCE_VIDEO_FIELDS_BY_PROTOCOL[PROTOCOL];
/** Seedance-only inputs, refused by Kling services. */
const SEEDANCE_ONLY_INPUTS = ['reference_image_urls', 'image_urls', ...REFERENCE_VIDEO_FIELDS, 'reference_audio_urls', 'audio_urls', 'draft', 'task', 'seed'];
/** Kling-only inputs, refused by Seedance services. */
const KLING_ONLY_INPUTS = ['elements', 'multi_prompt', 'shot_type'];

const FIRST_FRAME_FIELDS = ['start_image_url', 'image_url'];
const LAST_FRAME_FIELDS = ['end_image_url'];
const REFERENCE_IMAGE_FIELDS = ['reference_image_urls', 'image_urls'];
const REFERENCE_AUDIO_FIELDS = ['reference_audio_urls', 'audio_urls'];
const DEFAULT_ASPECT_RATIO = '16:9';
const TASKS = new Set(['reference', 'auto', 'editing', 'extension']);
const KLING_MAX_ELEMENTS_WITH_FRAME = 3;
const KLING_MAX_SHOTS = 6;

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function stringList(input: Record<string, unknown>, fields: readonly string[]): string[] {
  for (const field of fields) {
    const value = input[field];
    if (Array.isArray(value)) return value.filter((url): url is string => typeof url === 'string' && url.length > 0);
  }
  return [];
}

function resolutionOf(input: Record<string, unknown>, model: RunwareVideoModel): string {
  return typeof input.resolution === 'string' ? input.resolution.toLowerCase() : model.defaultResolution;
}

/** The requested aspect ratio, or undefined for none or fal's `auto` (Runware's default size). */
function aspectRatioOf(input: Record<string, unknown>): string | undefined {
  return typeof input.aspect_ratio === 'string' && input.aspect_ratio !== 'auto' ? input.aspect_ratio : undefined;
}

/** The sizes a model lists at a resolution, from its own table only: a name like `constructor` is no resolution. */
function sizesAt(model: RunwareVideoModel, resolution: string): Readonly<Record<string, readonly [number, number]>> | undefined {
  return Object.hasOwn(model.dimensions, resolution) ? model.dimensions[resolution] : undefined;
}

/** The width and height for a resolution and ratio (16:9 when none), from the model's own table only. */
function sizeOf(model: RunwareVideoModel, resolution: string, aspectRatio: string | undefined): readonly [number, number] | undefined {
  const sizes = sizesAt(model, resolution);
  const ratio = aspectRatio ?? DEFAULT_ASPECT_RATIO;
  return sizes && Object.hasOwn(sizes, ratio) ? sizes[ratio] : undefined;
}

function audioOf(input: Record<string, unknown>): boolean | undefined {
  const audio = input.generate_audio ?? input.audio;
  return typeof audio === 'boolean' ? audio : undefined;
}

function taskOf(input: Record<string, unknown>): string {
  return typeof input.task === 'string' ? input.task : 'reference';
}

/** A source to edit or extend: fal's reference-to-video sends it as the one entry of `video_urls`. */
function sourceVideoTask(input: Record<string, unknown>): 'edit' | 'extend' | undefined {
  const task = taskOf(input);
  return task === 'editing' ? 'edit' : task === 'extension' ? 'extend' : undefined;
}

/** One frame is the first, two are the first and the last. */
function frameImagesOf(input: Record<string, unknown>): string[] {
  const firstFrame = firstString(input, FIRST_FRAME_FIELDS);
  const lastFrame = firstString(input, LAST_FRAME_FIELDS);
  return firstFrame ? [firstFrame, ...(lastFrame ? [lastFrame] : [])] : [];
}

interface KlingElement { frontal_image_url?: unknown; reference_image_urls?: unknown; video_url?: unknown }
interface KlingShot { prompt?: unknown; duration?: unknown }

function klingElements(input: Record<string, unknown>): KlingElement[] {
  return Array.isArray(input.elements) ? input.elements.filter((e): e is KlingElement => typeof e === 'object' && e !== null) : [];
}

/** fal names an element `@Element1` in a prompt; Runware `<<<element_1>>>`. */
function klingPrompt(prompt: string): string {
  return prompt.replace(/@Element(\d+)/g, '<<<element_$1>>>');
}

function klingElementProblem(elements: KlingElement[], hasFrame: boolean): string | null {
  if (elements.length === 0) return null;
  if (!hasFrame) return 'elements need a start image (start_image_url or image_url)';
  if (elements.length > KLING_MAX_ELEMENTS_WITH_FRAME) return `at most ${KLING_MAX_ELEMENTS_WITH_FRAME} elements are supported`;
  let videos = 0;
  for (const element of elements) {
    const hasVideo = typeof element.video_url === 'string' && element.video_url.length > 0;
    const hasImage = typeof element.frontal_image_url === 'string' && element.frontal_image_url.length > 0;
    if (hasVideo === hasImage) return 'each element needs either frontal_image_url or video_url';
    if (hasVideo) videos += 1;
  }
  return videos > 1 ? 'only one element can have a video' : null;
}

function klingShotProblem(input: Record<string, unknown>, duration: number): string | null {
  if (!present(input.multi_prompt)) return null;
  const shots = input.multi_prompt;
  if (!Array.isArray(shots) || shots.length === 0 || shots.length > KLING_MAX_SHOTS) return `multi_prompt must list 1 to ${KLING_MAX_SHOTS} shots`;
  if (typeof input.prompt === 'string' && input.prompt.length > 0) return 'send either prompt or multi_prompt, not both';
  if (input.shot_type === 'intelligent') return 'shot_type intelligent cannot be combined with multi_prompt';
  let total = 0;
  for (const shot of shots as KlingShot[]) {
    const seconds = durationSeconds(shot?.duration);
    if (typeof shot?.prompt !== 'string' || !shot.prompt || seconds === undefined) return 'each multi_prompt shot needs a prompt and a whole-second duration';
    total += seconds;
  }
  return total === duration ? null : `multi_prompt durations must add up to duration (${duration})`;
}

function seedanceProblem(model: RunwareVideoModel, input: Record<string, unknown>, resolution: string, aspectRatio: string | undefined, hasFrame: boolean): string | null {
  // Seedance 2.5 keeps a start image's own ratio; Runware takes no size beside it.
  if (hasFrame && aspectRatio && !model.sizeWithFrames) return 'aspect_ratio must be auto with a start image: the video keeps the image\'s ratio';
  const references = { images: stringList(input, REFERENCE_IMAGE_FIELDS), videos: stringList(input, REFERENCE_VIDEO_FIELDS), audios: stringList(input, REFERENCE_AUDIO_FIELDS) };
  if (hasFrame && references.images.length + references.videos.length + references.audios.length > 0) {
    return 'a start or end image cannot be combined with reference images, videos or audio';
  }
  // Checked before payment and before any upload: each inline video or audio becomes an upstream upload.
  const max = model.maxReferences;
  if (max && references.images.length > max.images) return `at most ${max.images} reference images are supported`;
  if (max && references.videos.length > max.videos) return `at most ${max.videos} reference videos are supported`;
  if (max && references.audios.length > max.audios) return `at most ${max.audios} reference audio files are supported`;
  if (!TASKS.has(taskOf(input))) return 'task must be reference, auto, editing or extension';
  if (input.draft === true) {
    if (!model.seedance25) return 'draft is not supported by this service';
    if (resolution !== '480p') return 'draft renders at 480p: set resolution to 480p';
  }
  const sourceTask = sourceVideoTask(input);
  if (!sourceTask) return null;
  if (!model.seedance25) return `task ${taskOf(input)} is not supported by this service`;
  if (references.videos.length !== 1) return `task ${taskOf(input)} takes exactly one video in video_urls`;
  if (input.draft === true) return 'draft cannot be combined with editing or extension';
  if (aspectRatio) return 'aspect_ratio must be auto when editing or extending: the video keeps the source\'s ratio';
  // An edit is as long as its source, and the buyer pays for `duration`: it must be that length.
  return sourceTask === 'edit' ? videoSourceLengthProblem(references.videos[0], input.duration) : null;
}

/** Why a create can't be priced or served, or null. Run before any payment. */
export function runwareRequestProblem(model: RunwareVideoModel, input: Record<string, unknown>): string | null {
  // A bare source video or audio would be billed by Runware on top of the output without a price; sources go in `video_urls`.
  const notTaken = [...VIDEO_SOURCE_FIELDS, ...(model.family === 'kling' ? SEEDANCE_ONLY_INPUTS : KLING_ONLY_INPUTS)]
    .find(field => present(input[field]));
  if (notTaken) return `${notTaken} is not supported by this service`;
  // The buyer pays for `duration`, and Runware picks its own length without one.
  if (!present(input.duration)) return 'duration is required: this service is paid by the second';
  const duration = durationSeconds(input.duration);
  if (duration === undefined) return 'duration must be a whole number of seconds';
  const resolution = resolutionOf(input, model);
  const sizes = sizesAt(model, resolution);
  if (!sizes) return `resolution must be one of ${Object.keys(model.dimensions).join(', ')}`;

  // Only MP4 counts as a delivered video, so another container would never be paid for.
  if (present(input.output_format) && String(input.output_format).toLowerCase() !== 'mp4') return 'output_format must be mp4';
  if (present(input.codec) && !['auto', 'H264', 'h264'].includes(String(input.codec))) return 'codec must be auto or H264';
  if (present(input.bitrate_mode) && !['standard', 'high'].includes(String(input.bitrate_mode))) return 'bitrate_mode must be standard or high';

  const hasFrame = Boolean(firstString(input, FIRST_FRAME_FIELDS));
  if (firstString(input, LAST_FRAME_FIELDS) && !hasFrame) return 'end_image_url needs a start image (start_image_url or image_url)';
  const aspectRatio = aspectRatioOf(input);
  if (aspectRatio && !Object.hasOwn(sizes, aspectRatio) && (!hasFrame || model.sizeWithFrames)) {
    return `aspect_ratio must be one of auto, ${Object.keys(sizes).join(', ')} at ${resolution}`;
  }
  if (model.family === 'seedance') return seedanceProblem(model, input, resolution, aspectRatio, hasFrame);
  return klingElementProblem(klingElements(input), hasFrame) ?? klingShotProblem(input, duration)
    ?? (present(input.shot_type) && !['customize', 'intelligent'].includes(String(input.shot_type)) ? 'shot_type must be customize or intelligent' : null);
}

/** Inline (data URI) videos and audio in a create, which Runware takes only after an upload. */
export function inlineMedia(model: RunwareVideoModel, input: Record<string, unknown>): string[] {
  const media = model.family === 'kling'
    ? klingElements(input).map(element => element.video_url)
    : [...stringList(input, REFERENCE_VIDEO_FIELDS), ...stringList(input, REFERENCE_AUDIO_FIELDS)];
  return [...new Set(media.filter((value): value is string => typeof value === 'string' && value.startsWith('data:')))];
}

type MediaRef = (value: string) => string;

/** Kling's part of a task: sizes, elements, shots and sound under `providerSettings.klingai`. */
function klingTask(model: RunwareVideoModel, input: Record<string, unknown>, media: MediaRef): Record<string, unknown> {
  const frameImages = frameImagesOf(input);
  // Runware refuses a size beside a frame image; the video then keeps the image's ratio.
  const size = frameImages.length === 0 ? sizeOf(model, resolutionOf(input, model), aspectRatioOf(input)) : undefined;
  const elements = klingElements(input).map((element, index) => {
    const id = `element_${index + 1}`;
    if (typeof element.video_url === 'string' && element.video_url) return { id, description: `Element ${index + 1}`, videos: [media(element.video_url)] };
    const images = Array.isArray(element.reference_image_urls) ? element.reference_image_urls.filter((url): url is string => typeof url === 'string' && url.length > 0) : [];
    return { id, description: `Element ${index + 1}`, frontalImage: element.frontal_image_url, ...(images.length > 0 ? { images } : {}) };
  });
  const shots = Array.isArray(input.multi_prompt)
    ? (input.multi_prompt as KlingShot[]).map(shot => ({ prompt: klingPrompt(String(shot.prompt)), duration: durationSeconds(shot.duration) }))
    : [];
  const inputs = {
    ...(frameImages.length > 0 ? { frameImages } : {}),
    ...(elements.length > 0 ? { elements } : {}),
  };
  return {
    ...(typeof input.prompt === 'string' && input.prompt ? { positivePrompt: klingPrompt(input.prompt) } : {}),
    ...(typeof input.negative_prompt === 'string' ? { negativePrompt: input.negative_prompt } : {}),
    duration: durationSeconds(input.duration),
    ...(size ? { width: size[0], height: size[1] } : {}),
    ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
    providerSettings: {
      klingai: {
        // Sound is on unless the create turns it off, as on fal; the price of a create that leaves it out must include it.
        sound: audioOf(input) !== false,
        ...(shots.length > 0 ? { multiPrompt: shots } : {}),
        ...(input.shot_type === 'intelligent' ? { shotType: 'intelligence' } : {}),
      },
    },
  };
}

/** Seedance's part of a task: a size or `resolution`, references, a source to edit or extend, and `settings`. */
function seedanceTask(model: RunwareVideoModel, input: Record<string, unknown>, media: MediaRef): Record<string, unknown> {
  const frameImages = frameImagesOf(input);
  const resolution = resolutionOf(input, model);
  const aspectRatio = aspectRatioOf(input);
  const sourceTask = sourceVideoTask(input);
  const audio = audioOf(input);
  // Without a frame image some models (Seedance 2.0) need a size. With one, only Seedance 2.0 takes a size,
  // and only for a requested ratio; otherwise the video keeps the image's ratio and Seedance takes `resolution`.
  // An edited or extended video keeps its source's ratio, and Runware takes no size beside a source.
  const size = !sourceTask && (frameImages.length === 0 || (model.sizeWithFrames && aspectRatio)) ? sizeOf(model, resolution, aspectRatio) : undefined;
  const videos = stringList(input, REFERENCE_VIDEO_FIELDS).map(media);
  const audios = stringList(input, REFERENCE_AUDIO_FIELDS).map(media);
  const references = stringList(input, REFERENCE_IMAGE_FIELDS);
  const inputs = {
    ...(frameImages.length > 0 ? { frameImages } : {}),
    ...(references.length > 0 ? { referenceImages: references } : {}),
    ...(sourceTask ? { video: videos[0] } : videos.length > 0 ? { referenceVideos: videos } : {}),
    ...(audios.length > 0 ? { referenceAudios: audios } : {}),
  };
  const settings = {
    ...(audio !== undefined ? { audio } : {}),
    ...(input.draft === true ? { draft: true } : {}),
    ...(sourceTask ? { operation: sourceTask } : {}),
  };
  return {
    ...(typeof input.prompt === 'string' && input.prompt ? { positivePrompt: input.prompt } : {}),
    // An edit follows its source's length, which Runware takes only as `auto`; the buyer's `duration` was checked against it.
    duration: sourceTask === 'edit' ? 'auto' : durationSeconds(input.duration),
    ...(size ? { width: size[0], height: size[1] } : { resolution }),
    ...(model.seedance25 && typeof input.seed === 'number' ? { seed: input.seed } : {}),
    ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
  };
}

/**
 * Runware's `videoInference` task for an Antseed create. Call only after
 * `runwareRequestProblem` returned null. `uploaded` maps each inline video or
 * audio to the UUID Runware stored it under.
 */
export function runwareTask(
  air: string,
  model: RunwareVideoModel,
  input: Record<string, unknown>,
  taskUUID: string,
  uploaded: ReadonlyMap<string, string> = new Map(),
): Record<string, unknown> {
  const media: MediaRef = value => uploaded.get(value) ?? value;
  return {
    taskType: 'videoInference',
    taskUUID,
    model: air,
    deliveryMethod: 'async',
    includeCost: true,
    ...(String(input.bitrate_mode) === 'high' ? { outputQuality: 99 } : {}),
    ...(model.family === 'kling' ? klingTask(model, input, media) : seedanceTask(model, input, media)),
  };
}

interface RunwareError {
  code?: unknown;
  message?: unknown;
  status?: unknown;
  taskUUID?: unknown;
}

function runwareErrors(body: Record<string, unknown> | null | undefined): RunwareError[] {
  return Array.isArray(body?.errors) ? body.errors.filter((entry): entry is RunwareError => typeof entry === 'object' && entry !== null) : [];
}

function runwareData(body: Record<string, unknown> | null | undefined): Record<string, unknown>[] {
  return Array.isArray(body?.data) ? body.data.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null) : [];
}

/** A readable reason from a Runware error, without the account links Runware adds. */
export function runwareErrorReason(entry: RunwareError | undefined): string | undefined {
  const message = typeof entry?.message === 'string' ? entry.message.replace(/,?\s*(?:please\s+)?[^.,]*https?:\/\/\S+/gi, '').trim() : '';
  if (message) return message.slice(0, 500);
  return typeof entry?.code === 'string' && entry.code.trim() ? entry.code.slice(0, 500) : undefined;
}

/** Codes that describe the seller's account, not the job: the job may still finish once the seller fixes them. */
const ACCOUNT_ERROR_CODES = new Set(['insufficientCredits', 'invalidApiKey']);

class UploadError extends Error {
  constructor(readonly outOfCredit: boolean, readonly reason?: string) {
    super('Runware did not store an input');
  }
}

/** Runs at most `max` tasks at once; a finished task hands its slot straight to the next waiting one. */
function limiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    if (running < max) running += 1;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

const plugin: AntseedProviderPlugin = {
  name: 'runware-video',
  displayName: 'Runware Video',
  version: '0.1.0',
  type: 'provider',
  description: 'Relay video requests to Runware (Seedance, Kling)',
  configSchema: [
    { key: 'RUNWARE_VIDEO_BASE_URL', label: 'Runware URL', type: 'string', default: RUNWARE_DEFAULT_BASE_URL },
    { key: 'RUNWARE_VIDEO_API_KEY', label: 'Runware API Key', type: 'secret', required: true },
    { key: 'RUNWARE_VIDEO_MIN_BALANCE_USD', label: 'Minimum Balance (USD)', type: 'number', default: 0 },
    { key: 'ANTSEED_ALLOWED_SERVICES', label: 'Services', type: 'string[]', required: true },
    { key: 'ANTSEED_SERVICE_ALIAS_MAP_JSON', label: 'Service Aliases', type: 'string' },
    { key: 'ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON', label: 'Unit Pricing', type: 'string', required: true },
    { key: 'ANTSEED_SERVICE_CAPABILITIES_JSON', label: 'Capabilities', type: 'string' },
    { key: 'ANTSEED_MAX_CONCURRENCY', label: 'Concurrency', type: 'number', default: 10 },
    MAX_VIDEO_DOWNLOADS_CONFIG_FIELD,
  ],
  createProvider(config): Provider {
    const apiKey = config['RUNWARE_VIDEO_API_KEY']?.trim();
    if (!apiKey) throw new Error('RUNWARE_VIDEO_API_KEY is required');
    const baseUrl = (config['RUNWARE_VIDEO_BASE_URL']?.trim() || RUNWARE_DEFAULT_BASE_URL).replace(/\/+$/, '');
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('RUNWARE_VIDEO_BASE_URL must be an HTTP(S) URL without credentials, query, or fragment');
    }
    const apiUrl = `${baseUrl}${API_PATH}`;

    const services = parseCsv(config['ANTSEED_ALLOWED_SERVICES']);
    if (services.length === 0) throw new Error('ANTSEED_ALLOWED_SERVICES is required');
    const tooLong = services.find(service => service.length > MAX_SERVICE_NAME_LENGTH);
    if (tooLong) throw new Error(`Service ID is longer than ${MAX_SERVICE_NAME_LENGTH} characters: ${tooLong}`);
    const aliases = parseServiceAliasMap(config['ANTSEED_SERVICE_ALIAS_MAP_JSON']);
    /** Each service's Runware model (AIR) and how to talk to it, checked once here. */
    const upstreamOf = new Map<string, { air: string; model: RunwareVideoModel }>();
    for (const service of services) {
      const air = aliases?.[service.toLowerCase()] ?? service;
      const model = Object.hasOwn(RUNWARE_VIDEO_MODELS, air) ? RUNWARE_VIDEO_MODELS[air] : undefined;
      if (!model) throw new Error(`Unsupported Runware model for ${service}: ${air} (supported: ${Object.keys(RUNWARE_VIDEO_MODELS).join(', ')})`);
      upstreamOf.set(service, { air, model });
    }
    const serviceUnitBillingModels = parseServiceUnitBillingModelsJson(config['ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON']);
    const missingPricing = services.find(service => !serviceUnitBillingModels?.[service]?.[PROTOCOL]);
    if (missingPricing) throw new Error(`Missing ${PROTOCOL} unit pricing for ${missingPricing}`);
    const maxConcurrency = Number(config['ANTSEED_MAX_CONCURRENCY'] ?? 10);
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) throw new Error('ANTSEED_MAX_CONCURRENCY must be a positive integer');
    const minBalanceUsd = Number(config['RUNWARE_VIDEO_MIN_BALANCE_USD'] ?? 0);
    if (!Number.isFinite(minBalanceUsd) || minBalanceUsd < 0) throw new Error('RUNWARE_VIDEO_MIN_BALANCE_USD must be a non-negative number');
    const maxDownloads = parseMaxVideoDownloads(config);
    const configuredCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
    const authorization = `Bearer ${apiKey}`;

    const serviceCapabilities: Record<string, ServiceCapabilities> = Object.fromEntries(
      [...upstreamOf].map(([service, { model }]) => [service, { supportedParameters: supportedParameters(model), ...configuredCapabilities?.[service], outputs: ['video'] }]),
    );

    const route = (request: SerializedHttpRequest) => {
      const videoRoute = nativeVideoRoute(request);
      const requested = requestService(request);
      const upstream = requested ? upstreamOf.get(requested) : undefined;
      return { videoRoute, service: upstream ? requested : undefined, upstream };
    };

    const call = (tasks: Record<string, unknown>[], signal: AbortSignal) => fetch(apiUrl, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify(tasks),
      redirect: 'error',
      signal,
    });

    /** Deletes stored inputs in one request and returns the ones Runware confirmed gone: deleted, or no longer known to it. */
    const deleteMedia = async (mediaUUIDs: string[]): Promise<Set<string>> => {
      const deletes = mediaUUIDs.map(media => ({ taskType: 'mediaStorage', taskUUID: randomUUID(), operation: 'delete', media }));
      const response = await call(deletes, AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS));
      const body = await readJson(response);
      const gone = new Set<string>();
      for (const entry of runwareData(body)) if (entry.status === 'deleted' && typeof entry.mediaUUID === 'string') gone.add(entry.mediaUUID);
      const mediaByTask = new Map<string, string>(deletes.map(task => [task.taskUUID, task.media]));
      for (const entry of runwareErrors(body)) {
        const media = typeof entry.taskUUID === 'string' ? mediaByTask.get(entry.taskUUID) : undefined;
        if (media && entry.code === 'mediaNotFound') gone.add(media);
      }
      return gone;
    };
    const jobs = new RunwareJobs(config['ANTSEED_DATA_DIR']?.trim() || undefined, deleteMedia);
    const sweep = () => { jobs.sweep().catch(() => {}); };
    setTimeout(sweep, 0).unref();
    setInterval(sweep, SWEEP_INTERVAL_MS).unref();

    const uploadSlot = limiter(MAX_PARALLEL_UPLOADS);
    /** Stores each inline input in the seller's Runware account and returns its UUID by data URI. */
    const upload = async (inputs: string[], signal: AbortSignal): Promise<Map<string, string>> => {
      const stored = new Map<string, string>();
      const results = await Promise.allSettled(inputs.map(media => uploadSlot(async () => {
        signal.throwIfAborted();
        const response = await call([{ taskType: 'mediaStorage', taskUUID: randomUUID(), operation: 'upload', media }], signal);
        const body = await readJson(response);
        const rejection = runwareErrors(body)[0];
        const mediaUUID = runwareData(body)[0]?.mediaUUID;
        if (!response.ok || rejection || typeof mediaUUID !== 'string') {
          throw new UploadError(rejection?.code === 'insufficientCredits', response.status >= 400 && response.status < 500 && response.status !== 401 && response.status !== 403 ? runwareErrorReason(rejection) : undefined);
        }
        stored.set(media, mediaUUID);
      })));
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) {
        void jobs.discard([...stored.values()]);
        throw failed.reason;
      }
      return stored;
    };

    /**
     * Why a create can't go upstream at the service's price, or null. Runware bills reference videos,
     * edits and extensions on the input's seconds too, so they need a `reference_video: "true"` price.
     */
    const createProblem = (request: SerializedHttpRequest, service: string, model: RunwareVideoModel, body: Record<string, unknown>): ProviderRequestRefusal | null => {
      const unpriced = referenceVideoPriceProblem(request, service, serviceUnitBillingModels?.[service]?.[PROTOCOL]?.components, undefined, body);
      if (unpriced) return { statusCode: 400, code: 'unsupported_video_input', message: unpriced };
      const refused = runwareRequestProblem(model, body);
      return refused ? { statusCode: 422, code: 'invalid_video_request', message: refused } : null;
    };

    // Run before any payment, so a refused create costs the buyer nothing.
    const checkRequest = (request: SerializedHttpRequest): ProviderRequestRefusal | null => {
      const { videoRoute, service, upstream } = route(request);
      if (videoRoute?.action !== 'create' || !service || !upstream) return null;
      const body = parseJsonObject(request.body);
      return body ? createProblem(request, service, upstream.model, body) : null;
    };

    let active = 0;

    const handleRequest: Provider['handleRequest'] = async (request) => {
      const { videoRoute, service, upstream } = route(request);
      if (videoRoute?.action !== 'create' || !service || !upstream) return error(request, 400, 'unsupported_video_request', 'Unsupported video endpoint or service');
      const body = parseJsonObject(request.body);
      if (!body) return error(request, 400, 'invalid_video_request', 'Video request must be a JSON object');
      const { air, model } = upstream;
      // The seller checks this before payment too (checkRequest).
      const refused = createProblem(request, service, model, body);
      if (refused) return error(request, refused.statusCode, refused.code, refused.message);
      if (active >= maxConcurrency) return error(request, 429, 'max_concurrency', 'Max concurrency reached');
      active += 1;
      /** Inputs this create stored and still owns: deleted on the way out unless an accepted job took them over. */
      let owned: string[] = [];
      try {
        const signal = AbortSignal.timeout(videoSubmitTimeoutMs(request.body.length));
        const stored = await upload(inlineMedia(model, body), signal);
        owned = [...stored.values()];
        const taskUUID = randomUUID();
        const upstreamResponse = await call([runwareTask(air, model, body, taskUUID, stored)], signal);
        const answer = await readJson(upstreamResponse);
        const rejection = runwareErrors(answer)[0];
        if (rejection?.code === 'insufficientCredits') {
          return error(request, 402, 'upstream_out_of_credit', 'The seller\'s upstream account is out of credit');
        }
        if (upstreamResponse.status >= 400 && upstreamResponse.status < 500 && upstreamResponse.status !== 401 && upstreamResponse.status !== 403 && upstreamResponse.status !== 429) {
          return json(request, upstreamResponse.status, { error: { code: 'runware_request_rejected', message: runwareErrorReason(rejection) ?? `Runware answered HTTP ${upstreamResponse.status}` } });
        }
        const acknowledged = runwareData(answer).some(entry => entry.taskUUID === taskUUID);
        if (!upstreamResponse.ok || rejection || !acknowledged) return error(request, 502, 'runware_request_failed', 'Runware did not accept the request');
        jobs.accept(taskUUID, owned);
        owned = [];
        return json(request, 200, { model: service, request_id: taskUUID, status: 'IN_QUEUE' });
      } catch (cause) {
        if (cause instanceof UploadError) {
          if (cause.outOfCredit) return error(request, 402, 'upstream_out_of_credit', 'The seller\'s upstream account is out of credit');
          if (cause.reason) return json(request, 400, { error: { code: 'runware_request_rejected', message: cause.reason } });
          return error(request, 502, 'runware_request_failed', 'Runware did not store an input video or audio');
        }
        if (cause instanceof Error && cause.name === 'TimeoutError') {
          return error(request, 504, 'upstream_upload_timeout', `Sending the request to Runware timed out (${(request.body.length / 1_000_000).toFixed(1)} MB). Send media as public https URLs or smaller files`);
        }
        return error(request, 502, 'runware_request_failed', 'Could not submit the request to Runware');
      } finally {
        active -= 1;
        void jobs.discard(owned);
      }
    };

    const streamUpstream = createVideoResponseStreamer(maxDownloads);

    return {
      name: 'runware-video',
      services,
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      serviceApiProtocols: buildServiceApiProtocols(services, PROTOCOL),
      serviceUnitBillingModels,
      serviceCapabilities,
      maxConcurrency,
      getCapacity: () => ({ current: active, max: maxConcurrency }),
      checkRequest,
      handleRequest,
      // A free call: Runware reports the account balance, so the seller stops advertising when it runs out.
      async checkUpstreamAccount(): Promise<UpstreamAccountStatus> {
        try {
          const response = await call(
            [{ taskType: 'accountManagement', taskUUID: randomUUID(), operation: 'getDetails' }],
            AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
          );
          const body = await readJson(response);
          if (response.status === 401 || response.status === 403) {
            return { status: 'unavailable', reason: `Runware rejected the API key (HTTP ${response.status})` };
          }
          const balance = runwareData(body)[0]?.balance;
          if (!response.ok || typeof balance !== 'number' || !Number.isFinite(balance)) {
            return { status: 'unknown', reason: `Runware account check returned HTTP ${response.status}` };
          }
          if (balance <= minBalanceUsd) {
            return { status: 'unavailable', reason: `Runware balance $${balance.toFixed(2)} is at or below $${minBalanceUsd}`, outOfCredit: true };
          }
          return { status: 'available', balanceUsd: balance };
        } catch (cause) {
          return { status: 'unknown', reason: `Runware account check failed: ${cause instanceof Error ? cause.message : String(cause)}` };
        }
      },
      async handleRequestStream(request, callbacks) {
        const { videoRoute, service } = route(request);
        if (videoRoute?.action !== 'retrieve') return handleRequest(request);
        if (!service || !videoRoute.resourceId) return error(request, 400, 'unsupported_video_request', 'Unsupported video service or request_id');
        if (request.headers[VIDEO_DOWNLOAD_STREAM_HEADER] !== VIDEO_DOWNLOAD_STREAM_VERSION || !callbacks.signal) {
          return error(request, 400, 'unsupported_video_download', 'A streaming video download is required');
        }

        const taskUUID = videoRoute.resourceId;
        // Runware answers `processing` for any task it doesn't know, so only jobs this seller accepted are polled.
        const job = jobs.get(taskUUID);
        if (!job) return error(request, 404, 'resource_not_found', 'Video job not found');
        const download = videoDownloadSignal(callbacks.signal);
        let streaming = false;
        try {
          const response = await call([{ taskType: 'getResponse', taskUUID }], download.signal);
          const body = await readJson(response);
          const failure = runwareErrors(body).find(entry => entry.taskUUID === undefined || entry.taskUUID === taskUUID);
          // A temporary or account error must not end the job: FAILED releases its payment channel.
          if (response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500
            || (failure && ACCOUNT_ERROR_CODES.has(String(failure.code)))) {
            return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
          }
          if (failure) {
            void jobs.end(taskUUID);
            if (typeof failure.code === 'string' && /not.?found/i.test(failure.code)) return error(request, 404, 'resource_not_found', 'Video job not found');
            // FAILED lets the seller release the job's one-off payment channel at once.
            const reason = runwareErrorReason(failure) ?? 'Runware reports the job failed';
            // A moderation reason can describe the buyer's prompt or media.
            console.warn(`[runware-video] ${service} job ${taskUUID} failed${isContentFreeLogging() ? '' : `: ${reason}`}`);
            return json(request, 200, { status: 'FAILED', error: reason });
          }
          if (!response.ok) return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
          const result = runwareData(body).find(entry => entry.taskUUID === taskUUID);
          if (!result || result.status === 'processing') {
            if (jobs.expired(job)) {
              // A lost task would report `processing` forever; past the deadline the job ends, so its channel is released.
              void jobs.end(taskUUID);
              console.warn(`[runware-video] ${service} job ${taskUUID} did not finish within ${JOB_DEADLINE_MS / 60_000} minutes`);
              return json(request, 200, { status: 'FAILED', error: `Runware did not finish the job within ${JOB_DEADLINE_MS / 60_000} minutes` });
            }
            return json(request, 200, { status: result ? 'IN_PROGRESS' : 'IN_QUEUE' });
          }
          if (result.status !== 'success') return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
          void jobs.end(taskUUID);
          if (typeof result.videoURL !== 'string' || !result.videoURL.startsWith('https://')) {
            return error(request, 502, 'video_download_unavailable', 'Runware result has no video');
          }
          // Never send the seller key to the result URL.
          const file = await fetch(result.videoURL, { headers: { 'accept-encoding': 'identity' }, signal: download.signal });
          streaming = true;
          return await streamUpstream(request, file, callbacks, download);
        } catch (cause) {
          if (streaming) throw cause;
          return error(request, download.signal.aborted ? 504 : 502, 'video_download_failed', 'Could not retrieve video from Runware');
        } finally {
          download.done();
        }
      },
    };
  },
};

export default plugin;
