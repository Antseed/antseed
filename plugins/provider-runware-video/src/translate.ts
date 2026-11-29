/* The Runware models this plugin serves and the translation of a buyer's fal-style create into a Runware
   `videoInference` task. Pure: no network, no state. */
import type { ServiceApiProtocol } from '@antseed/node';
import { falVideoAudio, REFERENCE_VIDEO_FIELDS as REFERENCE_VIDEO_FIELDS_BY_PROTOCOL, VIDEO_SOURCE_FIELDS, videoDurationSeconds, videoSourceLengthProblem } from '@antseed/api-adapter';
import { VIDEO_FRAME_FIELDS, videoFrames, videoUrlList } from '@antseed/provider-core';

/** The buyer-facing protocol: Antseed's queue paths and fal's request fields. */
export const PROTOCOL: ServiceApiProtocol = 'fal-video';

/** A create's `duration` in whole seconds, or undefined when it is missing or not a positive whole number. */
function durationSeconds(value: unknown): number | undefined {
  return videoDurationSeconds(value) ?? undefined;
}

/** Width and height by resolution, then aspect ratio, as each model's schema lists them. */
type Dimensions = Readonly<Record<string, Readonly<Record<string, readonly [number, number]>>>>;

export interface RunwareVideoModel {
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

/** Seedance's reference inputs, each under fal's two names. Videos use the names billing reads, so a create with one is priced with `reference_video: "true"`. */
const SEEDANCE_REFERENCE_FIELDS = {
  images: ['reference_image_urls', 'image_urls'],
  videos: REFERENCE_VIDEO_FIELDS_BY_PROTOCOL[PROTOCOL],
  audios: ['reference_audio_urls', 'audio_urls'],
} as const;
const SEEDANCE_REFERENCE_NAMES = Object.values(SEEDANCE_REFERENCE_FIELDS).flat();
/** Runware's largest seed (it refuses a larger one). */
const MAX_SEED = 2_147_483_647;

const COMMON_PARAMETERS = [
  'aspect_ratio', 'audio', 'bitrate_mode', 'codec', 'duration', 'end_image_url', 'generate_audio', 'image_url', 'output_format', 'prompt', 'resolution', 'start_image_url',
];
const SEEDANCE_PARAMETERS = [...COMMON_PARAMETERS, ...SEEDANCE_REFERENCE_NAMES];

/** Request fields the seller translates for a model, announced to buyers unless the seller configured its own list. */
export function supportedParameters(model: RunwareVideoModel): string[] {
  const fields = model.family === 'kling'
    ? [...COMMON_PARAMETERS, 'elements', 'multi_prompt', 'negative_prompt', 'shot_type']
    : [...SEEDANCE_PARAMETERS, ...(model.seedance25 ? ['draft', 'seed', 'task'] : [])];
  return fields.sort();
}

/** Seedance-only inputs, refused by Kling services. */
const SEEDANCE_ONLY_INPUTS = [...SEEDANCE_REFERENCE_NAMES, 'draft', 'task'];
/** Kling-only inputs, refused by Seedance services. */
const KLING_ONLY_INPUTS = ['elements', 'multi_prompt', 'shot_type'];

const DEFAULT_ASPECT_RATIO = '16:9';
const TASKS = new Set(['reference', 'auto', 'editing', 'extension']);
const KLING_MAX_ELEMENTS_WITH_FRAME = 3;
const KLING_MAX_SHOTS = 6;

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** Whether an option is left out or is one of `values`, as a string: an array or object never passes for its text. */
function isOption(value: unknown, values: readonly string[]): boolean {
  return !present(value) || (typeof value === 'string' && values.includes(value));
}

/** The URLs of the first of `fields` that lists any, as billing counts a reference video in either of its two names. */
function stringList(input: Record<string, unknown>, fields: readonly string[]): string[] {
  for (const field of fields) {
    const urls = videoUrlList(input[field]);
    if (urls.length > 0) return urls;
  }
  return [];
}

/**
 * Whether a list field holds only non-empty strings. Billing counts a reference video in any non-empty list, so an
 * entry that would be dropped here instead of sent would charge for input the upstream never gets.
 */
function isUrlList(value: unknown): boolean {
  return Array.isArray(value) && value.every(url => typeof url === 'string' && url.length > 0);
}

/** Seedance's reference images, videos and audio, read once for both the checks and the task. */
function seedanceReferences(input: Record<string, unknown>): { images: string[]; videos: string[]; audios: string[] } {
  return {
    images: stringList(input, SEEDANCE_REFERENCE_FIELDS.images),
    videos: stringList(input, SEEDANCE_REFERENCE_FIELDS.videos),
    audios: stringList(input, SEEDANCE_REFERENCE_FIELDS.audios),
  };
}

/**
 * Whether a media input is one the seller may forward: inline (`data:`) or a public https URL without credentials.
 * Anything else, such as a bare UUID, Runware would read as media stored in the seller's own account.
 */
function forwardableMedia(value: string): boolean {
  if (/^data:/i.test(value)) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

type SeedanceReferences = ReturnType<typeof seedanceReferences>;

/** Every media input of a create: frames, references and Kling elements' images and videos. */
function mediaInputs(frameImages: string[], references: SeedanceReferences, elements: KlingElement[]): string[] {
  const elementMedia = elements.flatMap(element => [
    ...(typeof element.frontal_image_url === 'string' ? [element.frontal_image_url] : []),
    ...videoUrlList(element.reference_image_urls),
    ...(typeof element.video_url === 'string' ? [element.video_url] : []),
  ]);
  return [...frameImages, ...references.images, ...references.videos, ...references.audios, ...elementMedia];
}

/** The requested resolution as spelled (billing prices that spelling), or the model's default. */
function resolutionOf(input: Record<string, unknown>, model: RunwareVideoModel): string {
  return typeof input.resolution === 'string' ? input.resolution : model.defaultResolution;
}

/** The requested aspect ratio, or undefined for none or fal's `auto` (Runware's default size). */
export function aspectRatioOf(input: Record<string, unknown>): string | undefined {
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

/** The create's audio choice, read as billing reads it. */
export const audioOf = falVideoAudio;

function taskOf(input: Record<string, unknown>): string {
  return typeof input.task === 'string' ? input.task : 'reference';
}

/** A source to edit or extend: fal's reference-to-video sends it as the one entry of `video_urls`. */
function sourceVideoTask(input: Record<string, unknown>): 'edit' | 'extend' | undefined {
  const task = taskOf(input);
  return task === 'editing' ? 'edit' : task === 'extension' ? 'extend' : undefined;
}

/** One frame is the first, two are the first and the last (a last frame alone is refused before this). */
function frameList({ first, last }: { first?: string; last?: string }): string[] {
  return first ? [first, ...(last ? [last] : [])] : [];
}

interface KlingElement { frontal_image_url?: unknown; reference_image_urls?: unknown; video_url?: unknown }
interface KlingShot { prompt?: unknown; duration?: unknown }

/**
 * A create's fields as both the checks and the task read them, read once, so the two never differ on a duration, a frame
 * or which reference alias counts.
 */
export interface RunwareCreate {
  duration: number | undefined;
  resolution: string;
  /** Unset for `auto` or none: the video keeps the frame's or source's ratio, or gets 16:9. */
  aspectRatio: string | undefined;
  frames: { first?: string; last?: string };
  /** The first frame, then the last. */
  frameImages: string[];
  references: SeedanceReferences;
  elements: KlingElement[];
  sourceTask: 'edit' | 'extend' | undefined;
  audio: boolean | undefined;
  /** Kling's shots, each with its prompt and whole seconds (unset when not a whole number). */
  shots: { prompt: unknown; duration: number | undefined }[];
  /** The create itself, for the fields sent as they are (prompts, seed, shot type). */
  input: Record<string, unknown>;
}

function readCreate(model: RunwareVideoModel, input: Record<string, unknown>): RunwareCreate {
  const frames = videoFrames(input);
  return {
    duration: durationSeconds(input.duration),
    resolution: resolutionOf(input, model),
    aspectRatio: aspectRatioOf(input),
    frames,
    frameImages: frameList(frames),
    references: seedanceReferences(input),
    elements: klingElements(input),
    sourceTask: sourceVideoTask(input),
    audio: audioOf(input),
    shots: Array.isArray(input.multi_prompt)
      ? (input.multi_prompt as KlingShot[]).map(shot => ({ prompt: shot?.prompt, duration: durationSeconds(shot?.duration) }))
      : [],
    input,
  };
}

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
    if (present(element.reference_image_urls) && !isUrlList(element.reference_image_urls)) return 'an element\'s reference_image_urls must be a list of URLs';
    // A video element sends only its video, so reference images beside it would be left out unseen.
    if (hasVideo && videoUrlList(element.reference_image_urls).length > 0) return 'an element with video_url takes no reference_image_urls';
    if (hasVideo) videos += 1;
  }
  return videos > 1 ? 'only one element can have a video' : null;
}

function klingShotProblem(input: Record<string, unknown>, create: RunwareCreate, duration: number): string | null {
  if (!present(input.multi_prompt)) return null;
  const { shots } = create;
  if (!Array.isArray(input.multi_prompt) || shots.length === 0 || shots.length > KLING_MAX_SHOTS) return `multi_prompt must list 1 to ${KLING_MAX_SHOTS} shots`;
  if (typeof input.prompt === 'string' && input.prompt.length > 0) return 'send either prompt or multi_prompt, not both';
  if (input.shot_type === 'intelligent') return 'shot_type intelligent cannot be combined with multi_prompt';
  let total = 0;
  for (const shot of shots) {
    if (typeof shot.prompt !== 'string' || !shot.prompt || shot.duration === undefined) return 'each multi_prompt shot needs a prompt and a whole-second duration';
    total += shot.duration;
  }
  return total === duration ? null : `multi_prompt durations must add up to duration (${duration})`;
}

function seedanceProblem(model: RunwareVideoModel, input: Record<string, unknown>, create: RunwareCreate): string | null {
  const { references, resolution, aspectRatio, sourceTask } = create;
  if (create.frameImages.length > 0 && references.images.length + references.videos.length + references.audios.length > 0) {
    return 'a start or end image cannot be combined with reference images, videos or audio';
  }
  const max = model.maxReferences;
  if (max && references.images.length > max.images) return `at most ${max.images} reference images are supported`;
  if (max && references.videos.length > max.videos) return `at most ${max.videos} reference videos are supported`;
  if (max && references.audios.length > max.audios) return `at most ${max.audios} reference audio files are supported`;
  if (model.seedance25 && present(input.seed) && !(Number.isInteger(input.seed) && (input.seed as number) >= 0 && (input.seed as number) <= MAX_SEED)) {
    return `seed must be a whole number from 0 to ${MAX_SEED}`;
  }
  // A malformed value would fall back to the default (a reference generation, no draft) instead of what was asked.
  // Null included: it would mean the default too.
  if (!TASKS.has(taskOf(input)) || (input.task !== undefined && typeof input.task !== 'string')) return 'task must be reference, auto, editing or extension';
  if (input.draft !== undefined && typeof input.draft !== 'boolean') return 'draft must be true or false';
  if (input.draft === true) {
    if (!model.seedance25) return 'draft is not supported by this service';
    if (resolution !== '480p') return 'draft renders at 480p: set resolution to 480p';
  }
  if (!sourceTask) return null;
  if (!model.seedance25) return `task ${taskOf(input)} is not supported by this service`;
  if (references.videos.length !== 1) return `task ${taskOf(input)} takes exactly one video in video_urls`;
  if (input.draft === true) return 'draft cannot be combined with editing or extension';
  if (aspectRatio) return 'aspect_ratio must be auto when editing or extending: the video keeps the source\'s ratio';
  // An edit is as long as its source, and the buyer pays for `duration`: it must be that length, from an inline MP4 the seller can measure.
  return sourceTask === 'edit' ? videoSourceLengthProblem(references.videos[0], input.duration) : null;
}

/**
 * A create's fields for its task once they pass every check, or why it can't be served: the task is then built from what
 * was checked. Run before any payment.
 */
export function checkRunwareCreate(model: RunwareVideoModel, input: Record<string, unknown>): { create: RunwareCreate } | { problem: string } {
  const create = readCreate(model, input);
  const problem = createProblem(model, input, create);
  return problem ? { problem } : { create };
}

/** Why a create can't be priced or served, or null. Run before any payment. */
export function runwareRequestProblem(model: RunwareVideoModel, input: Record<string, unknown>): string | null {
  const checked = checkRunwareCreate(model, input);
  return 'problem' in checked ? checked.problem : null;
}

function createProblem(model: RunwareVideoModel, input: Record<string, unknown>, create: RunwareCreate): string | null {
  // A bare source video or audio would be billed by Runware on top of the output without a price; sources go in `video_urls`.
  const notTaken = [...VIDEO_SOURCE_FIELDS, ...(model.family === 'kling' ? SEEDANCE_ONLY_INPUTS : KLING_ONLY_INPUTS)]
    .find(field => present(input[field]));
  if (notTaken) return `${notTaken} is not supported by this service`;
  // The buyer pays for `duration`, and Runware picks its own length without one.
  if (!present(input.duration)) return 'duration is required: this service is paid by the second';
  const { duration, resolution, aspectRatio, frames, references, elements } = create;
  if (duration === undefined) return 'duration must be a whole number of seconds';
  const sizes = sizesAt(model, resolution);
  if (!sizes) return `resolution must be one of ${Object.keys(model.dimensions).join(', ')}`;

  // Only MP4 counts as a delivered video, so another container would never be paid for.
  if (!isOption(input.output_format, ['mp4', 'MP4'])) return 'output_format must be mp4';
  if (!isOption(input.codec, ['auto', 'H264', 'h264'])) return 'codec must be auto or H264';
  if (!isOption(input.bitrate_mode, ['standard', 'high'])) return 'bitrate_mode must be standard or high';

  const malformed = SEEDANCE_REFERENCE_NAMES.find(field => present(input[field]) && !isUrlList(input[field]));
  if (malformed) return `${malformed} must be a list of URLs`;
  // A frame is read only from a non-empty string, so another value would be left out of a video the buyer pays for.
  const malformedFrame = VIDEO_FRAME_FIELDS.find(field => present(input[field]) && !(typeof input[field] === 'string' && input[field] !== ''));
  if (malformedFrame) return `${malformedFrame} must be a URL`;
  // Both names of the first frame: only one is sent, so a second, different image would be dropped unseen.
  if (present(input.start_image_url) && present(input.image_url) && input.start_image_url !== input.image_url) return 'send start_image_url or image_url, not both';
  // fal names each kind of reference two ways; only one list of a kind is sent, so a second would be dropped unseen.
  const listed = (name: string) => Array.isArray(input[name]) && (input[name] as unknown[]).length > 0;
  const doubled = Object.values(SEEDANCE_REFERENCE_FIELDS).find(names => names.filter(listed).length > 1);
  if (doubled) return `send ${doubled.join(' or ')}, not both`;
  if (present(input.elements) && !(Array.isArray(input.elements) && input.elements.every(element => typeof element === 'object' && element !== null && !Array.isArray(element)))) {
    return 'elements must be a list of objects';
  }
  const hasFrame = Boolean(frames.first);
  if (frames.last && !hasFrame) return 'end_image_url needs a start image (start_image_url or image_url)';
  if (!mediaInputs(create.frameImages, references, elements).every(forwardableMedia)) return 'send media as public https URLs or inline data: URLs';
  // Any ratio sent but `auto` must be one the model sizes, an empty one included: an unknown ratio would leave the task without a size.
  if (present(input.aspect_ratio) && input.aspect_ratio !== 'auto' && (aspectRatio === undefined || !Object.hasOwn(sizes, aspectRatio))) {
    return `aspect_ratio must be one of auto, ${Object.keys(sizes).join(', ')} at ${resolution}`;
  }
  // Without a size beside a start image, the video keeps the image's ratio, so a requested ratio (which billing prices) would not hold.
  if (hasFrame && aspectRatio && !model.sizeWithFrames) return 'aspect_ratio must be auto with a start image: the video keeps the image\'s ratio';
  if (model.family === 'seedance') return seedanceProblem(model, input, create);
  return klingElementProblem(elements, hasFrame) ?? klingShotProblem(input, create, duration)
    ?? (isOption(input.shot_type, ['customize', 'intelligent']) ? null : 'shot_type must be customize or intelligent');
}

/** Kling's part of a task: sizes, elements, shots and sound under `providerSettings.klingai`. */
function klingTask(model: RunwareVideoModel, create: RunwareCreate): Record<string, unknown> {
  const { frameImages, input } = create;
  // Runware refuses a size beside a frame image; the video then keeps the image's ratio.
  const size = frameImages.length === 0 ? sizeOf(model, create.resolution, create.aspectRatio) : undefined;
  const elements = create.elements.map((element, index) => {
    const id = `element_${index + 1}`;
    // An element's video adds nothing to Runware's price (measured: a 3 s create with one cost the plain per-second rate).
    if (typeof element.video_url === 'string' && element.video_url) return { id, description: `Element ${index + 1}`, videos: [element.video_url] };
    const images = videoUrlList(element.reference_image_urls);
    return { id, description: `Element ${index + 1}`, frontalImage: element.frontal_image_url, ...(images.length > 0 ? { images } : {}) };
  });
  const shots = create.shots.map(shot => ({ prompt: klingPrompt(shot.prompt as string), duration: shot.duration }));
  const inputs = {
    ...(frameImages.length > 0 ? { frameImages } : {}),
    ...(elements.length > 0 ? { elements } : {}),
  };
  return {
    ...(typeof input.prompt === 'string' && input.prompt ? { positivePrompt: klingPrompt(input.prompt) } : {}),
    ...(typeof input.negative_prompt === 'string' ? { negativePrompt: input.negative_prompt } : {}),
    duration: create.duration,
    ...(size ? { width: size[0], height: size[1] } : {}),
    ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
    providerSettings: {
      klingai: {
        // Sound is on unless the create turns it off, as on fal; the price of a create that leaves it out must include it.
        sound: create.audio !== false,
        ...(shots.length > 0 ? { multiPrompt: shots } : {}),
        ...(input.shot_type === 'intelligent' ? { shotType: 'intelligence' } : {}),
      },
    },
  };
}

/** Seedance's part of a task: a size or `resolution`, references, a source to edit or extend, and `settings`. Inline media goes in as is. */
function seedanceTask(model: RunwareVideoModel, create: RunwareCreate): Record<string, unknown> {
  const { frameImages, resolution, aspectRatio, sourceTask, audio, input } = create;
  // Without a frame image some models (Seedance 2.0) need a size. With one, only Seedance 2.0 takes a size,
  // and only for a requested ratio; otherwise the video keeps the image's ratio and Seedance takes `resolution`.
  // An edited or extended video keeps its source's ratio, and Runware takes no size beside a source.
  const size = !sourceTask && (frameImages.length === 0 || (model.sizeWithFrames && aspectRatio)) ? sizeOf(model, resolution, aspectRatio) : undefined;
  const { images, videos, audios } = create.references;
  const inputs = {
    ...(frameImages.length > 0 ? { frameImages } : {}),
    ...(images.length > 0 ? { referenceImages: images } : {}),
    ...(sourceTask ? { video: videos[0] } : videos.length > 0 ? { referenceVideos: videos } : {}),
    // Reference audio adds nothing to Runware's price (measured), unlike reference videos, which are billed on their seconds.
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
    duration: sourceTask === 'edit' ? 'auto' : create.duration,
    ...(size ? { width: size[0], height: size[1] } : { resolution }),
    // Seedance 2.0 takes no seed. Like cfg_scale it changes no price, so it is dropped rather than refused: a fal client may always send one.
    ...(model.seedance25 && typeof input.seed === 'number' ? { seed: input.seed } : {}),
    ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
  };
}

/** Runware's `videoInference` task for an Antseed create, built from the fields `checkRunwareCreate` checked and passed. */
export function runwareTask(air: string, model: RunwareVideoModel, create: RunwareCreate, taskUUID: string): Record<string, unknown> {
  const { input } = create;
  return {
    taskType: 'videoInference',
    taskUUID,
    model: air,
    deliveryMethod: 'async',
    includeCost: true,
    ...(input.bitrate_mode === 'high' ? { outputQuality: 99 } : {}),
    ...(model.family === 'kling' ? klingTask(model, create) : seedanceTask(model, create)),
  };
}
