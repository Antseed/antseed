import { describe, expect, it } from 'vitest';
import { encodeHttpResponse, type SerializedHttpRequest } from '@antseed/node';
import { imageAnswer, ImageRequestError, imageDataUrl, imageRequestService, MAX_IMAGE_ANSWER_BYTES, readImageEditForm } from './image-request.js';

const multipart = (parts: Array<{ name: string; value: string; filename?: string; type?: string }>): SerializedHttpRequest => {
  const boundary = 'b0undary';
  const body = parts.map(part => `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"${part.filename ? `; filename="${part.filename}"\r\nContent-Type: ${part.type ?? 'image/png'}` : ''}\r\n\r\n${part.value}\r\n`).join('') + `--${boundary}--\r\n`;
  return { requestId: 'r', method: 'POST', path: '/v1/images/edits', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body: Buffer.from(body) };
};

describe('readImageEditForm', () => {
  const edit = multipart([
    { name: 'model', value: 'm' },
    { name: 'prompt', value: 'make it blue' },
    { name: 'image[]', value: 'a', filename: 'a.png' },
    { name: 'image[]', value: 'b', filename: 'b.png' },
    { name: 'mask', value: 'c', filename: 'mask.png' },
  ]);

  it('reads the fields, images and mask the edit was billed for', async () => {
    const form = await readImageEditForm(edit, { fields: { model: 'm', prompt: 'make it blue' }, imageEditFiles: 3 });
    expect(form.fields).toEqual({ model: 'm', prompt: 'make it blue' });
    expect(form.images).toHaveLength(2);
    expect(form.mask).toBeDefined();
  });

  it('refuses a form read differently from how it was billed', async () => {
    await expect(readImageEditForm(edit, { fields: { model: 'm', prompt: 'other' }, imageEditFiles: 3 })).rejects.toMatchObject({ statusCode: 400, param: 'prompt' });
    await expect(readImageEditForm(edit, { fields: { model: 'm', prompt: 'make it blue' }, imageEditFiles: 2 })).rejects.toMatchObject({ statusCode: 400, param: 'image' });
    await expect(readImageEditForm(edit, null)).rejects.toBeInstanceOf(ImageRequestError);
  });

  it('refuses an edit that is not multipart or has no image', async () => {
    await expect(readImageEditForm({ ...edit, headers: { 'content-type': 'application/json' } }, null)).rejects.toMatchObject({ statusCode: 415 });
    const noImage = multipart([{ name: 'model', value: 'm' }]);
    await expect(readImageEditForm(noImage, { fields: { model: 'm' }, imageEditFiles: 0 })).rejects.toMatchObject({ statusCode: 400, param: 'image' });
  });
});

describe('imageDataUrl', () => {
  it('keeps an image type and falls back to PNG', async () => {
    expect(await imageDataUrl(new Blob(['x'], { type: 'image/webp' }))).toBe('data:image/webp;base64,eA==');
    expect(await imageDataUrl(new Blob(['x'], { type: 'text/html' }))).toBe('data:image/png;base64,eA==');
  });
});

describe('imageRequestService', () => {
  const request = (headers: Record<string, string> = {}): SerializedHttpRequest => ({ requestId: 'r', method: 'POST', path: '/v1/images/generations', headers, body: Buffer.alloc(0) });

  it('matches the named service case-insensitively, and a routing header must name the same one', () => {
    expect(imageRequestService(request(), { model: 'Seedream' }, ['seedream', 'flux'])).toBe('seedream');
    expect(imageRequestService(request({ 'X-Antseed-Service': 'SEEDREAM' }), { model: 'seedream' }, ['seedream'])).toBe('seedream');
    expect(() => imageRequestService(request({ 'x-antseed-service': 'flux' }), { model: 'seedream' }, ['seedream', 'flux'])).toThrow(/does not match/);
    expect(() => imageRequestService(request(), { model: 'other' }, ['seedream'])).toThrow(/Unknown image model/);
  });
});

describe('imageAnswer', () => {
  /** What an encrypted TCP frame holds (`MAX_FRAME_PLAINTEXT_BYTES`), and the protocol frame header inside it. */
  const FRAME_PLAINTEXT_BYTES = 16 * 1024 * 1024;
  const PROTOCOL_FRAME_HEADER_BYTES = 9;
  const requestId = '0b8f9c3e-6a52-4c1f-9d55-2f0f6c1b7a10';
  const answerOf = (base64Length: number) => imageAnswer(requestId, [{ b64_json: 'A'.repeat(base64Length) }]);

  it('sends the largest answer it allows in one frame, and refuses a larger one', () => {
    const overhead = answerOf(0).body.length;
    const largest = answerOf(MAX_IMAGE_ANSWER_BYTES - overhead);
    expect(largest.statusCode).toBe(200);
    expect(largest.body.length).toBe(MAX_IMAGE_ANSWER_BYTES);
    // As the seller sends it, with the headers a seller may add.
    const sent = encodeHttpResponse({ ...largest, headers: { ...largest.headers, 'x-antseed-example-header': 'x'.repeat(256) } });
    expect(sent.length + PROTOCOL_FRAME_HEADER_BYTES).toBeLessThanOrEqual(FRAME_PLAINTEXT_BYTES);
    const tooLarge = answerOf(MAX_IMAGE_ANSWER_BYTES - overhead + 1);
    expect(tooLarge.statusCode).toBe(400);
    expect(JSON.parse(Buffer.from(tooLarge.body).toString()).error.message).toMatch(/too large to send inline/);
  });
});
