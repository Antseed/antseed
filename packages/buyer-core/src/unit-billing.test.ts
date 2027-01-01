import { describe, expect, it, vi } from 'vitest';
import type { UnitBillingContext, UnitBillingModelV1 } from '@antseed/protocol/billing';
import { validateUnitBillingUsage } from '@antseed/protocol/billing';
import { checkImageAnswer, describeImageSizeMismatch } from './image-answer.js';
import {
  captureUnitBillingContext,
  computeFinalUnitBilling,
  estimateUnitRequestCost,
  extractUnitResponseUsage,
  isUnitBilledProtocol,
  validateUnitBillingModelForProtocolV1,
} from './unit-billing.js';

const videoModel: UnitBillingModelV1 = { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.1 }] };
const response = (body: object, statusCode = 200) => ({
  requestId: 'request',
  statusCode,
  headers: {},
  body: new TextEncoder().encode(JSON.stringify(body)),
});

function capture(
  path = '/api/v1/video/queue',
  body: object = { model: 'wan-2.5', duration: '8s' },
  method = 'POST',
) {
  return captureUnitBillingContext({
    sellerPeerId: 'a'.repeat(40),
    provider: 'venice',
    service: 'wan-2.5',
    serviceApiProtocol: 'venice-video',
    request: {
      requestId: 'request',
      method,
      path,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify(body)),
    },
  });
}

describe('acceptance-based video metering', () => {
  it('bills the requested duration once on acceptance, not on retrieve', () => {
    const captured = capture();
    expect(computeFinalUnitBilling(videoModel, captured.context, response({ queue_id: 'task' }), captured.requestFacts).costUsdc).toBe(800000n);
    const followUp = capture('/api/v1/video/retrieve', { model: 'wan-2.5', queue_id: 'task' });
    expect(computeFinalUnitBilling(videoModel, followUp.context, response({ status: 'SUCCEEDED' }), followUp.requestFacts).costUsdc).toBe(0n);
  });

  it('rejects missing duration and unmatched tiers before submission', () => {
    const missing = capture('/api/v1/video/queue', { model: 'wan-2.5' });
    expect(() => estimateUnitRequestCost(videoModel, missing.context, missing.requestUsage)).toThrow(/duration/);
    const captured = capture();
    const tier: UnitBillingModelV1 = { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.1, match: { resolution: '1080p' } }] };
    expect(() => estimateUnitRequestCost(tier, captured.context, captured.requestUsage)).toThrow(/No billing component/);
  });

  it('rejects non-video requests priced with a video protocol', () => {
    expect(() => capture('/v1/images/generations', { model: 'wan-2.5' })).toThrow(/native video request/);
  });

  it('allows fixed per-generation prices without duration', () => {
    const captured = capture('/api/v1/video/queue', { model: 'wan-2.5' });
    const fixed: UnitBillingModelV1 = { version: 1, components: [{ unit: 'video_generations', priceUsd: 0.5 }] };
    expect(computeFinalUnitBilling(fixed, captured.context, response({ queue_id: 'task' }), captured.requestFacts).costUsdc).toBe(500000n);
  });

  it('charges zero for rejected or malformed acceptances and rejects inflated reports', () => {
    const captured = capture();
    for (const rejected of [response({ queue_id: 'task' }, 400), response({}), response({ queue_id: 'task', error: 'failed' })]) {
      expect(computeFinalUnitBilling(videoModel, captured.context, rejected, captured.requestFacts).costUsdc).toBe(0n);
    }
    expect(() => validateUnitBillingUsage(
      videoModel,
      captured.context,
      { version: 1, units: { video_seconds: '9' } },
      900000n,
      1,
      { units: { video_seconds: 8 } },
    )).toThrow();
  });
});

describe('unit billing adapters', () => {
  const imageContext: UnitBillingContext = {
    sellerPeerId: 'a'.repeat(40),
    provider: 'openai',
    service: 'image',
    serviceApiProtocol: 'openai-images',
  };

  it('bills one completed request per well-formed routing response', () => {
    const model: UnitBillingModelV1 = { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.001 }] };
    const context: UnitBillingContext = { ...imageContext, serviceApiProtocol: 'irp-suggest', unitLimits: { completed_requests: 1 } };
    const response = (statusCode: number, body: unknown) => ({
      requestId: 'r', statusCode, headers: {}, body: new TextEncoder().encode(JSON.stringify(body)),
    });
    const ranked = { id: 'r', object: 'routing.ranking', created: 1, router: { id: 'a', version: '1' }, ranked: [{ candidate_id: 'c' }] };

    expect(isUnitBilledProtocol('irp-suggest')).toBe(true);
    expect(validateUnitBillingModelForProtocolV1('irp-suggest', model)).toEqual([]);
    expect(validateUnitBillingModelForProtocolV1('openai-images', model)).toEqual(['completed_requests is not supported for openai-images']);
    const facts = { kind: 'routing' as const, protocol: 'irp-suggest' as const, candidateIds: ['c', 'd'] };
    const cost = (statusCode: number, body: unknown) => computeFinalUnitBilling(model, context, response(statusCode, body), facts).costUsdc;
    expect(cost(200, ranked)).toBe(1_000n);
    expect(cost(200, { ...ranked, ranked: [{ candidate_id: 'nope' }, null, { candidate_id: 'd' }] })).toBe(1_000n);
    expect(cost(200, { ...ranked, ranked: [] })).toBe(0n);
    expect(cost(200, 'garbage')).toBe(0n);
    expect(cost(500, ranked)).toBe(0n);
    // Rankings the buyer's client rejects are never billable.
    expect(cost(200, { ...ranked, ranked: [null] })).toBe(0n);
    expect(cost(200, { ...ranked, ranked: [{ candidate_id: 'nope' }] })).toBe(0n);
    expect(cost(200, { object: 'routing.ranking', ranked: [{ candidate_id: 'c' }] })).toBe(0n);
    expect(computeFinalUnitBilling(model, context, response(200, ranked), { kind: 'routing', protocol: 'irp-suggest', candidateIds: [] }).costUsdc).toBe(0n);
  });

  it('captures the candidate ids a rank request sends as its routing billing facts', () => {
    const body = { request: { messages: [] }, routing: { candidates: [{ id: 'c' }, { id: 7 }, null, { id: 'd' }] } };
    const captured = captureUnitBillingContext({
      sellerPeerId: 'a'.repeat(40), provider: 'alpha', service: 'alpha-route', serviceApiProtocol: 'irp-suggest',
      request: { requestId: 'r', method: 'POST', path: '/v1/routing/rank', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify(body)) },
    });
    expect(captured.requestFacts).toEqual({ kind: 'routing', protocol: 'irp-suggest', candidateIds: ['c', 'd'] });
  });

  it('routes image and Venice video billing through their adapters', () => {
    const image: UnitBillingModelV1 = { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] };

    expect(isUnitBilledProtocol('openai-images')).toBe(true);
    expect(isUnitBilledProtocol('venice-video')).toBe(true);
    expect(isUnitBilledProtocol('openai-responses')).toBe(false);
    expect(validateUnitBillingModelForProtocolV1('openai-images', image)).toEqual([]);
    expect(validateUnitBillingModelForProtocolV1('venice-video', videoModel)).toEqual([]);
    expect(validateUnitBillingModelForProtocolV1('openai-images', videoModel)).toEqual(['video_seconds is not supported for openai-images']);
    expect(estimateUnitRequestCost(image, imageContext, { units: { output_images: 2 } })).toBe(80_000n);
  });

  it('measures only with an explicit, matching protocol', () => {
    const video = capture();
    expect(() => extractUnitResponseUsage('openai-responses', response({}), video.requestFacts)).toThrow('Unit billing is not supported for openai-responses');
    expect(() => extractUnitResponseUsage('openai-images', response({ data: [{ b64_json: 'x' }] }), video.requestFacts)).toThrow('image billing cannot measure video request facts');
    expect(extractUnitResponseUsage('venice-video', response({ queue_id: 'task' }), video.requestFacts).usage).toEqual({ units: { video_generations: 1, video_seconds: 8 } });
  });

  it('fails closed for completed-request billing', () => {
    const completed: UnitBillingModelV1 = { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.1 }] };
    expect(validateUnitBillingModelForProtocolV1('openai-images', completed)).toEqual(['completed_requests is not supported for openai-images']);
    expect(() => estimateUnitRequestCost(completed, imageContext, { units: { completed_requests: 1 } })).toThrow('completed_requests is not supported for openai-images');
  });
});

describe('streamed image answers', () => {
  const imageModel: UnitBillingModelV1 = { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] };
  const capture = (path: string, n?: number) => captureUnitBillingContext({
    sellerPeerId: 'a'.repeat(40), provider: 'openai', service: 'image', serviceApiProtocol: 'openai-images',
    request: { requestId: 'r', method: 'POST', path, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'image', prompt: 'A tree', stream: true, ...(n ? { n } : {}) })) },
  });
  /** An answer streamed as OpenAI streams images: an `event:` line, then the event as JSON data. */
  const stream = (events: Array<Record<string, unknown>>) => ({
    requestId: 'r', statusCode: 200, headers: { 'content-type': 'text/event-stream' },
    body: new TextEncoder().encode(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('')),
  });
  const bill = (path: string, events: Array<Record<string, unknown>>, n?: number) => {
    const captured = capture(path, n);
    return computeFinalUnitBilling(imageModel, captured.context, stream(events), captured.requestFacts);
  };
  const usage = { input_tokens: 50, output_tokens: 4160, total_tokens: 4210 };

  it('bills the final images of a stream, not its partial previews', () => {
    const billed = bill('/v1/images/generations', [
      { type: 'image_generation.partial_image', b64_json: 'cGFydA==', partial_image_index: 0 },
      { type: 'image_generation.partial_image', b64_json: 'cGFydA==', partial_image_index: 1 },
      { type: 'image_generation.completed', b64_json: 'aW1hZ2U=', usage },
    ]);
    expect({ cost: billed.costUsdc, units: billed.usage.units }).toEqual({ cost: 40_000n, units: { output_images: 1 } });
  });

  it('bills an edit stream the same way', () => {
    const billed = bill('/v1/images/edits', [
      { type: 'image_edit.partial_image', b64_json: 'cGFydA==', partial_image_index: 0 },
      { type: 'image_edit.completed', b64_json: 'aW1hZ2U=', usage },
    ]);
    expect(billed.costUsdc).toBe(40_000n);
  });

  it('bills no more images than the request asked for', () => {
    const completed = { type: 'image_generation.completed', b64_json: 'aW1hZ2U=' };
    expect(bill('/v1/images/generations', [completed, completed], 2).costUsdc).toBe(80_000n);
    expect(bill('/v1/images/generations', [completed, completed, completed], 2).costUsdc).toBe(80_000n);
  });

  it('bills nothing for a stream that carried no final image', () => {
    for (const events of [
      [{ type: 'image_generation.partial_image', b64_json: 'cGFydA==' }],
      [{ type: 'image_generation.completed', b64_json: '' }],
      [{ type: 'image_generation.failed', b64_json: 'aW1hZ2U=' }],
      [{ error: { message: 'The image could not be made' } }],
    ]) {
      expect(bill('/v1/images/generations', events).costUsdc, JSON.stringify(events)).toBe(0n);
    }
    // Two images as two data lines of one event join into no JSON a client can read: no image.
    const joined = capture('/v1/images/generations', 2);
    const twoLines = { requestId: 'r', statusCode: 200, headers: {}, body: new TextEncoder().encode(`event: image_generation.completed\ndata: ${JSON.stringify({ type: 'image_generation.completed', b64_json: 'aW1hZ2U=' })}\ndata: ${JSON.stringify({ type: 'image_generation.completed', b64_json: 'aW1hZ2U=' })}\n\n`) };
    expect(computeFinalUnitBilling(imageModel, joined.context, twoLines, joined.requestFacts).costUsdc).toBe(0n);
    // The `event:` line alone names no image: the data has to say what it is.
    const captured = capture('/v1/images/generations');
    const named = { requestId: 'r', statusCode: 200, headers: {}, body: new TextEncoder().encode('event: image_generation.completed\ndata: {"b64_json":"aW1hZ2U="}\n\n') };
    expect(computeFinalUnitBilling(imageModel, captured.context, named, captured.requestFacts).costUsdc).toBe(0n);
  });

  it('bills no image for an event a client could not read', () => {
    const completed = JSON.stringify({ type: 'image_generation.completed', b64_json: 'aW1hZ2U=' });
    for (const [why, text] of [
      // A client joins the event's data lines into one payload, which is not JSON.
      ['a final image followed by a line that is not JSON', `event: image_generation.completed\ndata: ${completed}\ndata: not json\n\n`],
      // A client drops an event the stream ended inside, before its closing blank line.
      ['a final image the stream ended inside', `event: image_generation.completed\ndata: ${completed}\n`],
    ]) {
      const captured = capture('/v1/images/generations');
      const response = { requestId: 'r', statusCode: 200, headers: {}, body: new TextEncoder().encode(text) };
      expect(computeFinalUnitBilling(imageModel, captured.context, response, captured.requestFacts).costUsdc, why).toBe(0n);
    }
  });

  it('bills the images that arrived before a stream was cut', () => {
    const billed = bill('/v1/images/generations', [
      { type: 'image_generation.completed', b64_json: 'aW1hZ2U=' },
      { type: 'error', error: { message: 'Upstream stream ended early' } },
    ], 2);
    expect(billed.costUsdc).toBe(40_000n);
  });

  it('reads the tokens of a streamed answer', () => {
    const captured = capture('/v1/images/generations');
    const measured = extractUnitResponseUsage('openai-images', stream([{ type: 'image_generation.completed', b64_json: 'aW1hZ2U=', usage }]), captured.requestFacts);
    expect(measured.tokenUsage).toMatchObject({ inputTokens: 50, outputTokens: 4160 });
  });
});

describe('images of another size than the request asked for', () => {
  const imageModel: UnitBillingModelV1 = { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] };
  const usage = { input_tokens: 50, output_tokens: 4160, total_tokens: 4210 };
  /** The start of a PNG, as far as its size. */
  const png = (width: number, height: number): string => {
    const bytes = new Uint8Array(33);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(bytes.buffer).setUint32(16, width);
    new DataView(bytes.buffer).setUint32(20, height);
    return btoa(String.fromCharCode(...bytes));
  };
  const asked = { b64_json: png(1536, 1024) };
  const smaller = { b64_json: png(1280, 720) };
  const bill = (size: string | undefined, images: object[], streamed = false, rewrite = (stream: string) => stream) => {
    const captured = captureUnitBillingContext({
      sellerPeerId: 'a'.repeat(40), provider: 'openai', service: 'image', serviceApiProtocol: 'openai-images',
      request: {
        requestId: 'r', method: 'POST', path: '/v1/images/generations', headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'image', prompt: 'A tree', n: images.length, stream: streamed, ...(size ? { size } : {}) })),
      },
    });
    const text = streamed
      ? rewrite(images.map((image) => `event: image_generation.completed\ndata: ${JSON.stringify({ type: 'image_generation.completed', ...image, usage })}\n\n`).join(''))
      : JSON.stringify({ data: images, usage });
    const billed = computeFinalUnitBilling(imageModel, captured.context, { requestId: 'r', statusCode: 200, headers: {}, body: new TextEncoder().encode(text) }, captured.requestFacts);
    return { cost: billed.costUsdc, images: billed.usage.units.output_images, tokens: billed.tokenUsage.outputTokens, mismatch: billed.imageSizeMismatch };
  };

  it.each([['a JSON answer', false], ['a stream', true]])('bills no image and no tokens for %s', (_name, streamed) => {
    expect(bill('1536x1024', [smaller], streamed)).toEqual({
      cost: 0n, images: 0, tokens: 0,
      mismatch: { requested: { width: 1536, height: 1024 }, returned: [{ width: 1280, height: 720 }], everyImage: true },
    });
  });

  it.each([['LF', '\n'], ['CR LF', '\r\n'], ['CR', '\r']])('reads the events of a stream whose lines end in %s', (_name, lineEnd) => {
    const written = (stream: string) => stream.replaceAll('\n', lineEnd);
    expect(bill('1536x1024', [smaller, smaller], true, written)).toMatchObject({ cost: 0n, images: 0, tokens: 0, mismatch: { everyImage: true } });
    expect(bill('1536x1024', [asked, asked], true, written)).toEqual({ cost: 80_000n, images: 2, tokens: 4160, mismatch: undefined });
  });

  it.each([['a space before the field name', ' data:'], ['another field name', 'Data:']])('bills no image that clients do not read, behind %s', (_name, field) => {
    const hideLast = (stream: string) => `${stream.slice(0, stream.lastIndexOf('data:'))}${field}${stream.slice(stream.lastIndexOf('data:') + 5)}`;
    expect(bill('1536x1024', [smaller, asked], true, hideLast)).toMatchObject({ cost: 0n, images: 0, tokens: 0, mismatch: { returned: [{ width: 1280, height: 720 }], everyImage: true } });
  });

  it('bills an image of the requested size in full', () => {
    for (const streamed of [false, true]) {
      expect(bill('1536x1024', [asked], streamed)).toEqual({ cost: 40_000n, images: 1, tokens: 4160, mismatch: undefined });
    }
  });

  it.each<[string, number, (text: string) => string]>([
    ['standard decoders skip underscores', 5_383, (text) => `${text.slice(0, 6)}_${text.slice(6)}`],
    ['a data URL decodes an escaped character', 4_855, (text) => `${text.slice(0, 6)}%41${text.slice(7)}`],
  ])('refuses an image that has another size when %s', (_name, decoyAt, encode) => {
    // A 512x512 JPEG behind two comments; the second holds a frame of the requested size, for decoders that misread the first one's length.
    const frame = (width: number, height: number) => [0xff, 0xc0, 0, 11, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0];
    const comment = (length: number) => [0xff, 0xfe, (length + 2) >> 8, (length + 2) & 0xff, ...Array<number>(length).fill(0)];
    const text = Buffer.from([0xff, 0xd8, ...comment(30), ...comment(4_094), ...frame(512, 512), 0xff, 0xd9]).toString('base64');
    const decoy = Buffer.from(frame(1536, 1024)).toString('base64').replace(/=+$/, '');
    const encoded = encode(text.slice(0, decoyAt) + decoy + text.slice(decoyAt + decoy.length));
    for (const streamed of [false, true]) {
      expect(bill('1536x1024', [{ b64_json: encoded }], streamed)).toMatchObject({
        cost: 0n, images: 0, tokens: 0,
        mismatch: { requested: { width: 1536, height: 1024 }, returned: [null], everyImage: true },
      });
    }
  });

  it.each<[string, (text: string) => string]>([
    ['with an escaped character', (text) => `%u00${text.charCodeAt(0).toString(16)}${text.slice(1)}`],
    ['with a split escape', (text) => `%${text.charCodeAt(0).toString(16)}${text.slice(1, 11)}%\n${text.slice(11)}`],
    ['with a character escaped as UTF-8', (text) => encodeURIComponent(String.fromCharCode(text.charCodeAt(0) + 0x100)) + text.slice(1)],
    ['with a character above the ASCII range', (text) => String.fromCharCode(text.charCodeAt(0) + 0x100) + text.slice(1)],
    ['with a stray character', (text) => `!${text}`],
  ])('bills no image %s, whatever its size', (_name, encode) => {
    for (const image of [asked, smaller]) {
      for (const streamed of [false, true]) {
        expect(bill('1536x1024', [{ b64_json: encode(image.b64_json) }], streamed)).toMatchObject({ cost: 0n, images: 0, tokens: 0, mismatch: { returned: [null], everyImage: true } });
      }
      expect(bill('auto', [{ b64_json: encode(image.b64_json) }])).toMatchObject({ cost: 40_000n, images: 1, mismatch: undefined });
    }
  });

  it.each(['====', 'A===', `${btoa('GIF')}==`])('bills no image for %s, which is no whole base64', (b64_json) => {
    for (const streamed of [false, true]) {
      expect(bill('1536x1024', [{ b64_json }], streamed)).toMatchObject({ cost: 0n, images: 0, tokens: 0, mismatch: { returned: [null], everyImage: true } });
    }
  });

  it('bills no image in the URL-safe alphabet, in any format', () => {
    const le24 = (value: number) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff];
    const webp = Buffer.from([
      ...Buffer.from('RIFF'), 22, 0, 0, 0, ...Buffer.from('WEBPVP8X'), 10, 0, 0, 0, 0, 0, 0, 0, ...le24(1536 - 1), ...le24(1024 - 1),
    ]);
    const withMetadata = Buffer.concat([Buffer.from(asked.b64_json, 'base64'), Buffer.alloc(30, 0xff)]);
    for (const file of [webp, withMetadata]) {
      expect(bill('1536x1024', [{ b64_json: file.toString('base64') }])).toMatchObject({ cost: 40_000n, mismatch: undefined });
      expect(bill('1536x1024', [{ b64_json: file.toString('base64url') }])).toMatchObject({ cost: 0n, images: 0, mismatch: { returned: [null], everyImage: true } });
    }
  });

  it('says why an image was refused', () => {
    const urlSafe = { b64_json: '_9j_' };
    const reason = (...images: object[]) => describeImageSizeMismatch(bill('1536x1024', images).mismatch!);
    const other = 'Upstream returned image size 1280x720, which does not match requested size 1536x1024.';
    const unread = 'Upstream returned an image that is not standard base64, so its size can\'t be checked against requested size 1536x1024.';
    expect(reason(smaller, smaller)).toBe(other);
    expect(reason(urlSafe, urlSafe)).toBe(unread);
    expect(reason(asked, urlSafe, smaller)).toBe(`${other} ${unread}`);
  });

  it('bills an answer its caller already read without reading it again', () => {
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const captured = captureUnitBillingContext({
        sellerPeerId: 'a'.repeat(40), provider: 'openai', service: 'image', serviceApiProtocol: 'openai-images',
        request: { requestId: 'r', method: 'POST', path: '/v1/images/generations', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{"model":"image","prompt":"A tree","n":2,"size":"1536x1024"}') },
      });
      const response = { requestId: 'r', statusCode: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify({ data: [asked, smaller], usage })) };
      const checked = checkImageAnswer(response.body, '1536x1024');
      const again = computeFinalUnitBilling(imageModel, captured.context, response, captured.requestFacts);
      parse.mockClear();
      expect(computeFinalUnitBilling(imageModel, captured.context, response, captured.requestFacts, checked)).toEqual(again);
      expect(again).toMatchObject({ costUsdc: 40_000n, imageSizeMismatch: checked.sizeMismatch });
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it('does not take a portrait image for the landscape one asked for', () => {
    expect(bill('1536x1024', [{ b64_json: png(1024, 1536) }]).cost).toBe(0n);
  });

  it.each([
    ['one pixel narrower', 1535, 1024], ['one pixel wider', 1537, 1024], ['one pixel lower', 1536, 1023], ['one pixel higher', 1536, 1025],
    ['rounded down to a multiple of 32', 1536, 992],
  ])('does not take an image %s than asked for', (_name, width, height) => {
    expect(bill('1536x1024', [{ b64_json: png(width, height) }])).toMatchObject({ cost: 0n, images: 0, tokens: 0 });
  });

  it('bills only the images of the requested size in a mixed answer', () => {
    expect(bill('1536x1024', [asked, smaller])).toMatchObject({ cost: 40_000n, images: 1, tokens: 4160, mismatch: { everyImage: false } });
    expect(bill('1536x1024', [{ url: 'https://example.com/a.png' }, smaller])).toMatchObject({ cost: 40_000n, images: 1, mismatch: { everyImage: false } });
  });

  it.each([[undefined], ['auto'], ['square_hd']])('bills any size when the request names no pixels (%s)', (size) => {
    expect(bill(size, [smaller])).toMatchObject({ cost: 40_000n, images: 1, mismatch: undefined });
  });

  it.each<[string, object]>([
    ['a linked image', { url: 'https://example.com/a.png' }],
    ['a format it does not read', { b64_json: btoa('mock-image-bytes') }],
  ])('bills %s, whose size it cannot see', (_name, image) => {
    expect(bill('1536x1024', [image])).toMatchObject({ cost: 40_000n, images: 1, mismatch: undefined });
  });
});
