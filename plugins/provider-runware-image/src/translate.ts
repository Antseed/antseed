import type { ServiceApiProtocol } from '@antseed/node';
import { ImageRequestError as RequestError } from '@antseed/provider-core';
import type { Range, RunwareImageSchema } from './schema.js';

/* Turning an OpenAI Images API request into Runware's `imageInference` task. */

export const PROTOCOL: ServiceApiProtocol = 'openai-images';

/**
 * OpenAI request fields the seller maps to Runware's. `size`, `quality` and `resolution` are what a request is
 * priced by (the image billing attributes), and `n` how many images it pays for, so each goes to Runware exactly,
 * and one the model does not take is refused rather than dropped: the image made must be the one billed.
 */
const OPENAI_FIELDS = new Set([
  'model', 'service', 'prompt', 'n', 'size', 'quality', 'resolution', 'response_format',
  'moderation', 'background', 'output_format', 'output_compression', 'user',
]);
/** Fields outside the OpenAI standard passed on as the Runware field named, when the model takes it. None changes the price. */
const PASSTHROUGH_FIELDS: Record<string, string> = { seed: 'seed', negative_prompt: 'negativePrompt' };
const OUTPUT_FORMATS: Record<string, string> = { png: 'PNG', jpeg: 'JPG', webp: 'WEBP' };
/** OpenAI's own limit on `n`. */
const MAX_IMAGES = 10;
const SIZE = /^(\d{2,5})x(\d{2,5})$/;
/** OpenAI's default size, sent when a model needs a size and the request names none (see also `withDefaultSize`). */
const DEFAULT_SIZE = 1024;

/** A Runware `imageInference` task, with the UUID its answer is matched by. */
export type RunwareImageTask = Record<string, unknown> & { taskUUID: string };

export interface EditImages {
  /** The images to edit, as data URLs. */
  images: string[];
  mask?: string;
}

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

/** Whether a model takes `WIDTHxHEIGHT`: its schema has both fields, or the schema is unknown and Runware decides. */
const takesDimensions = (schema: RunwareImageSchema | null): boolean => !schema || (schema.fields.has('width') && schema.fields.has('height'));

/** Whether `value` is one a schema allows for a dimension: within its bounds, on its step, among its values (none set: any). */
const withinLimits = (value: number, limits: Range | undefined): boolean =>
  (limits?.min === undefined || value >= limits.min) && (limits?.max === undefined || value <= limits.max)
  && (limits?.multipleOf === undefined || value % limits.multipleOf === 0)
  && (limits?.values === undefined || limits.values.includes(value));

/** Whether a model's schema allows OpenAI's default size. */
const fitsDefaultSize = (schema: RunwareImageSchema): boolean => withinLimits(DEFAULT_SIZE, schema.width) && withinLimits(DEFAULT_SIZE, schema.height);

/**
 * A generation's task again at OpenAI's default size, under a new task UUID, for a model that refused it for having no
 * size even though its schema doesn't require one (Seedream 5.0, FLUX 3). Null when the task names a size or resolution,
 * or the model takes no `WIDTHxHEIGHT` or not that one: the refusal then stands.
 */
export function withDefaultSize(task: RunwareImageTask, schema: RunwareImageSchema | null, taskUUID: string): RunwareImageTask | null {
  if (task.width !== undefined || task.resolution !== undefined || !takesDimensions(schema) || (schema && !fitsDefaultSize(schema))) return null;
  return { ...task, taskUUID, width: DEFAULT_SIZE, height: DEFAULT_SIZE };
}

/** A dimension's limits in words, for a refusal. */
const describeLimits = (limits: Range | undefined): string => {
  if (limits?.values) return `of ${limits.values.join(', ')} pixels`;
  const bounds = `from ${limits?.min ?? 1} to ${limits?.max ?? 'any'} pixels`;
  return limits?.multipleOf ? `${bounds}, a multiple of ${limits.multipleOf}` : bounds;
};

/** The OpenAI fields a model takes, from its schema, announced as the service's supported parameters. */
export function supportedParameters(schema: RunwareImageSchema): string[] {
  return [
    'n', 'output_compression', 'output_format', 'prompt', 'response_format',
    // A model sized by `resolution` tiers alone refuses WIDTHxHEIGHT.
    ...(takesDimensions(schema) ? ['size'] : []),
    ...(schema.qualities || schema.settings.has('quality') ? ['quality'] : []),
    ...(schema.fields.has('resolution') ? ['resolution'] : []),
    ...(schema.settings.has('background') ? ['background'] : []),
    ...(schema.settings.has('moderation') ? ['moderation'] : []),
    ...Object.entries(PASSTHROUGH_FIELDS).filter(([, runware]) => schema.fields.has(runware)).map(([field]) => field),
    ...(takesEditImages(schema) ? ['image'] : []),
    ...(takesEditImages(schema) && schema.inputs.has('maskImage') ? ['mask'] : []),
  ].sort();
}

/** Whether a model edits images: several as `referenceImages`, or one as `seedImage`. */
export function takesEditImages(schema: RunwareImageSchema): boolean {
  return schema.inputs.has('referenceImages') || schema.inputs.has('seedImage');
}

/**
 * Runware's `imageInference` task for an OpenAI image request (and an edit's images). Without the model's schema
 * every mapped field of a generation is sent and Runware validates them, and an edit is refused; with it, a field the
 * model does not take is refused here.
 * Throws an `ImageRequestError` for a request the seller refuses.
 */
export function runwareImageTask(
  air: string,
  schema: RunwareImageSchema | null,
  fields: Record<string, unknown>,
  edit: EditImages | null,
  taskUUID: string,
): RunwareImageTask {
  const takes = (field: string) => !schema || schema.fields.has(field);
  const takesSetting = (field: string) => !schema || schema.settings.has(field);
  const takesInput = (field: string) => !schema || schema.inputs.has(field);
  for (const field of Object.keys(fields)) {
    if (!OPENAI_FIELDS.has(field) && !Object.hasOwn(PASSTHROUGH_FIELDS, field)) throw new RequestError(400, `Unsupported field "${field}".`, field);
  }

  const prompt = text(fields.prompt);
  if (!prompt) throw new RequestError(400, 'prompt is required.', 'prompt');
  const maxImages = Math.min(MAX_IMAGES, schema?.maxResults ?? MAX_IMAGES);
  const count = fields.n === undefined ? 1 : Number(fields.n);
  if (!Number.isSafeInteger(count) || count < 1 || count > maxImages) throw new RequestError(400, `n must be an integer from 1 to ${maxImages}.`, 'n');
  const task: RunwareImageTask = { taskType: 'imageInference', taskUUID, model: air, positivePrompt: prompt, numberResults: count, includeCost: true };
  const settings: Record<string, unknown> = {};
  const inputs: Record<string, unknown> = {};

  const size = text(fields.size);
  const dimensions = SIZE.exec(size);
  if (dimensions) {
    if (!takesDimensions(schema)) throw new RequestError(400, 'This model does not take a size; use resolution.', 'size');
    const [width, height] = [Number(dimensions[1]), Number(dimensions[2])];
    // Billing prices the size as written: `01536x01024` would make a 1536x1024 image without matching its price.
    if (`${width}x${height}` !== size) throw new RequestError(400, `Unsupported size "${size}": send WIDTHxHEIGHT without leading zeros.`, 'size');
    for (const [value, limits, name] of [[width, schema?.width, 'width'], [height, schema?.height, 'height']] as const) {
      if (!withinLimits(value, limits)) {
        throw new RequestError(400, `This model takes a ${name} ${describeLimits(limits)}.`, 'size');
      }
    }
    task.width = width;
    task.height = height;
  } else if (size && size !== 'auto') {
    throw new RequestError(400, `Unsupported size "${size}": send WIDTHxHEIGHT or auto.`, 'size');
  }

  const resolution = text(fields.resolution);
  if (resolution) {
    if (schema && !schema.fields.has('resolution')) throw new RequestError(400, 'This model does not take "resolution".', 'resolution');
    if (schema?.resolutions && !schema.resolutions.includes(resolution)) {
      throw new RequestError(400, `resolution must be one of ${schema.resolutions.join(', ')}.`, 'resolution');
    }
    // Runware refuses both; a request priced by both would buy one of them.
    if (dimensions) throw new RequestError(400, 'Send size or resolution, not both.', 'resolution');
    task.resolution = resolution;
  }
  if (!dimensions && !resolution && schema?.sizeRequired) {
    // OpenAI clients often leave the size out, and Runware refuses such a model's task without one.
    if (!fitsDefaultSize(schema)) throw new RequestError(400, 'This model needs a size: send WIDTHxHEIGHT.', 'size');
    task.width = DEFAULT_SIZE;
    task.height = DEFAULT_SIZE;
  }

  // `auto` is the model's own choice, so it is not sent; anything else must be a value the model takes.
  for (const [field, allowed] of [['quality', schema?.qualities], ['background', schema?.backgrounds]] as const) {
    const value = text(fields[field]);
    if (!value || value === 'auto') continue;
    if (!takesSetting(field)) throw new RequestError(400, `This model does not take "${field}".`, field);
    if (allowed && !allowed.includes(value)) throw new RequestError(400, `${field} must be one of ${allowed.join(', ')}.`, field);
    settings[field] = value;
  }

  const moderation = text(fields.moderation);
  if (moderation && moderation !== 'auto' && moderation !== 'low') throw new RequestError(400, 'moderation must be "auto" or "low".', 'moderation');
  if (moderation === 'low' && takesSetting('moderation')) settings.moderation = 'low';

  const outputFormat = fields.output_format === undefined ? 'png' : text(fields.output_format);
  const runwareFormat = Object.hasOwn(OUTPUT_FORMATS, outputFormat) ? OUTPUT_FORMATS[outputFormat]! : undefined;
  if (!runwareFormat || (schema?.outputFormats && !schema.outputFormats.includes(runwareFormat))) {
    throw new RequestError(400, 'output_format must be "png", "jpeg" or "webp".', 'output_format');
  }
  // OpenAI answers PNG unless asked otherwise; Runware's own default is JPG.
  task.outputFormat = runwareFormat;
  if (fields.output_compression !== undefined) {
    const compression = Number(fields.output_compression);
    if (!Number.isFinite(compression) || compression < 0 || compression > 100) throw new RequestError(400, 'output_compression must be from 0 to 100.', 'output_compression');
    // Runware takes 20 to 99.
    task.outputQuality = Math.min(99, Math.max(20, Math.round(compression)));
  }

  for (const [field, runware] of Object.entries(PASSTHROUGH_FIELDS)) {
    if (fields[field] === undefined) continue;
    if (!takes(runware)) throw new RequestError(400, `This model does not take "${field}".`, field);
    task[runware] = fields[field];
  }

  const responseFormat = fields.response_format ?? 'b64_json';
  if (responseFormat !== 'b64_json' && responseFormat !== 'url') throw new RequestError(400, 'response_format must be "b64_json" or "url".', 'response_format');
  // Inline images come back in the answer; a URL is Runware's public link, which it keeps for a week.
  task.outputType = responseFormat === 'url' ? 'URL' : 'base64Data';

  if (edit) {
    // How a model takes images (several references, or one seed image) is in its schema alone; a guess could send them
    // in a field the model ignores.
    if (!schema) throw new RequestError(400, 'The seller could not read this model\'s Runware schema, which says how it takes images; try the edit again later.', 'image');
    if (takesInput('referenceImages')) {
      if (schema.maxReferenceImages !== undefined && edit.images.length > schema.maxReferenceImages) {
        throw new RequestError(400, `This model takes up to ${schema.maxReferenceImages} images.`, 'image');
      }
      inputs.referenceImages = edit.images;
    } else if (schema.inputs.has('seedImage')) {
      // Image-to-image models (Qwen-Image, FLUX dev) start from one image.
      if (edit.images.length > 1) throw new RequestError(400, 'This model edits one image at a time.', 'image');
      inputs.seedImage = edit.images[0];
    } else {
      throw new RequestError(400, 'This model takes no input image.', 'image');
    }
    if (edit.mask) {
      if (!takesInput('maskImage')) throw new RequestError(400, 'This model does not take a mask.', 'mask');
      inputs.maskImage = edit.mask;
    }
  }
  if (Object.keys(settings).length > 0) task.settings = settings;
  if (Object.keys(inputs).length > 0) task.inputs = inputs;
  return task;
}
