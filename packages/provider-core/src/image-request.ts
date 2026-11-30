import type { SerializedHttpRequest } from '@antseed/node';
import { getHeader } from './http-relay.js';

/* Reading OpenAI Images API requests (`/v1/images/generations` and `/v1/images/edits`) the way they were billed. */

/** A request the seller refuses, answered as an OpenAI error with this status and, when it names one, the field. */
export class ImageRequestError extends Error {
  constructor(readonly statusCode: number, message: string, readonly param?: string) {
    super(message);
  }
}

/** How the seller's billing read an edit's multipart form: `parseMultipartForm` from `@antseed/api-adapter`. */
export interface BilledImageForm {
  fields: Record<string, string>;
  imageEditFiles: number;
}

/** OpenAI clients send several images as repeated `image[]` parts, one image as `image`. */
const IMAGE_FIELDS = new Set(['image', 'image[]']);

/**
 * An edit's images, mask and text fields from its multipart form. `billed` is the seller's own reading of the
 * form, which priced the edit: it skips oversized text fields and keeps the first of a name, and counts the image
 * files. Anything read differently here (a padded quality, a repeated field, another number of files) could buy a
 * dearer edit than the one billed, so it is refused.
 */
export async function readImageEditForm(
  request: SerializedHttpRequest,
  billed: BilledImageForm | null,
): Promise<{ fields: Record<string, string>; images: Blob[]; mask?: Blob }> {
  const contentType = getHeader(request.headers, 'content-type');
  if (!/^multipart\/form-data(?:\s*;|$)/i.test(contentType)) throw new ImageRequestError(415, 'Image edits require multipart/form-data.');
  let form: FormData;
  try {
    form = await new Request('http://localhost', { method: 'POST', headers: { 'content-type': contentType }, body: request.body }).formData();
  } catch {
    throw new ImageRequestError(400, 'Invalid multipart image edit request.');
  }
  const billedFields = billed?.fields ?? {};
  const fields: Record<string, string> = {};
  const images: Blob[] = [];
  let mask: Blob | undefined;
  for (const [field, value] of form.entries()) {
    if (IMAGE_FIELDS.has(field) || field === 'mask') {
      if (typeof value === 'string') throw new ImageRequestError(400, `"${field}" must be an image file.`, field);
      if (field === 'mask') mask = value;
      else images.push(value);
    } else if (typeof value !== 'string' || billedFields[field] !== value) {
      throw new ImageRequestError(400, `The "${field}" field is too long, repeated or a file.`, field);
    } else {
      fields[field] = value;
    }
  }
  if (images.length === 0) throw new ImageRequestError(400, 'Image edits require one or more image files.', 'image');
  // Upstreams bill each image sent as input, and the seller priced the edit by its own count of them.
  if (images.length + (mask ? 1 : 0) !== (billed?.imageEditFiles ?? 0)) {
    throw new ImageRequestError(400, 'The image files could not be read the way the edit was priced.', 'image');
  }
  return { fields, images, ...(mask ? { mask } : {}) };
}

/** An image file as a data URL, typed `image/png` when the part names no image type. */
export async function imageDataUrl(file: Blob): Promise<string> {
  const type = file.type && /^image\/[a-z0-9.+-]+$/i.test(file.type) ? file.type : 'image/png';
  return `data:${type};base64,${Buffer.from(await file.arrayBuffer()).toString('base64')}`;
}

/**
 * The service an image request was priced by: its `service` or `model` field, matched case-insensitively among
 * `services`. A routing header must name the same one.
 */
export function imageRequestService(request: SerializedHttpRequest, fields: Record<string, unknown>, services: readonly string[]): string {
  const named = typeof (fields.service ?? fields.model) === 'string' ? String(fields.service ?? fields.model).trim() : '';
  const service = services.find(candidate => candidate.toLowerCase() === named.toLowerCase());
  if (!service) throw new ImageRequestError(400, `Unknown image model "${named}".`, 'model');
  const headerService = getHeader(request.headers, 'x-antseed-service').trim();
  if (headerService && headerService.toLowerCase() !== service.toLowerCase()) {
    throw new ImageRequestError(400, `x-antseed-service "${headerService}" does not match the requested model "${service}".`, 'model');
  }
  return service;
}

/**
 * A response's body, or null once it passes `maxBytes`: the body is read in
 * chunks and the read cancelled at the limit, whatever Content-Length says.
 */
export async function readBounded(response: Response, maxBytes: number): Promise<Buffer | null> {
  const length = Number(response.headers.get('content-length'));
  if (!response.body || (Number.isFinite(length) && length > maxBytes)) {
    await response.body?.cancel();
    return response.body ? null : Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}
