import type { SerializedHttpRequest, SerializedHttpResponse } from '@antseed/node';
import { getHeader } from './http-relay.js';
import { openAiError } from './openai-error.js';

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
 * The largest image answer a seller sends. It reaches the buyer in one frame, and an encrypted TCP frame holds 16 MiB
 * (`MAX_FRAME_PLAINTEXT_BYTES` in node's `p2p/secure-channel.ts`); the rest leaves room for the frame and its headers.
 * A larger frame fails and closes the connection.
 */
export const MAX_IMAGE_ANSWER_BYTES = 16 * 1024 * 1024 - 64 * 1024;

/**
 * The OpenAI Images answer carrying `data`, or a 400 when it would pass `MAX_IMAGE_ANSWER_BYTES`: inline images that
 * large can't reach the buyer, who can ask for fewer, smaller or linked ones.
 */
export function imageAnswer(requestId: string, data: ReadonlyArray<{ url: string } | { b64_json: string }>): SerializedHttpResponse {
  const body = Buffer.from(JSON.stringify({ created: Math.floor(Date.now() / 1000), data }));
  if (body.length > MAX_IMAGE_ANSWER_BYTES) return imageAnswerTooLarge(requestId);
  return { requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body };
}

/** The answer to a request whose images are too large to send inline. */
export function imageAnswerTooLarge(requestId: string): SerializedHttpResponse {
  const limitMiB = (MAX_IMAGE_ANSWER_BYTES / (1024 * 1024)).toFixed(1);
  return openAiError(requestId, 400, `The images are too large to send inline (over ${limitMiB} MiB): ask for fewer or smaller images, or response_format=url.`, 'response_format');
}
