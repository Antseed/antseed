import type { SerializedHttpRequest, SerializedHttpResponse } from '@antseed/protocol/http';
import {
  detectRequestServiceApiProtocol,
  extractImageRequestFacts,
  extractRequestBodyFields,
  extractUsage,
  isDeliveredImageOutput,
  parseExplicitImageSize,
  parseJsonObject,
  readImageDimensionsFromBase64,
  type ImageDimensions,
  type TokenUsage,
} from '@antseed/api-adapter';
import { readStreamEvents, streamUsage } from './response-usage.js';

/* Reading OpenAI Images API answers: the images they delivered, and whether those have the size the request asked for. */

/** The images and tokens of an OpenAI Images answer. */
export interface ImageAnswer {
  /** The items that carry an image. Absent when the answer has no list of images and streamed none. */
  images?: unknown[];
  tokenUsage: TokenUsage;
}

/** Images that came back in another size than the request's `WIDTHxHEIGHT`. */
export interface ImageSizeMismatch {
  requested: ImageDimensions;
  /** The size of each image that differs. */
  returned: ImageDimensions[];
  /** Every image differs, so the answer holds nothing the request asked for. */
  everyImage: boolean;
}

export const IMAGE_SIZE_MISMATCH_CODE = 'image_size_mismatch';

export function readImageAnswer(body: Uint8Array): ImageAnswer {
  const parsed = parseJsonObject(body);
  if (!parsed) return readStreamedImageAnswer(body);
  return {
    tokenUsage: extractUsage(parsed),
    ...(Array.isArray(parsed.data) ? { images: parsed.data.filter(isDeliveredImageOutput) } : {}),
  };
}

// The events of a streamed image answer that carry a final image; partial images are previews, not billed.
const COMPLETED_IMAGE_EVENTS = new Set(['image_generation.completed', 'image_edit.completed']);

/**
 * The images and tokens of an answer streamed as server-sent events, in OpenAI's image events:
 * each completed event's `data.type` (never the `event:` line alone) names one final image, which
 * counts only when it carries one. Tokens are read as for any streamed answer (`streamUsage`, the
 * largest report), so a stream of several final images may report fewer tokens than it used.
 */
function readStreamedImageAnswer(body: Uint8Array): ImageAnswer {
  const events = [...readStreamEvents(new TextDecoder().decode(body))];
  // An image counts only from an event a standard client reads: closed by a blank line, with all
  // its data lines joined into one JSON object. The reader's line-by-line fallback is for tokens.
  const images = events.flatMap((event) => {
    const value = event.closed ? parseJsonObject(event.data) : null;
    return value && isDeliveredImageOutput(value) && COMPLETED_IMAGE_EVENTS.has(value.type as string) ? [value] : [];
  });
  // No completed image reads as no image count at all, as a non-JSON answer always has.
  return { tokenUsage: streamUsage(events), ...(images.length > 0 ? { images } : {}) };
}

/**
 * The images whose size differs from the requested one. Only a `WIDTHxHEIGHT` size can be missed, and
 * only an inline PNG, JPEG, WebP or GIF shows its size: a linked image or another format counts as
 * delivered, since nothing here fetches it.
 */
export function imageSizeMismatch(size: string | undefined, images: readonly unknown[]): ImageSizeMismatch | null {
  const requested = parseExplicitImageSize(size);
  if (!requested) return null;
  const returned = images.flatMap((image) => {
    const inline = (image as { b64_json?: unknown }).b64_json;
    if (typeof inline !== 'string') return [];
    // Text that clients decode to images of different sizes is wrong for some of them, and this buyer's client may be one.
    const wrong = readImageDimensionsFromBase64(inline).find(({ width, height }) => width !== requested.width || height !== requested.height);
    return wrong ? [wrong] : [];
  });
  return returned.length > 0 ? { requested, returned, everyImage: returned.length === images.length } : null;
}

type ImageRequest = Pick<SerializedHttpRequest, 'method' | 'path' | 'headers' | 'body'>;

/** The `WIDTHxHEIGHT` size an OpenAI Images request asks for; undefined for any other request or size. */
export function requestedImageSize(request: ImageRequest): string | undefined {
  if (detectRequestServiceApiProtocol(request) !== 'openai-images') return undefined;
  const { size } = extractImageRequestFacts({
    path: request.path,
    method: request.method,
    body: extractRequestBodyFields(request.headers, request.body) ?? undefined,
  });
  return parseExplicitImageSize(size) ? size : undefined;
}

/** `imageSizeMismatch` of a successful answer to an OpenAI Images request; null for any other request or answer. */
export function answerImageSizeMismatch(
  request: ImageRequest,
  response: Pick<SerializedHttpResponse, 'statusCode' | 'body'>,
): ImageSizeMismatch | null {
  if (response.statusCode < 200 || response.statusCode >= 300) return null;
  const size = requestedImageSize(request);
  return size === undefined ? null : imageSizeMismatch(size, readImageAnswer(response.body).images ?? []);
}

export function describeImageSizeMismatch({ requested, returned }: ImageSizeMismatch): string {
  const text = ({ width, height }: ImageDimensions): string => `${width}x${height}`;
  const sizes = [...new Set(returned.map(text))].join(', ');
  return `Upstream returned image size ${sizes}, which does not match requested size ${text(requested)}.`;
}

/**
 * The OpenAI error that replaces an answer whose every image has the wrong size. A 502, not a 4xx:
 * the request is valid and another seller may serve the size, so the buyer moves on to the next one.
 */
export function imageSizeMismatchResponse(requestId: string, mismatch: ImageSizeMismatch): SerializedHttpResponse {
  return {
    requestId,
    statusCode: 502,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({
      error: { message: describeImageSizeMismatch(mismatch), type: 'upstream_error', code: IMAGE_SIZE_MISMATCH_CODE, param: 'size' },
    })),
  };
}
