import { tryParseJsonObject } from './json-codec.js';
import { CHANNEL_RESERVE_IN_FLIGHT_CODE } from './messages.js';
export const ANTSEED_STREAMING_RESPONSE_HEADER = 'x-antseed-streaming';
/**
 * After trimming and case-folding, an empty value, `0`, or `false` adds no
 * requirement; any other value requires TEE sellers: a gateway sends this
 * request only to them, on top of the key's policy. It can only narrow the policy, so any
 * key holder may send it. A client that must not lose TEE routing to a policy
 * change mid-run (the desktop's Private chat) sends it on every request.
 */
export const ANTSEED_REQUIRE_TEE_HEADER = 'x-antseed-require-tee';
/**
 * Request header of a buyer that acts on an ordinary 429 itself, by asking
 * another healthy seller at once. With the value `buyer`, the seller does not
 * retry an upstream that answers 429; it still tries its backup upstreams, if it
 * has any, and returns the 429 when none of them serves. Without it (a pinned
 * request, the last seller, the seller that holds the conversation, an older
 * buyer), the seller may retry the same upstream first. Only the buyer sets it,
 * never its client.
 */
export const RATE_LIMIT_HANDLED_BY_HEADER = 'x-antseed-rate-limit-handled-by';
export const RATE_LIMIT_HANDLED_BY_BUYER = 'buyer';
/**
 * What the seller's node makes of that value for its provider: the word that it
 * passes `RATE_LIMIT_RETRIES_SKIPPED_HEADER` on to the buyer. A provider leaves
 * its retries out only for this value, so under an older node it makes them.
 */
export const RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST = 'buyer+host';
/**
 * Response header, `1`, of a seller that got `RATE_LIMIT_HANDLED_BY_HEADER` and
 * left out retries of an upstream 429 it would have made without it. It is also
 * on a 503 that stands for such a 429 (a service the seller's own health check
 * marks failing). Without it, as from an older seller, the buyer takes the
 * seller's retries as used up. The buyer keeps it from its client.
 */
export const RATE_LIMIT_RETRIES_SKIPPED_HEADER = 'x-antseed-rate-limit-retries-skipped';
export const VIDEO_DOWNLOAD_STREAM_HEADER = 'x-antseed-video-download';
export const VIDEO_DOWNLOAD_STREAM_VERSION = 'video-stream-v1';
/** Default maximum size (bytes) for a streamed native-video download (512 MiB). */
export const VIDEO_DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024;
/** Fallback maximum size (bytes) assumed for legacy buyers that omit `x-antseed-video-max-bytes` (64 MiB). */
export const VIDEO_DOWNLOAD_LEGACY_MAX_BYTES = 64 * 1024 * 1024;
/** Hard wire ceiling (bytes) imposed by the uint32 bodyLength field in `encodeHttpResponsePrefix`. */
export const VIDEO_DOWNLOAD_HARD_MAX_BYTES = 0xFFFF_FFFF;
/** Request header advertising the buyer's maximum accepted video download size in bytes. */
export const VIDEO_DOWNLOAD_MAX_BYTES_HEADER = 'x-antseed-video-max-bytes';
/** Seller 413 error code when a finished video exceeds the seller's or buyer's download byte limit. */
export const VIDEO_TOO_LARGE_CODE = 'video_too_large';
export const VIDEO_DOWNLOAD_CHUNK_BYTES = 64 * 1024;

/** Case-insensitive lookup in a header map; `undefined` when absent. */
export function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  return Object.entries(headers).find(([key]) => key.toLowerCase() === lower)?.[1];
}

/**
 * Clamps a configured video download byte limit to `[1, VIDEO_DOWNLOAD_HARD_MAX_BYTES]`;
 * `undefined`, non-finite numbers, and values `< 1` fall back to `fallback`.
 */
export function clampVideoDownloadMaxBytes(
  value: number | undefined,
  fallback: number = VIDEO_DOWNLOAD_MAX_BYTES,
): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.min(Math.floor(value), VIDEO_DOWNLOAD_HARD_MAX_BYTES);
}

/**
 * Parses a positive decimal byte limit, clamped to {@link VIDEO_DOWNLOAD_HARD_MAX_BYTES}.
 * Returns `undefined` for absent, empty, zero, negative, or malformed values.
 */
export function parseVideoDownloadMaxBytes(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) return undefined;
  return Math.min(Number(trimmed), VIDEO_DOWNLOAD_HARD_MAX_BYTES);
}

/**
 * Resolves the buyer's accepted video download byte limit from request headers
 * (case-insensitive lookup of {@link VIDEO_DOWNLOAD_MAX_BYTES_HEADER}), falling
 * back to {@link VIDEO_DOWNLOAD_LEGACY_MAX_BYTES} when absent or malformed.
 */
export function resolveBuyerVideoDownloadMaxBytes(headers: Record<string, string> | undefined): number {
  return parseVideoDownloadMaxBytes(headerValue(headers, VIDEO_DOWNLOAD_MAX_BYTES_HEADER)) ?? VIDEO_DOWNLOAD_LEGACY_MAX_BYTES;
}

const httpTextDecoder = new TextDecoder();
const MAX_VIDEO_TOO_LARGE_ERROR_BODY_BYTES = 64 * 1024;

/**
 * True when a retrieve response is a permanent seller-side HTTP 413
 * `video_too_large` error (the video exceeds the seller's own download limit,
 * so retrying with a higher buyer limit cannot deliver it and both sides can
 * retire the job). Returns `false` when only the buyer's limit was lower
 * (`bytes <= seller_max_bytes`).
 */
export function isPermanentVideoTooLargeResponse(
  response: Pick<SerializedHttpResponse, 'statusCode' | 'headers' | 'body' | 'streamedBody'>,
): boolean {
  if (response.statusCode !== 413 || response.streamedBody) return false;
  if (response.body.length === 0 || response.body.length > MAX_VIDEO_TOO_LARGE_ERROR_BODY_BYTES) return false;
  const contentType = headerValue(response.headers, 'content-type');
  if (!contentType?.trim().toLowerCase().startsWith('application/json')) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(httpTextDecoder.decode(response.body));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const err = (parsed as { error?: unknown }).error;
  if (!err || typeof err !== 'object' || Array.isArray(err)) return false;
  const { code, bytes, seller_max_bytes: sellerMaxBytes } = err as {
    code?: unknown;
    bytes?: unknown;
    seller_max_bytes?: unknown;
  };
  return code === VIDEO_TOO_LARGE_CODE
    && typeof bytes === 'number'
    && typeof sellerMaxBytes === 'number'
    && Number.isFinite(bytes)
    && Number.isFinite(sellerMaxBytes)
    && sellerMaxBytes > 0
    && bytes > sellerMaxBytes;
}
/**
 * True for a seller's retryable 429 whose `{ error: { code } }` is CHANNEL_RESERVE_IN_FLIGHT_CODE:
 * before the buyer's first payment on a session channel, the paid requests still running on it
 * already use its reserve. Read it on the seller's own reply: a translation into another API
 * format can drop the code. The buyer retries it on that seller (`sendRequest`) and returns it only
 * once it stopped, so a caller does not retry it there again.
 */
export function isChannelReserveInFlight(response: Pick<SerializedHttpResponse, 'statusCode' | 'body'>): boolean {
  if (response.statusCode !== 429) return false;
  const error = tryParseJsonObject(response.body)?.error;
  return typeof error === 'object' && error !== null && !Array.isArray(error)
    && (error as Record<string, unknown>).code === CHANNEL_RESERVE_IN_FLIGHT_CODE;
}
/**
 * Request header of a `video-stream-v1` download: how many chunks the buyer
 * takes before acknowledging the oldest one. A seller that ignores it, or a
 * request without it, sends one chunk at a time, so peers on the previous
 * release keep the stop-and-wait flow they speak. Each side reads the value
 * with {@link parseVideoDownloadWindow}, so both hold the same bound.
 */
export const VIDEO_DOWNLOAD_WINDOW_HEADER = 'x-antseed-download-window';
/** The window a buyer asks for: 16 chunks of 64 KiB, so at most 1 MiB is in flight per download. */
export const VIDEO_DOWNLOAD_DEFAULT_WINDOW = 16;
/** The largest window either side accepts: 32 chunks, 2 MiB in flight. A larger value is read as this. */
export const MAX_VIDEO_DOWNLOAD_WINDOW = 32;

/**
 * The window a `x-antseed-download-window` value grants: a positive decimal
 * integer clamped to {@link MAX_VIDEO_DOWNLOAD_WINDOW}, and 1 (stop-and-wait)
 * for anything else, an absent header included.
 */
export function parseVideoDownloadWindow(value: string | undefined): number {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value.trim())) return 1;
  return Math.min(Number(value.trim()), MAX_VIDEO_DOWNLOAD_WINDOW);
}
export const ANTSEED_FAULT_ATTRIBUTION_HEADER = 'x-antseed-fault-attribution';
export const ANTSEED_BUYER_FAULT_ERROR_CODE = 'antseed_buyer_fault';
/** Header carrying a pre-signed SpendingAuth for manual payment approval. Base64-encoded JSON. */
export const ANTSEED_SPENDING_AUTH_HEADER = 'x-antseed-spending-auth';
/** Marker header set on HttpRequest frames whose body is sent via HttpRequestChunk/End frames. */
export const ANTSEED_UPLOAD_CHUNK_HEADER = 'x-antseed-upload';
/**
 * Maximum size of a request body that can be sent as a single request frame.
 * Larger bodies are sent as chunked upload frames. WebRTC data channels cap
 * messages at 256 KiB, so this stays below that with headroom for the frame's
 * requestId/method/path/headers.
 */
export const ANTSEED_UPLOAD_THRESHOLD_BYTES = 240 * 1024;
/**
 * Maximum size of each chunk when sending chunked request uploads.
 * Kept small for cross-peer RTC compatibility where max message size can vary
 * across environments.
 */
export const ANTSEED_UPLOAD_CHUNK_SIZE = 8 * 1024;

export interface SerializedHttpRequest {
  requestId: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface SerializedHttpResponse {
  requestId: string;
  statusCode: number;
  headers: Record<string, string>;
  body: Uint8Array;
  streamedBody?: { byteLength: number; responseHash: string; videoDurationMs?: number };
}

export interface SerializedHttpResponseChunk {
  requestId: string;
  data: Uint8Array;
  done: boolean;
}

export interface SerializedHttpRequestChunk {
  requestId: string;
  data: Uint8Array;
  done: boolean;
}
