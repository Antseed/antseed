import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Provider, SerializedHttpRequest } from '@antseed/node';
import plugin, { RUNWARE_DEFAULT_BASE_URL } from './index.js';
import { RUNWARE_MODEL_INDEX_URL, runwareImageSchema, runwareModelEntries, type RunwareImageSchema } from './schema.js';
import { runwareImageTask, supportedParameters, withDefaultSize } from './translate.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const GPT = 'gpt-image-2';
const SEEDREAM = 'seedream-5-pro';
const AIRS: Record<string, string> = { [GPT]: 'openai:gpt-image@2', [SEEDREAM]: 'bytedance:seedream@5.0-pro' };
const API = `${RUNWARE_DEFAULT_BASE_URL}/v1`;
const price = { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.1 }] } };
const config = (overrides: Record<string, string> = {}) => ({
  RUNWARE_IMAGE_API_KEY: 'seller-secret',
  ANTSEED_ALLOWED_SERVICES: `${GPT},${SEEDREAM}`,
  ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify(AIRS),
  ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ [GPT]: price, [SEEDREAM]: price }),
  ...overrides,
});
const provider = (overrides: Record<string, string> = {}): Provider => plugin.createProvider(config(overrides));

/** A minimal OpenAPI document in the shape Runware publishes for each model. */
const schemaDocument = (task: Record<string, unknown>) => ({
  openapi: '3.1.0',
  components: { schemas: {
    RequestBody: { type: 'array', items: { $ref: '#/components/schemas/Task' } },
    Task: { type: 'object', properties: { taskType: { type: 'string' }, positivePrompt: { type: 'string' }, numberResults: { type: 'integer', minimum: 1, maximum: 20 }, outputFormat: { type: 'string', enum: ['JPG', 'PNG', 'WEBP'] }, ...task } },
  } },
});
const GPT_SCHEMA = schemaDocument({
  width: { type: 'integer', minimum: 16, maximum: 3840 },
  height: { type: 'integer', minimum: 16, maximum: 3840 },
  settings: { type: 'object', properties: { quality: { type: 'string', enum: ['auto', 'high', 'medium', 'low'] }, background: { type: 'string', enum: ['auto', 'opaque'] }, moderation: { type: 'string' } } },
  inputs: { type: 'object', properties: { referenceImages: { type: 'array', maxItems: 16 }, maskImage: { type: 'string' } } },
});
const SEEDREAM_SCHEMA = schemaDocument({
  width: { type: 'integer', minimum: 256, maximum: 16383 },
  height: { type: 'integer', minimum: 256, maximum: 16383 },
  resolution: { type: 'string', enum: ['1K', '2K'] },
  inputs: { type: 'object', properties: { referenceImages: { type: 'array', maxItems: 10 } } },
});
const INDEX = [
  { id: 'openai-gpt-image-2', air: AIRS[GPT], status: 'deprecated', schema: 'https://runware.ai/docs/models/openai-gpt-image-2/schema.json' },
  { id: 'bytedance-seedream-5-0-pro', air: AIRS[SEEDREAM], status: 'live', schema: 'https://runware.ai/docs/models/bytedance-seedream-5-0-pro/schema.json' },
];
const gpt = runwareImageSchema(GPT_SCHEMA)!;
const seedream = runwareImageSchema(SEEDREAM_SCHEMA)!;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/** Runware's docs and task API: images are echoed back for the task UUID sent. */
const runwareApi = (answer?: (task: Record<string, unknown>) => Response | Promise<Response>) => vi.fn(async (url: string, init?: RequestInit) => {
  if (url === RUNWARE_MODEL_INDEX_URL) return json(INDEX);
  if (url.endsWith('openai-gpt-image-2/schema.json')) return json(GPT_SCHEMA);
  if (url.endsWith('bytedance-seedream-5-0-pro/schema.json')) return json(SEEDREAM_SCHEMA);
  const [task] = JSON.parse(init!.body as string) as Record<string, unknown>[];
  if (answer) return answer(task!);
  const results = Array.from({ length: Number(task!.numberResults ?? 1) }, (_, index) => ({
    taskType: 'imageInference', taskUUID: task!.taskUUID, imageUUID: `i${index}`,
    ...(task!.outputType === 'URL' ? { imageURL: `https://im.runware.ai/image/${index}.png` } : { imageBase64Data: Buffer.from(`png-${index}`).toString('base64') }),
  }));
  return json({ data: results });
});
/** Every task sent to Runware's task API, in order. */
const sentTasks = (fetchMock: ReturnType<typeof runwareApi>) =>
  fetchMock.mock.calls.filter(([url]) => url === API).map(([, init]) => JSON.parse(init!.body as string)[0] as Record<string, unknown>);
const sentTask = (fetchMock: ReturnType<typeof runwareApi>) => sentTasks(fetchMock)[0]!;
const generation = (body: object, headers: Record<string, string> = {}): SerializedHttpRequest => ({
  requestId: 'r', method: 'POST', path: '/v1/images/generations', headers: { 'content-type': 'application/json', ...headers }, body: Buffer.from(JSON.stringify(body)),
});
const edit = (fields: Record<string, string>, files: Array<[string, string]>): SerializedHttpRequest => {
  const boundary = 'b0undary';
  const parts = [
    ...Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
    ...files.map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${name}.png"\r\nContent-Type: image/png\r\n\r\n${value}\r\n`),
  ];
  return { requestId: 'r', method: 'POST', path: '/v1/images/edits', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body: Buffer.from(`${parts.join('')}--${boundary}--\r\n`) };
};
const parse = (response: { body: Uint8Array }) => JSON.parse(Buffer.from(response.body).toString());
const ready = async (overrides: Record<string, string> = {}) => {
  const p = provider(overrides);
  await p.init!();
  return p;
};

describe('configuration', () => {
  it('needs a key, valid Runware models and unit pricing for every service', () => {
    expect(() => provider({ RUNWARE_IMAGE_API_KEY: '' })).toThrow(/RUNWARE_IMAGE_API_KEY/);
    expect(() => provider({ ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ [GPT]: 'gpt-image-2' }) })).toThrow(/Invalid Runware model/);
    // Buyers read peer@service, so a service named by its AIR is refused.
    expect(() => provider({ ANTSEED_ALLOWED_SERVICES: 'runware:108@1', ANTSEED_SERVICE_ALIAS_MAP_JSON: '{}', ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ 'runware:108@1': price }) })).toThrow(/contains "@"/);
    expect(() => provider({ ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ [GPT]: price }) })).toThrow(/Missing openai-images unit pricing/);
    expect(() => provider({ RUNWARE_IMAGE_BASE_URL: 'https://user:pw@api.runware.ai' })).toThrow(/RUNWARE_IMAGE_BASE_URL/);
    // The seller key and buyer images go there: plain http only to this machine.
    expect(() => provider({ RUNWARE_IMAGE_BASE_URL: 'http://runware.example' })).toThrow(/must use https/);
    expect(() => provider({ RUNWARE_IMAGE_BASE_URL: 'http://127.0.0.1:8080' })).not.toThrow();
    // The alias map is keyed case-blind, so services differing only by case would share one model.
    expect(() => provider({ ANTSEED_ALLOWED_SERVICES: `${GPT},${GPT.toUpperCase()}`, ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ [GPT]: price, [GPT.toUpperCase()]: price }) })).toThrow(/differ only by case/);
    expect(provider().serviceApiProtocols).toEqual({ [GPT]: ['openai-images'], [SEEDREAM]: ['openai-images'] });
  });

  it('announces the OpenAI fields each model takes, from its Runware schema', async () => {
    vi.stubGlobal('fetch', runwareApi());
    const p = await ready();
    expect(p.serviceCapabilities?.[GPT]).toMatchObject({ inputs: ['text', 'image'], outputs: ['image'] });
    expect(p.serviceCapabilities?.[GPT]?.supportedParameters).toEqual(expect.arrayContaining(['quality', 'mask', 'image', 'background']));
    expect(p.serviceCapabilities?.[SEEDREAM]?.supportedParameters).toEqual(expect.arrayContaining(['resolution', 'image']));
    expect(p.serviceCapabilities?.[SEEDREAM]?.supportedParameters).not.toContain('quality');
  });

  it('runs without a schema it could not read, leaving the checks to Runware, and reads it at a later health check', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
    const p = await ready();
    expect(p.serviceCapabilities?.[GPT]?.supportedParameters).toBeUndefined();
    // How the model takes images is in its schema alone, so it takes no edits until then.
    expect(p.serviceCapabilities?.[GPT]?.inputs).toEqual(['text']);
    expect((await p.handleRequest(edit({ model: GPT, prompt: 'x', size: '1024x1024' }, [['image', 'A']]))).statusCode).toBe(400);
    // Once the docs answer, the service announces its fields, edits included, without a restart.
    vi.stubGlobal('fetch', runwareApi());
    await p.checkServiceHealth!([GPT, SEEDREAM]);
    expect(p.serviceCapabilities?.[GPT]).toMatchObject({ inputs: ['text', 'image'], supportedParameters: expect.arrayContaining(['image', 'mask', 'quality']) });
    expect(p.serviceCapabilities?.[SEEDREAM]?.supportedParameters).toEqual(expect.arrayContaining(['image', 'resolution']));
  });

  it('reads a schema again after a while, keeping the last one when the read fails and what the seller configured', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    vi.stubGlobal('fetch', runwareApi());
    const p = await ready({ ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({ [SEEDREAM]: { supportedParameters: ['prompt', 'n'] } }) });
    expect(p.serviceCapabilities?.[GPT]?.supportedParameters).toContain('quality');
    // Runware drops quality from the model; within the refresh interval nothing is read again.
    const withoutQuality = schemaDocument({ width: { type: 'integer' }, height: { type: 'integer' }, inputs: { type: 'object', properties: { referenceImages: { type: 'array' } } } });
    const fetchMock = runwareApi();
    fetchMock.mockImplementation(async (url: string) => url === RUNWARE_MODEL_INDEX_URL ? json(INDEX) : url.endsWith('openai-gpt-image-2/schema.json') ? json(withoutQuality) : new Response('down', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    await p.checkServiceHealth!([GPT]);
    expect(p.serviceCapabilities?.[GPT]?.supportedParameters).toContain('quality');
    now.mockReturnValue(1_000_000 + 6 * 60 * 60_000);
    await p.checkServiceHealth!([GPT]);
    expect(p.serviceCapabilities?.[GPT]?.supportedParameters).not.toContain('quality');
    // Seedream's read failed: its last schema stays, and its configured parameters were never replaced.
    expect(p.serviceCapabilities?.[SEEDREAM]).toMatchObject({ inputs: ['text', 'image'], supportedParameters: ['prompt', 'n'] });
    expect(runwareImageTask(AIRS[SEEDREAM]!, null, { prompt: 'x', resolution: '1K' }, null, 'u')).toMatchObject({ resolution: '1K' });
  });

  it('reads a schema whose allOf parts lead back to themselves, and starts on it', async () => {
    const doc = schemaDocument({ width: { type: 'integer' }, height: { type: 'integer' }, inputs: { type: 'object', properties: { referenceImages: { type: 'array' } } } });
    const schemas = { ...doc.components.schemas, Task: { ...doc.components.schemas.Task, allOf: [{ $ref: '#/components/schemas/Loop' }] }, Loop: { allOf: [{ $ref: '#/components/schemas/Task' }, { $ref: '#/components/schemas/Loop' }], required: ['width'] } };
    const cyclic = { ...doc, components: { schemas } };
    const parsed = runwareImageSchema(cyclic);
    expect(parsed?.fields.has('width')).toBe(true);
    expect(parsed?.sizeRequired).toBe(true);
    const fetchMock = runwareApi();
    fetchMock.mockImplementation(async (url: string) => url === RUNWARE_MODEL_INDEX_URL ? json(INDEX) : json(cyclic));
    vi.stubGlobal('fetch', fetchMock);
    expect((await ready()).serviceCapabilities?.[GPT]?.supportedParameters).toEqual(expect.arrayContaining(['image', 'size']));
  });

  it('reads Runware\'s docs without the seller key, which goes only to its task API', async () => {
    const fetchMock = runwareApi();
    vi.stubGlobal('fetch', fetchMock);
    await (await ready()).handleRequest(generation({ model: GPT, prompt: 'x', size: '1024x1024' }));
    for (const [url, init] of fetchMock.mock.calls) {
      if (url === API) expect((init as RequestInit).headers).toMatchObject({ authorization: 'Bearer seller-secret' });
      else expect(JSON.stringify((init as RequestInit | undefined)?.headers ?? {})).not.toContain('seller-secret');
    }
  });
});

describe('schema', () => {
  it('reads fields, settings, inputs and their limits, through $refs', () => {
    expect([...gpt.settings]).toEqual(['quality', 'background', 'moderation']);
    expect(gpt.qualities).toEqual(['auto', 'high', 'medium', 'low']);
    expect(gpt.width).toEqual({ min: 16, max: 3840 });
    expect(gpt.maxReferenceImages).toBe(16);
    expect(seedream.resolutions).toEqual(['1K', '2K']);
    expect(supportedParameters(seedream)).toEqual(['image', 'n', 'output_compression', 'output_format', 'prompt', 'resolution', 'response_format', 'size']);
    // A model sized by resolution alone takes no WIDTHxHEIGHT, so it does not announce size.
    const resolutionOnly = runwareImageSchema(schemaDocument({ resolution: { type: 'string', enum: ['1K', '2K'] } }))!;
    expect(supportedParameters(resolutionOnly)).not.toContain('size');
    expect(() => runwareImageTask('google:4@2', resolutionOnly, { prompt: 'x', size: '1024x1024' }, null, 'u')).toThrow(/does not take a size/);
    expect(runwareImageSchema({})).toBeNull();
  });

  it('takes only schema URLs on Runware\'s docs from the model list', () => {
    const entries = runwareModelEntries([...INDEX, { air: 'evil:x@1', status: 'live', schema: 'https://example.com/schema.json' }], [AIRS[GPT]!, 'evil:x@1']);
    expect(entries.get(AIRS[GPT]!)).toEqual({ status: 'deprecated', schemaUrl: INDEX[0]!.schema });
    expect(entries.get('evil:x@1')).toEqual({ status: 'live' });
  });
});

describe('runwareImageTask', () => {
  const task = (fields: Record<string, unknown>, schema: RunwareImageSchema | null = gpt, images: { images: string[]; mask?: string } | null = null) =>
    runwareImageTask('openai:gpt-image@2', schema, fields, images, 'u');

  it('maps the OpenAI fields billing prices exactly, and answers PNG inline by default', () => {
    expect(task({ prompt: 'a bird', n: 2, size: '1536x1024', quality: 'high', background: 'opaque', moderation: 'low', user: 'u1' })).toEqual({
      taskType: 'imageInference', taskUUID: 'u', model: 'openai:gpt-image@2', positivePrompt: 'a bird', numberResults: 2, includeCost: true,
      width: 1536, height: 1024, outputFormat: 'PNG', outputType: 'base64Data', settings: { quality: 'high', background: 'opaque', moderation: 'low' },
    });
    expect(task({ prompt: 'x', response_format: 'url', output_format: 'webp', output_compression: 100 })).toMatchObject({ outputType: 'URL', outputFormat: 'WEBP', outputQuality: 99 });
    expect(task({ prompt: 'x', quality: 'auto', size: 'auto' })).not.toHaveProperty('settings');
    expect(runwareImageTask('bytedance:seedream@5.0-pro', seedream, { prompt: 'x', resolution: '2K' }, null, 'u')).toMatchObject({ resolution: '2K' });
  });

  it('refuses a priced option the model does not take, rather than make a different image than the one billed', () => {
    expect(() => task({ prompt: 'x', resolution: '2K' })).toThrow(/does not take "resolution"/);
    expect(() => task({ prompt: 'x', quality: 'high' }, seedream)).toThrow(/does not take "quality"/);
    expect(() => task({ prompt: 'x', quality: 'max' })).toThrow(/quality must be one of auto, high, medium, low/);
    expect(() => task({ prompt: 'x', resolution: '4K' }, seedream)).toThrow(/resolution must be one of 1K, 2K/);
    expect(() => task({ prompt: 'x', size: '1024x1024', resolution: '1K' }, seedream)).toThrow(/size or resolution, not both/);
    expect(() => task({ prompt: 'x', size: '128x128' }, seedream)).toThrow(/width from 256 to 16383/);
    expect(() => task({ prompt: 'x', size: 'square_hd' })).toThrow(/Unsupported size/);
    // Billing prices the size as written, so a padded one would make a priced size without its price.
    expect(() => task({ prompt: 'x', size: '01536x01024' })).toThrow(/without leading zeros/);
    expect(() => task({ prompt: 'x', n: 11 })).toThrow(/n must be an integer from 1 to 10/);
    expect(() => task({ prompt: 'x', n: 1.5 })).toThrow(/n must be an integer/);
  });

  it('sends OpenAI\'s default size to a model whose schema requires one when the request names none', () => {
    // Qwen-Image and FLUX.2 require width and height (here through an allOf part); OpenAI clients often leave size out.
    const doc = schemaDocument({ width: { type: 'integer', minimum: 256, maximum: 2048 }, height: { type: 'integer', minimum: 256, maximum: 2048 } });
    const needsSize = runwareImageSchema({ ...doc, components: { schemas: { ...doc.components.schemas, Task: { allOf: [{ required: ['width', 'height'] }], ...doc.components.schemas.Task } } } })!;
    expect(needsSize.sizeRequired).toBe(true);
    expect(task({ prompt: 'x' }, needsSize)).toMatchObject({ width: 1024, height: 1024 });
    expect(task({ prompt: 'x', size: 'auto' }, needsSize)).toMatchObject({ width: 1024, height: 1024 });
    expect(task({ prompt: 'x', size: '512x768' }, needsSize)).toMatchObject({ width: 512, height: 768 });
    expect(task({ prompt: 'x' }, { ...needsSize, inputs: new Set(['seedImage']) }, { images: ['a'] })).toMatchObject({ width: 1024, height: 1024 });
    const small = runwareImageSchema(schemaDocument({ width: { type: 'integer', maximum: 512 }, height: { type: 'integer', maximum: 512 } }))!;
    expect(() => task({ prompt: 'x' }, { ...small, sizeRequired: true })).toThrow(/needs a size/);
  });

  it('leaves the size to a model whose schema doesn\'t require one, generation or edit', () => {
    expect(gpt.sizeRequired).toBe(false);
    expect(task({ prompt: 'x' })).not.toHaveProperty('width');
    expect(task({ prompt: 'x', size: 'auto' })).not.toHaveProperty('width');
    expect(task({ prompt: 'x' }, gpt, { images: ['a'] })).not.toHaveProperty('width');
  });

  it('gives a refused generation OpenAI\'s default size only where the schema allows it', () => {
    const generation = task({ prompt: 'x' });
    expect(withDefaultSize(generation, gpt, 'u2')).toMatchObject({ taskUUID: 'u2', width: 1024, height: 1024 });
    expect(withDefaultSize(task({ prompt: 'x', size: '1536x1024' }), gpt, 'u2')).toBeNull();
    expect(withDefaultSize(runwareImageTask('bytedance:seedream@5.0-pro', seedream, { prompt: 'x', resolution: '2K' }, null, 'u'), seedream, 'u2')).toBeNull();
    const resolutionOnly = runwareImageSchema(schemaDocument({ resolution: { type: 'string', enum: ['1K', '2K'] } }))!;
    expect(withDefaultSize(generation, resolutionOnly, 'u2')).toBeNull();
    const small = runwareImageSchema(schemaDocument({ width: { type: 'integer', maximum: 512 }, height: { type: 'integer', maximum: 512 } }))!;
    expect(withDefaultSize(generation, small, 'u2')).toBeNull();
    // Without a schema, Runware decides.
    expect(withDefaultSize(generation, null, 'u2')).toMatchObject({ width: 1024, height: 1024 });
  });

  it('reads a dimension\'s step, listed values and fixed value, for the default and an explicit size', () => {
    const listed = runwareImageSchema(schemaDocument({ width: { type: 'integer', enum: [2048] }, height: { type: 'integer', enum: [2048] } }))!;
    expect(listed.width).toEqual({ values: [2048] });
    expect(withDefaultSize(task({ prompt: 'x' }), listed, 'u2')).toBeNull();
    expect(() => task({ prompt: 'x', size: '1024x1024' }, listed)).toThrow(/takes a width of 2048 pixels/);
    const fixed = runwareImageSchema(schemaDocument({ width: { type: 'integer', const: 512 }, height: { type: 'integer', const: 512 } }))!;
    expect(fixed.width).toEqual({ values: [512] });
    expect(withDefaultSize(task({ prompt: 'x' }), fixed, 'u2')).toBeNull();
    // Runware's GPT Image and FLUX schemas take multiples of 16.
    const stepped = runwareImageSchema(schemaDocument({ width: { type: 'integer', minimum: 16, maximum: 3840, multipleOf: 16 }, height: { type: 'integer', minimum: 16, maximum: 3840, multipleOf: 16 } }))!;
    expect(withDefaultSize(task({ prompt: 'x' }), stepped, 'u2')).toMatchObject({ width: 1024, height: 1024 });
    expect(() => task({ prompt: 'x', size: '1920x1080' }, stepped)).toThrow(/takes a height from 16 to 3840 pixels, a multiple of 16/);
    expect(task({ prompt: 'x', size: '1920x1088' }, stepped)).toMatchObject({ width: 1920, height: 1088 });
  });

  it('refuses unknown fields, a missing prompt, and options the model has no place for', () => {
    expect(() => task({ prompt: 'x', numberResults: 4 })).toThrow(/Unsupported field "numberResults"/);
    expect(() => task({ prompt: ' ' })).toThrow(/prompt is required/);
    expect(() => task({ prompt: 'x', seed: 3 })).toThrow(/does not take "seed"/);
    expect(() => task({ prompt: 'x', background: 'transparent' })).toThrow(/background must be one of auto, opaque/);
    expect(() => task({ prompt: 'x', response_format: 'png' })).toThrow(/response_format/);
    expect(() => task({ prompt: 'x', output_format: 'gif' })).toThrow(/output_format/);
    expect(() => task({ prompt: 'x', moderation: 'off' })).toThrow(/moderation/);
    // moderation is no price, so a model without it ignores "low".
    expect(task({ prompt: 'x', moderation: 'low' }, seedream)).not.toHaveProperty('settings');
  });

  it('sends edit images and a mask as inputs, within the model\'s limits', () => {
    expect(task({ prompt: 'x' }, gpt, { images: ['data:image/png;base64,QQ=='], mask: 'data:image/png;base64,Qg==' })).toMatchObject({
      inputs: { referenceImages: ['data:image/png;base64,QQ=='], maskImage: 'data:image/png;base64,Qg==' },
    });
    expect(() => task({ prompt: 'x' }, seedream, { images: ['a'], mask: 'b' })).toThrow(/does not take a mask/);
    expect(() => task({ prompt: 'x' }, seedream, { images: Array.from({ length: 11 }, () => 'a') })).toThrow(/up to 10 images/);
    const textOnly = runwareImageSchema(schemaDocument({ width: { type: 'integer' }, height: { type: 'integer' } }))!;
    expect(() => task({ prompt: 'x' }, textOnly, { images: ['a'] })).toThrow(/takes no input image/);
    expect(supportedParameters(textOnly)).not.toContain('image');
  });

  it('starts an image-to-image model from one seed image, with its mask', () => {
    const imageToImage = runwareImageSchema(schemaDocument({ width: { type: 'integer' }, height: { type: 'integer' }, inputs: { type: 'object', properties: { seedImage: { type: 'string' }, maskImage: { type: 'string' } } } }))!;
    expect(task({ prompt: 'x' }, imageToImage, { images: ['a'], mask: 'm' })).toMatchObject({ inputs: { seedImage: 'a', maskImage: 'm' } });
    expect(() => task({ prompt: 'x' }, imageToImage, { images: ['a', 'b'] })).toThrow(/one image at a time/);
    expect(supportedParameters(imageToImage)).toEqual(expect.arrayContaining(['image', 'mask']));
    // A mask alone is no edit this plugin can send.
    const maskOnly = runwareImageSchema(schemaDocument({ width: { type: 'integer' }, inputs: { type: 'object', properties: { maskImage: { type: 'string' } } } }))!;
    expect(supportedParameters(maskOnly)).not.toContain('mask');
  });

  it('sends every mapped field of a generation when the schema is unknown, and refuses an edit', () => {
    expect(task({ prompt: 'x', quality: 'high', resolution: '2K', seed: 4, negative_prompt: 'blur' }, null)).toMatchObject({
      resolution: '2K', seed: 4, negativePrompt: 'blur', settings: { quality: 'high' },
    });
    // A seed-image model would ignore images sent as references, so the field is not guessed.
    expect(() => task({ prompt: 'x' }, null, { images: ['a'] })).toThrow(/could not read this model's Runware schema/);
  });
});

describe('requests', () => {
  it('generates through Runware and answers in OpenAI form, one entry per image', async () => {
    const fetchMock = runwareApi();
    vi.stubGlobal('fetch', fetchMock);
    const response = await (await ready()).handleRequest(generation({ model: GPT, prompt: 'a bird', n: 2, size: '1024x1024', quality: 'low' }, { 'x-antseed-service': GPT }));
    expect(response.statusCode).toBe(200);
    expect(parse(response).data).toEqual([{ b64_json: Buffer.from('png-0').toString('base64') }, { b64_json: Buffer.from('png-1').toString('base64') }]);
    expect(sentTask(fetchMock)).toMatchObject({ model: AIRS[GPT], numberResults: 2, width: 1024, height: 1024, settings: { quality: 'low' } });
  });

  it('returns Runware\'s public image URL when asked, never fetched with the seller key', async () => {
    const fetchMock = runwareApi();
    vi.stubGlobal('fetch', fetchMock);
    const response = await (await ready()).handleRequest(generation({ model: SEEDREAM, prompt: 'x', resolution: '1K', response_format: 'url' }));
    expect(parse(response).data).toEqual([{ url: 'https://im.runware.ai/image/0.png' }]);
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('https://im.runware.ai'))).toBe(false);
  });

  it('sends edit images as data URLs and refuses an edit read differently from how it was billed', async () => {
    const fetchMock = runwareApi();
    vi.stubGlobal('fetch', fetchMock);
    const p = await ready();
    const response = await p.handleRequest(edit({ model: GPT, prompt: 'make it blue', size: '1024x1024' }, [['image[]', 'A'], ['image[]', 'B'], ['mask', 'C']]));
    expect(response.statusCode).toBe(200);
    expect(sentTask(fetchMock)).toMatchObject({ inputs: { referenceImages: [`data:image/png;base64,${Buffer.from('A').toString('base64')}`, `data:image/png;base64,${Buffer.from('B').toString('base64')}`], maskImage: `data:image/png;base64,${Buffer.from('C').toString('base64')}` } });
    const json = { ...edit({ model: GPT, prompt: 'x' }, []), headers: { 'content-type': 'application/json' } };
    expect((await p.handleRequest(json)).statusCode).toBe(415);
  });

  it('refuses an unknown model or a routing header naming another, before calling Runware', async () => {
    const fetchMock = runwareApi();
    vi.stubGlobal('fetch', fetchMock);
    const p = await ready();
    expect((await p.handleRequest(generation({ model: 'other', prompt: 'x' }))).statusCode).toBe(400);
    expect((await p.handleRequest(generation({ model: GPT, prompt: 'x' }, { 'x-antseed-service': SEEDREAM }))).statusCode).toBe(400);
    expect((await p.handleRequest({ ...generation({ model: GPT, prompt: 'x' }), path: '/v1/images/variations' })).statusCode).toBe(404);
    expect(fetchMock.mock.calls.some(([url]) => url === API)).toBe(false);
  });

  it('passes on Runware\'s refusal of the request, and keeps the seller\'s account problems from the buyer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const answer = (response: Response) => runwareApi(() => response);
    const send = async (response: Response) => {
      vi.stubGlobal('fetch', answer(response));
      return (await ready()).handleRequest(generation({ model: GPT, prompt: 'x', size: '1024x1024' }));
    };
    const refused = await send(json({ errors: [{ code: 'invalidPositivePrompt', message: 'Invalid value for positivePrompt.' }] }, 400));
    expect([refused.statusCode, parse(refused).error.message]).toEqual([400, 'Invalid value for positivePrompt.']);
    const credit = await send(json({ errors: [{ code: 'insufficientCredits', message: 'Insufficient credits, top up at https://my.runware.ai/wallet' }] }, 400));
    expect(credit.statusCode).toBe(402);
    expect(Buffer.from(credit.body).toString()).not.toContain('runware.ai');
    // A refused key is the seller's account: the runtime keeps it from the buyer, and it doesn't mark the model failing.
    expect((await send(json({ errors: [{ code: 'invalidApiKey' }] }, 401))).statusCode).toBe(401);
    expect((await send(json({ errors: [{ code: 'invalidApiKey' }] }, 200))).statusCode).toBe(401);
    // An edge's bare 403 says nothing about the request; Runware's own refusal in a 403 does.
    expect((await send(new Response('forbidden', { status: 403 }))).statusCode).toBe(502);
    const coded = await send(json({ errors: [{ code: 'unsupportedModel', message: 'This model is not available.' }] }, 403));
    expect([coded.statusCode, parse(coded).error.message]).toEqual([400, 'This model is not available.']);
    expect((await send(json({ data: [] }))).statusCode).toBe(502);
    expect((await send(json({ data: [{ taskUUID: 'another', imageBase64Data: 'QQ==' }] }))).statusCode).toBe(502);
    // A refusal Runware answers in a successful envelope is the request's, not a failing service.
    const envelope = await send(json({ errors: [{ code: 'contentModeration', message: 'The prompt was flagged.' }] }));
    expect([envelope.statusCode, parse(envelope).error.message]).toEqual([400, 'The prompt was flagged.']);
  });

  it('sends a generation without a size as asked, and again once at the default size if Runware refuses it for that', async () => {
    const missing = () => json({ errors: [{ code: 'missingDimensionParameters', message: 'Missing dimension parameters.' }] }, 400);
    // A model that refuses a generation without a size gets it again at 1024x1024.
    const refusing = runwareApi(task => (task.width === undefined ? missing() : json({ data: [{ taskType: 'imageInference', taskUUID: task.taskUUID, imageBase64Data: 'QQ==' }] })));
    vi.stubGlobal('fetch', refusing);
    const response = await (await ready()).handleRequest(generation({ model: SEEDREAM, prompt: 'x' }));
    expect(response.statusCode).toBe(200);
    const sent = sentTasks(refusing);
    expect(sent.map(task => [task.width, task.height])).toEqual([[undefined, undefined], [1024, 1024]]);
    expect(sent[1]!.taskUUID).not.toBe(sent[0]!.taskUUID);
    // FLUX 3 says it as a missing width and height.
    const flux = runwareApi(task => (task.width === undefined ? json({ errors: [{ code: 'missingParameter', parameter: 'width and height', message: 'Missing required parameter.' }] }, 400) : json({ data: [{ taskType: 'imageInference', taskUUID: task.taskUUID, imageBase64Data: 'QQ==' }] })));
    vi.stubGlobal('fetch', flux);
    expect((await (await ready()).handleRequest(generation({ model: SEEDREAM, prompt: 'x' }))).statusCode).toBe(200);
    expect(sentTasks(flux)).toHaveLength(2);
    // A model that picks its own size is never sent one, explicit auto included.
    const choosing = runwareApi();
    vi.stubGlobal('fetch', choosing);
    expect((await (await ready()).handleRequest(generation({ model: GPT, prompt: 'x', size: 'auto' }))).statusCode).toBe(200);
    expect(sentTask(choosing)).not.toHaveProperty('width');
    // A refusal that stands after the resend, or one for another reason, is passed on after one try each.
    const always = runwareApi(() => missing());
    vi.stubGlobal('fetch', always);
    expect((await (await ready()).handleRequest(generation({ model: SEEDREAM, prompt: 'x' }))).statusCode).toBe(400);
    expect(sentTasks(always)).toHaveLength(2);
    const other = runwareApi(() => json({ errors: [{ code: 'invalidPositivePrompt', message: 'Invalid prompt.' }] }, 400));
    vi.stubGlobal('fetch', other);
    expect((await (await ready()).handleRequest(generation({ model: SEEDREAM, prompt: 'x' }))).statusCode).toBe(400);
    expect(sentTasks(other)).toHaveLength(1);
    // Never a second paid task: not when Runware made an image for the task, nor for an error about another task.
    const madeOne = runwareApi(task => json({ data: [{ taskType: 'imageInference', taskUUID: task.taskUUID, imageBase64Data: 'QQ==' }], errors: [{ code: 'missingDimensionParameters', taskUUID: task.taskUUID }] }));
    vi.stubGlobal('fetch', madeOne);
    await (await ready()).handleRequest(generation({ model: SEEDREAM, prompt: 'x' }));
    expect(sentTasks(madeOne)).toHaveLength(1);
    const elsewhere = runwareApi(() => json({ errors: [{ code: 'missingDimensionParameters', taskUUID: 'another-task' }] }, 400));
    vi.stubGlobal('fetch', elsewhere);
    expect((await (await ready()).handleRequest(generation({ model: SEEDREAM, prompt: 'x' }))).statusCode).toBe(400);
    expect(sentTasks(elsewhere)).toHaveLength(1);
  });

  it('answers Runware\'s rate limit 429 with its Retry-After, whether its status or its body says it', async () => {
    const send = async (response: Response) => {
      vi.stubGlobal('fetch', runwareApi(() => response));
      return (await ready()).handleRequest(generation({ model: GPT, prompt: 'x', size: '1024x1024' }));
    };
    const byStatus = await send(new Response(new ReadableStream({ start() {} }), { status: 429, headers: { 'retry-after': '7' } }));
    expect([byStatus.statusCode, byStatus.headers['retry-after']]).toEqual([429, '7']);
    const byBody = await send(json({ errors: [{ code: 'tooManyRequests' }] }));
    expect([byBody.statusCode, byBody.headers['retry-after']]).toEqual([429, undefined]);
  });

  it('refuses inline images too large to reach the buyer in one frame', async () => {
    const big = Buffer.alloc(9 * 1024 * 1024, 1).toString('base64');
    vi.stubGlobal('fetch', runwareApi(task => json({ data: [0, 1].map(index => ({ taskUUID: task.taskUUID, imageUUID: `i${index}`, imageBase64Data: big })) })));
    const response = await (await ready()).handleRequest(generation({ model: GPT, prompt: 'x', n: 2, size: '1024x1024' }));
    expect([response.statusCode, parse(response).error.message]).toEqual([400, expect.stringMatching(/too large to send inline/)]);
  });

  it('keeps Runware\'s error text out of the log in content-free mode', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('ANTSEED_CONTENT_FREE_LOGS', '1');
    try {
      vi.stubGlobal('fetch', runwareApi(() => json({ errors: [{ code: 'providerError', message: 'failed on "a secret prompt"' }] }, 500)));
      expect((await (await ready()).handleRequest(generation({ model: GPT, prompt: 'a secret prompt', size: '1024x1024' }))).statusCode).toBe(502);
      vi.stubGlobal('fetch', runwareApi(() => { throw new Error('socket closed after "a secret prompt"'); }));
      expect((await (await ready()).handleRequest(generation({ model: GPT, prompt: 'a secret prompt', size: '1024x1024' }))).statusCode).toBe(502);
      const logged = warn.mock.calls.map(call => call.join(' ')).join('\n');
      expect(logged).toContain('providerError');
      expect(logged).not.toContain('secret');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('answers 504 when Runware takes too long, and 429 past its concurrency', async () => {
    vi.stubGlobal('fetch', runwareApi(() => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); }));
    expect((await (await ready()).handleRequest(generation({ model: GPT, prompt: 'x' }))).statusCode).toBe(504);
    let release!: () => void;
    vi.stubGlobal('fetch', runwareApi(() => new Promise<Response>(resolve => { release = () => resolve(json({ data: [] })); })));
    const p = provider({ ANTSEED_MAX_CONCURRENCY: '1' });
    const first = p.handleRequest(generation({ model: GPT, prompt: 'x' }));
    await vi.waitFor(() => expect(release).toBeDefined());
    expect((await p.handleRequest(generation({ model: GPT, prompt: 'x' }))).statusCode).toBe(429);
    release();
    await first;
  });
});

describe('health', () => {
  it('reads each model\'s status from Runware\'s public model list, a free call', async () => {
    const index = (rows: unknown) => vi.fn(async () => json(rows));
    vi.stubGlobal('fetch', index(INDEX));
    expect(await provider().checkServiceHealth!([GPT, SEEDREAM])).toEqual({ [GPT]: { status: 'available' }, [SEEDREAM]: { status: 'available' } });
    vi.stubGlobal('fetch', index([{ ...INDEX[1], status: 'coming-soon' }]));
    expect(await provider().checkServiceHealth!([GPT, SEEDREAM])).toEqual({
      [GPT]: { status: 'unknown', reason: `Runware does not list ${AIRS[GPT]} publicly` },
      [SEEDREAM]: { status: 'unavailable', reason: `Runware reports ${AIRS[SEEDREAM]} coming-soon` },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
    expect((await provider().checkServiceHealth!([GPT]))[GPT]?.status).toBe('unknown');
  });

  it('stops advertising when the Runware balance runs out', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ data: [{ taskType: 'accountManagement', balance: 3 }] })));
    expect(await provider({ RUNWARE_IMAGE_MIN_BALANCE_USD: '5' }).checkUpstreamAccount!()).toMatchObject({ status: 'unavailable', outOfCredit: true });
  });
});
