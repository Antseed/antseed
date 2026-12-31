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
  type DeliveredImageOutput,
  type ImageDimensions,
  type TokenUsage,
} from '@antseed/api-adapter';
import { readStreamEvents, streamUsage } from './response-usage.js';

/* Reading OpenAI Images API answers: the images they delivered, and whether those have the size the request asked for. */

interface ImageAnswer {
  /** The items that carry an image. Absent when the answer has no list of images and streamed none. */
  images?: DeliveredImageOutput[];
  tokenUsage: TokenUsage;
  /** Set when a stream ended inside an event: what that one held was not read. */
  endsInEvent?: true;
}

/** What an OpenAI Images answer holds, for the size its request asked for. Reading one can take a while: pass it on. */
export interface CheckedImageAnswer {
  /** How many images it holds, those of the wrong size included. Absent when it has no list of images and streamed none. */
  imageCount?: number;
  tokenUsage: TokenUsage;
  /** Set when a stream ended inside an event, which may have held an image. */
  endsInEvent?: true;
  sizeMismatch: ImageSizeMismatch | null;
}

/** Images that did not come back in the request's `WIDTHxHEIGHT`. */
export interface ImageSizeMismatch {
  requested: ImageDimensions;
  /** The size of each such image; null for one that is not standard base64, which clients can decode to different images. */
  returned: Array<ImageDimensions | null>;
  /** Every image differs, so the answer holds nothing the request asked for. */
  everyImage: boolean;
}

export const IMAGE_SIZE_MISMATCH_CODE = 'image_size_mismatch';

function readImageAnswer(body: Uint8Array): ImageAnswer {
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
 * largest report), so a stream of several final images may report fewer tokens than it used. Those of an
 * event the stream ended inside did not arrive, nor, before any final image, did what the others were for.
 */
function readStreamedImageAnswer(body: Uint8Array): ImageAnswer {
  const events = [...readStreamEvents(new TextDecoder().decode(body))];
  // An image counts only from an event a standard client reads: closed by a blank line, with all
  // its data lines joined into one JSON object. The reader's line-by-line fallback is for tokens.
  const images = events.flatMap((event) => {
    const value = event.closed ? parseJsonObject(event.data) : null;
    return value && isDeliveredImageOutput(value) && typeof value.type === 'string' && COMPLETED_IMAGE_EVENTS.has(value.type) ? [value] : [];
  });
  // No completed image reads as no image count at all, as a non-JSON answer always has.
  // `[DONE]` is the stream's own end marker, with or without a blank line behind it.
  const endsInEvent = events.some(({ closed, data }) => !closed && data !== '[DONE]');
  const delivered = endsInEvent && images.length === 0 ? [] : events.filter(({ closed }) => closed);
  return { tokenUsage: streamUsage(delivered), ...(images.length > 0 ? { images } : {}), ...(endsInEvent ? { endsInEvent } : {}) };
}

/** Reads an answer to an OpenAI Images request that asked for `size`. */
export function checkImageAnswer(body: Uint8Array, size: string | undefined): CheckedImageAnswer {
  const { images, ...answer } = readImageAnswer(body);
  return { ...answer, ...(images ? { imageCount: images.length } : {}), sizeMismatch: imageSizeMismatch(size, images ?? []) };
}

/**
 * The images whose size differs from the requested one. Only a `WIDTHxHEIGHT` size can be missed, and
 * only an inline PNG, JPEG, WebP or GIF shows its size: a linked image or another format counts as
 * delivered, since nothing here fetches it. An inline image must be standard base64 for that.
 */
function imageSizeMismatch(size: string | undefined, images: readonly DeliveredImageOutput[]): ImageSizeMismatch | null {
  const requested = parseExplicitImageSize(size);
  if (!requested) return null;
  const returned = images.flatMap(({ b64_json: inline }) => {
    if (typeof inline !== 'string') return [];
    const size = readImageDimensionsFromBase64(inline);
    if (size === 'not-base64') return [null];
    return size && (size.width !== requested.width || size.height !== requested.height) ? [size] : [];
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

/** `checkImageAnswer` of a successful answer to a request for `size` (see `requestedImageSize`); null for any other request or answer. */
export function checkSizedImageAnswer(
  size: string | undefined,
  response: Pick<SerializedHttpResponse, 'statusCode' | 'body'>,
): CheckedImageAnswer | null {
  if (size === undefined || response.statusCode < 200 || response.statusCode >= 300) return null;
  return checkImageAnswer(response.body, size);
}

/** The images of a successful answer that do not have the size the request asked for; null when there are none. */
export function answerImageSizeMismatch(
  request: ImageRequest,
  response: Pick<SerializedHttpResponse, 'statusCode' | 'body'>,
): ImageSizeMismatch | null {
  return checkSizedImageAnswer(requestedImageSize(request), response)?.sizeMismatch ?? null;
}

export function describeImageSizeMismatch({ requested, returned }: ImageSizeMismatch): string {
  const text = ({ width, height }: ImageDimensions): string => `${width}x${height}`;
  const sizes = [...new Set(returned.flatMap((size) => (size ? [text(size)] : [])))].join(', ');
  return [
    ...(sizes ? [`Upstream returned image size ${sizes}, which does not match requested size ${text(requested)}.`] : []),
    ...(returned.includes(null) ? [`Upstream returned an image that is not standard base64, so its size can't be checked against requested size ${text(requested)}.`] : []),
  ].join(' ');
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
