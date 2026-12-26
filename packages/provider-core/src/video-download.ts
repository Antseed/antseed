import * as nodePkg from '@antseed/node';
import {
  ANTSEED_STREAMING_RESPONSE_HEADER,
  type ConfigField,
  VIDEO_DOWNLOAD_CHUNK_BYTES,
  VIDEO_DOWNLOAD_MAX_BYTES,
  VIDEO_DOWNLOAD_STREAM_HEADER,
  VIDEO_DOWNLOAD_STREAM_VERSION,
  type ProviderStreamCallbacks,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
} from '@antseed/node';
import { jsonObject, readBounded } from './bounded-read.js';
import { parsePositiveIntegerSetting } from './config-utils.js';

export function videoDownloadError(request: SerializedHttpRequest, statusCode: number, code: string, message: string, headers: Record<string, string> = {}): SerializedHttpResponse {
  return {
    requestId: request.requestId, statusCode, headers: { 'content-type': 'application/json', ...headers },
    body: Buffer.from(JSON.stringify({ error: { code, message } })),
  };
}

/** Abort a video download when no bytes move for this long (in ms). */
export const VIDEO_DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;
/** Wall-clock ceiling for a single video retrieve/download (in ms), preventing slow-loris slot squatting. */
export const VIDEO_DOWNLOAD_MAX_DURATION_MS = 30 * 60_000;

export interface VideoDownloadSignalOptions {
  /** Idle timeout in ms, reset on every `progress()` call. Defaults to {@link VIDEO_DOWNLOAD_IDLE_TIMEOUT_MS}. */
  idleTimeoutMs?: number;
  /** Maximum total wall-clock duration in ms. Defaults to {@link VIDEO_DOWNLOAD_MAX_DURATION_MS}. */
  maxDurationMs?: number;
}

/**
 * Aborts when the caller cancels, when no progress is reported for the idle
 * timeout (60 s by default), or when total wall-clock duration exceeds the
 * ceiling (30 min by default). Both timers and caller listeners are cleared on
 * `done()` and on abort.
 */
export function videoDownloadSignal(
  callerSignal: AbortSignal,
  options?: VideoDownloadSignalOptions,
): { signal: AbortSignal; progress: () => void; done: () => void } {
  if (callerSignal.aborted) {
    return {
      signal: callerSignal,
      progress: () => {},
      done: () => {},
    };
  }
  const idleTimeoutMs = options?.idleTimeoutMs ?? VIDEO_DOWNLOAD_IDLE_TIMEOUT_MS;
  const maxDurationMs = options?.maxDurationMs ?? VIDEO_DOWNLOAD_MAX_DURATION_MS;
  const controller = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;

  const clearTimers = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (maxTimer !== undefined) {
      clearTimeout(maxTimer);
      maxTimer = undefined;
    }
  };

  const cleanup = () => {
    finished = true;
    clearTimers();
    callerSignal.removeEventListener('abort', onCallerAbort);
  };

  const onCallerAbort = () => {
    cleanup();
    controller.abort(callerSignal.reason);
  };

  callerSignal.addEventListener('abort', onCallerAbort, { once: true });

  const armIdle = () => {
    if (finished || controller.signal.aborted) return;
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => {
        cleanup();
        controller.abort(new Error('Video download stalled'));
      }, idleTimeoutMs);
      idleTimer.unref?.();
    }
  };

  if (Number.isFinite(maxDurationMs) && maxDurationMs > 0) {
    maxTimer = setTimeout(() => {
      cleanup();
      controller.abort(new Error('Video download exceeded maximum duration'));
    }, maxDurationMs);
    maxTimer.unref?.();
  }
  armIdle();

  return {
    signal: controller.signal,
    progress: armIdle,
    done: cleanup,
  };
}

const MAX_VIDEO_JSON_BYTES = 1024 * 1024;

/** A JSON answer of a video provider, never cached. */
export function videoJsonResponse(request: SerializedHttpRequest, statusCode: number, body: Record<string, unknown>): SerializedHttpResponse {
  return {
    requestId: request.requestId,
    statusCode,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: Buffer.from(JSON.stringify(body)),
  };
}

/** As many redirects as fetch itself follows, which the providers that follow them relied on before. */
const MAX_VIDEO_REDIRECTS = 20;
/** The statuses fetch follows as redirects. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface VideoFileOptions {
  /** The provider's result links may redirect: up to 20 are followed, as fetch does, each only to an https URL without credentials. */
  followHttpsRedirects?: boolean;
  /**
   * The hosts the provider's results come from, checked before each connection (to the link and every redirect), so an
   * upstream's answer can't send the seller to another host, such as one inside its own network. Any host when left out.
   */
  allowedHost?: (hostname: string) => boolean;
}

/** Tracks responses returned by {@link fetchVideoFile} so the streamer can trust their `Content-Length` when present. */
const fetchedVideoResponses = new WeakSet<Response>();

/**
 * Fetches a finished video from the link an upstream returned: without the seller key, and unencoded so its bytes
 * can be checked. A redirect is refused unless the provider's result links may redirect (`followHttpsRedirects`), and a
 * host the provider's results don't come from (`allowedHost`) is never contacted.
 */
export async function fetchVideoFile(url: string, signal: AbortSignal, options: VideoFileOptions = {}): Promise<Response> {
  const follow = options.followHttpsRedirects === true;
  let target = url;
  for (let redirects = 0; ; redirects += 1) {
    const { hostname } = new URL(target);
    if (options.allowedHost && !options.allowedHost(hostname)) throw new Error(`Refused a video download from ${hostname}`);
    const response = await fetch(target, { headers: { 'accept-encoding': 'identity' }, redirect: follow ? 'manual' : 'error', signal });
    const location = response.headers.get('location');
    if (!follow || !REDIRECT_STATUSES.has(response.status) || !location) {
      fetchedVideoResponses.add(response);
      return response;
    }
    await response.body?.cancel();
    const next = new URL(location, target);
    if (redirects >= MAX_VIDEO_REDIRECTS || next.protocol !== 'https:' || next.username || next.password) {
      throw new Error(`Refused a video redirect to ${next.protocol}//${next.host}`);
    }
    target = next.href;
  }
}

/** A JSON answer too large to read in full: what it says is unknown, so it says nothing final about a job. */
export class VideoJsonTooLargeError extends Error {
  constructor() {
    super(`Upstream JSON answer is over ${MAX_VIDEO_JSON_BYTES} bytes`);
    this.name = 'VideoJsonTooLargeError';
  }
}

/**
 * An upstream's JSON object answer, or null when it is too large, not JSON, or not an object. The body is read in
 * chunks and the read cancelled once it passes the limit, whatever Content-Length says. A body that fails to arrive
 * throws, so the caller answers a retryable error rather than read it as a refusal.
 */
export async function readVideoJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    return await readCompleteVideoJson(response);
  } catch (err) {
    if (err instanceof VideoJsonTooLargeError) return null;
    throw err;
  }
}

/**
 * `readVideoJson` for a caller that must tell an unread body from one with nothing in it (such as a refusal without a
 * reason): a body too large to read throws `VideoJsonTooLargeError` instead of reading as null.
 */
export async function readCompleteVideoJson(response: Response): Promise<Record<string, unknown> | null> {
  const body = await readBounded(response, MAX_VIDEO_JSON_BYTES);
  if (!body) throw new VideoJsonTooLargeError();
  return jsonObject(body);
}

/** Time allowed to send a create and get its answer: 60 s plus 1 s per 256 KB of body, at most 10 min. */
export function videoSubmitTimeoutMs(bodyBytes: number): number {
  return Math.min(10 * 60_000, 60_000 + Math.ceil(bodyBytes / (256 * 1024)) * 1000);
}

/**
 * The code of the answer when every download slot is taken. The seller passes
 * it to the buyer unchanged instead of reporting an upstream rate limit; it
 * must match `VIDEO_DOWNLOAD_BUSY_CODE` in `@antseed/node`, which this package
 * does not import so that it still loads under an older node.
 */
export const VIDEO_DOWNLOAD_BUSY_CODE = 'video_download_busy';
/** Seconds a buyer waits before trying a busy download again. */
export const VIDEO_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS = 5;

/**
 * Error code when a finished video exceeds the seller's or buyer's download
 * size limit. Mirrors `VIDEO_TOO_LARGE_CODE` in `@antseed/node` so this
 * package still loads under an older node.
 */
export const VIDEO_TOO_LARGE_CODE = 'video_too_large';

/**
 * Request header carrying the buyer's max video download size in bytes.
 * Mirrors `VIDEO_DOWNLOAD_MAX_BYTES_HEADER` in `@antseed/node` so this
 * package still loads under an older node.
 */
export const VIDEO_DOWNLOAD_MAX_BYTES_HEADER = 'x-antseed-video-max-bytes';

/**
 * Assumed buyer cap when `x-antseed-video-max-bytes` is absent or malformed
 * (older buyers enforce 64 MiB). Mirrors `VIDEO_DOWNLOAD_LEGACY_MAX_BYTES` in
 * `@antseed/node`.
 */
export const VIDEO_DOWNLOAD_LEGACY_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Protocol uint32 ceiling for a single streamed video response hash. Mirrors
 * `VIDEO_DOWNLOAD_HARD_MAX_BYTES` in `@antseed/node`.
 */
export const VIDEO_DOWNLOAD_HARD_MAX_BYTES = 0xFFFF_FFFF;

/**
 * Default maximum video file size in bytes streamed by a seller unless
 * configured via `ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES`. Follows `@antseed/node`'s
 * `VIDEO_DOWNLOAD_MAX_BYTES` (512 MiB on current node, 64 MiB on older nodes).
 */
export const DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES = VIDEO_DOWNLOAD_MAX_BYTES;

/** Finished videos a provider streams to buyers at the same time unless the seller sets otherwise. */
export const DEFAULT_MAX_VIDEO_DOWNLOADS = 6;

/** Seller setting for {@link createVideoResponseStreamer}'s limit, shared by the video providers. */
export const MAX_VIDEO_DOWNLOADS_CONFIG_FIELD: ConfigField = {
  key: 'ANTSEED_MAX_VIDEO_DOWNLOADS',
  label: 'Concurrent Downloads',
  type: 'number',
  default: DEFAULT_MAX_VIDEO_DOWNLOADS,
  description: 'Finished videos streamed to buyers at the same time; more get HTTP 429 video_download_busy and retry shortly',
};

/** Reads and validates `ANTSEED_MAX_VIDEO_DOWNLOADS`. */
export function parseMaxVideoDownloads(config: Record<string, string | undefined>): number {
  return parsePositiveIntegerSetting(config, MAX_VIDEO_DOWNLOADS_CONFIG_FIELD.key, DEFAULT_MAX_VIDEO_DOWNLOADS);
}

/** Seller setting for {@link createVideoResponseStreamer}'s maximum file size in bytes, shared by the video providers. */
export const MAX_VIDEO_DOWNLOAD_BYTES_CONFIG_FIELD: ConfigField = {
  key: 'ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES',
  label: 'Max Video Download Bytes',
  type: 'number',
  default: DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES,
  description: 'Maximum finished video size in bytes streamed to a buyer (1 to 4294967295); larger files answer HTTP 413 video_too_large',
};

/** Reads and validates `ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES` (positive integer in `[1, 0xFFFF_FFFF]`, defaulting to {@link DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES}). */
export function parseMaxVideoDownloadBytes(config: Record<string, string | undefined>): number {
  const raw = config[MAX_VIDEO_DOWNLOAD_BYTES_CONFIG_FIELD.key];
  if (raw === undefined) return DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) {
    throw new Error(`${MAX_VIDEO_DOWNLOAD_BYTES_CONFIG_FIELD.key} must be an integer between 1 and ${VIDEO_DOWNLOAD_HARD_MAX_BYTES}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value > VIDEO_DOWNLOAD_HARD_MAX_BYTES) {
    throw new Error(`${MAX_VIDEO_DOWNLOAD_BYTES_CONFIG_FIELD.key} must be an integer between 1 and ${VIDEO_DOWNLOAD_HARD_MAX_BYTES}`);
  }
  return value;
}

type HeaderLookup = (headers: Record<string, string> | undefined, name: string) => string | undefined;

const fallbackHeaderValue: HeaderLookup = (headers, name) => {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  return Object.entries(headers).find(([key]) => key.toLowerCase() === lower)?.[1];
};

/**
 * Uses `@antseed/node`'s `headerValue` when present, falling back locally so
 * this package still loads under an older `@antseed/node` release.
 */
const lookupHeader: HeaderLookup =
  'headerValue' in nodePkg && typeof (nodePkg as { headerValue?: unknown }).headerValue === 'function'
    ? (nodePkg as { headerValue: HeaderLookup }).headerValue
    : fallbackHeaderValue;

/**
 * Resolves the buyer's video download byte cap from `x-antseed-video-max-bytes`.
 * Mirrors `resolveBuyerVideoDownloadMaxBytes` in `@antseed/protocol` without
 * importing it so this package still loads under an older `@antseed/node`.
 */
function resolveBuyerMaxBytes(headers: Record<string, string> | undefined): number {
  const raw = lookupHeader(headers, VIDEO_DOWNLOAD_MAX_BYTES_HEADER);
  if (typeof raw !== 'string') return VIDEO_DOWNLOAD_LEGACY_MAX_BYTES;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) return VIDEO_DOWNLOAD_LEGACY_MAX_BYTES;
  return Math.min(Number(trimmed), VIDEO_DOWNLOAD_HARD_MAX_BYTES);
}

function normalizeSellerMaxBytes(maxBytes: number | undefined): number {
  if (maxBytes === undefined) return DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error(`maxBytes must be an integer in [1, ${VIDEO_DOWNLOAD_HARD_MAX_BYTES}], got ${maxBytes}`);
  }
  return Math.min(maxBytes, VIDEO_DOWNLOAD_HARD_MAX_BYTES);
}

export interface VideoDownloadLimitOptions {
  /** Seller's maximum video size in bytes (clamped to `[1, 0xFFFF_FFFF]`, default {@link DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES}). */
  maxBytes?: number;
  /**
   * Stop reading once all declared `Content-Length` bytes are forwarded instead
   * of performing an extra EOF read. Automatically enabled for responses from
   * {@link fetchVideoFile}; custom `Response` bodies retain EOF validation unless opted in.
   */
  trustContentLength?: boolean;
}

/**
 * Validates an upstream MP4 response and streams it to the buyer in bounded
 * chunks. Returns an error response (nothing sent yet) when the upstream answer
 * is not a usable video (including HTTP 413 `video_too_large` when `Content-Length`
 * exceeds `min(sellerMaxBytes, buyerMaxBytes)`). Throws once bytes have started so
 * the buyer never sees a truncated file as complete.
 */
export async function streamVideoResponse(
  request: SerializedHttpRequest,
  upstream: Response,
  callbacks: ProviderStreamCallbacks,
  download: { signal: AbortSignal; progress: () => void },
  options?: VideoDownloadLimitOptions,
): Promise<SerializedHttpResponse> {
  let sellerMaxBytes: number;
  try {
    sellerMaxBytes = normalizeSellerMaxBytes(options?.maxBytes);
  } catch (err) {
    await upstream.body?.cancel();
    throw err;
  }
  if (upstream.status !== 200) {
    await upstream.body?.cancel();
    return videoDownloadError(
      request,
      [404, 410].includes(upstream.status) ? upstream.status : 502,
      'video_download_unavailable',
      'Video is unavailable or exceeds download limits',
    );
  }
  const contentType = upstream.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  const contentEncoding = upstream.headers.get('content-encoding')?.trim().toLowerCase() ?? null;
  const lengthHeader = upstream.headers.get('content-length');
  const length = lengthHeader === null ? null : Number(lengthHeader);
  const validLength = lengthHeader === null || (length !== null && /^[1-9][0-9]*$/.test(lengthHeader) && Number.isSafeInteger(length));
  if (!validLength || contentType !== 'video/mp4' || (contentEncoding !== null && contentEncoding !== 'identity')) {
    await upstream.body?.cancel();
    return videoDownloadError(request, 502, 'video_download_unavailable', 'Video is unavailable or exceeds download limits');
  }
  const buyerMaxBytes = resolveBuyerMaxBytes(request.headers);
  const effectiveMaxBytes = Math.min(sellerMaxBytes, buyerMaxBytes);
  if (length !== null && length > effectiveMaxBytes) {
    await upstream.body?.cancel();
    const exceededSeller = length > sellerMaxBytes;
    const limitLabel = exceededSeller ? 'seller' : 'buyer';
    const reportedLimit = exceededSeller ? sellerMaxBytes : effectiveMaxBytes;
    return {
      requestId: request.requestId,
      statusCode: 413,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({
        error: {
          code: VIDEO_TOO_LARGE_CODE,
          message: `Video file size (${length} bytes) exceeds ${limitLabel} download limit (${reportedLimit} bytes)`,
          bytes: length,
          max_bytes: effectiveMaxBytes,
          seller_max_bytes: sellerMaxBytes,
        },
        retryable: false,
      })),
    };
  }
  if (download.signal.aborted) {
    await upstream.body?.cancel();
    download.signal.throwIfAborted();
  }
  const reader = upstream.body?.getReader();
  if (!reader) return videoDownloadError(request, 502, 'video_download_unavailable', 'Empty video response');
  const response: SerializedHttpResponse = { requestId: request.requestId, statusCode: 200, headers: {
    'content-type': 'video/mp4', ...(length === null ? {} : { 'content-length': String(length) }), 'cache-control': 'no-store',
    [ANTSEED_STREAMING_RESPONSE_HEADER]: '1', [VIDEO_DOWNLOAD_STREAM_HEADER]: VIDEO_DOWNLOAD_STREAM_VERSION,
  }, body: new Uint8Array(0) };
  let received = 0;
  // A stalled read does not observe the signal, so cancel the reader directly.
  const cancel = () => { void reader.cancel().catch(() => {}); };
  download.signal.addEventListener('abort', cancel, { once: true });
  const trustContentLength = options?.trustContentLength === true || fetchedVideoResponses.has(upstream);
  try {
    callbacks.onResponseStart(response);
    download.progress();
    while (true) {
      download.signal.throwIfAborted();
      const { value, done } = await reader.read();
      // Cancelling the reader on abort can end a pending read as if the file were done: a cut-off video is never complete.
      download.signal.throwIfAborted();
      if (done) break;
      if (value.length === 0) continue;
      received += value.length;
      if (received > effectiveMaxBytes || (length !== null && received > length)) throw new Error('Video exceeds download limit');
      for (let offset = 0; offset < value.length; offset += VIDEO_DOWNLOAD_CHUNK_BYTES) {
        download.signal.throwIfAborted();
        await callbacks.onResponseChunk({ requestId: request.requestId, data: value.subarray(offset, offset + VIDEO_DOWNLOAD_CHUNK_BYTES), done: false });
        download.progress();
      }
      // For HTTP-framed responses, avoid an extra EOF read() that can throw undici TypeError: terminated after all Content-Length bytes were forwarded.
      if (trustContentLength && length !== null && received === length) break;
    }
    if (length !== null && received !== length) throw new Error('Incomplete video');
    // Re-check cancellation in case the deadline expired while waiting for the final chunk's acknowledgement.
    download.signal.throwIfAborted();
    await callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
    return response;
  } catch {
    throw new Error('Video download interrupted');
  } finally {
    download.signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** What fetching a finished video gave: the file's upstream response, or an answer to send instead (a stale link, say). */
export type VideoFetch = { file: Response } | { answer: SerializedHttpResponse };

/** A finished video: the result file's upstream response, or how to fetch it once a download slot is free. */
export type VideoSource = Response | (() => Promise<VideoFetch>);

export interface VideoStreamerOptions {
  /** Seller's maximum video size in bytes (default {@link DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES}). */
  maxBytes?: number;
}

/** Streams a {@link VideoSource} to the buyer, as {@link createVideoResponseStreamer} makes one. */
export type VideoStreamer = (
  request: SerializedHttpRequest,
  source: VideoSource,
  callbacks: ProviderStreamCallbacks,
  download: { signal: AbortSignal; progress: () => void },
  options?: VideoDownloadLimitOptions,
) => Promise<SerializedHttpResponse>;

/**
 * {@link streamVideoResponse} limited to `maxDownloads` at a time; call once per provider instance. A file still to be
 * fetched is fetched only once it has a slot, so a busy seller never opens it.
 */
export function createVideoResponseStreamer(maxDownloads: number, streamerOptions?: VideoStreamerOptions): VideoStreamer {
  const defaultMaxBytes = normalizeSellerMaxBytes(streamerOptions?.maxBytes);
  let activeDownloads = 0;
  return async (request, source, callbacks, download, callOptions) => {
    let maxBytes: number;
    try {
      maxBytes = callOptions?.maxBytes !== undefined
        ? normalizeSellerMaxBytes(callOptions.maxBytes)
        : defaultMaxBytes;
    } catch (err) {
      if (typeof source !== 'function') await source.body?.cancel();
      throw err;
    }
    if (activeDownloads >= maxDownloads) {
      if (typeof source !== 'function') await source.body?.cancel();
      return videoDownloadError(request, 429, VIDEO_DOWNLOAD_BUSY_CODE, 'Too many concurrent video downloads; retry shortly',
        { 'retry-after': String(VIDEO_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS) });
    }
    const streamOptions: VideoDownloadLimitOptions = {
      maxBytes,
      ...(callOptions?.trustContentLength !== undefined ? { trustContentLength: callOptions.trustContentLength } : {}),
    };
    activeDownloads += 1;
    try {
      if (typeof source !== 'function') return await streamVideoResponse(request, source, callbacks, download, streamOptions);
      const fetched = await source();
      return 'answer' in fetched ? fetched.answer : await streamVideoResponse(request, fetched.file, callbacks, download, streamOptions);
    } finally {
      activeDownloads -= 1;
    }
  };
}

/**
 * A finished video to stream to the buyer (see {@link VideoSource}). Return it from a {@link retrieveVideo} poll; any
 * other answer (a status, an error) is sent as is.
 */
export class VideoFile {
  constructor(readonly source: VideoSource) {}

  /** The finished video at `url`, fetched as `fetchVideoFile` does only once a download slot is free. */
  static at(url: string, signal: AbortSignal, options?: VideoFileOptions): VideoFile {
    return new VideoFile(async () => ({ file: await fetchVideoFile(url, signal, options) }));
  }
}

export interface RetrieveVideoOptions extends VideoDownloadLimitOptions, VideoDownloadSignalOptions {}

/**
 * A plugin's streaming retrieve: refuses a non-streaming download, runs `poll` under the download's
 * signal, and streams a returned {@link VideoFile} with `stream`. A failure before the response starts
 * becomes a 502 (504 when the download timed out); once it has started it is rethrown, so the buyer
 * never takes a cut-off file for a whole one.
 */
export async function retrieveVideo(
  request: SerializedHttpRequest,
  callbacks: ProviderStreamCallbacks,
  stream: VideoStreamer,
  upstreamName: string,
  poll: (signal: AbortSignal) => Promise<SerializedHttpResponse | VideoFile>,
  options?: RetrieveVideoOptions,
): Promise<SerializedHttpResponse> {
  const limitOptions: VideoDownloadLimitOptions | undefined =
    options?.maxBytes !== undefined || options?.trustContentLength !== undefined
      ? {
          ...(options.maxBytes !== undefined ? { maxBytes: normalizeSellerMaxBytes(options.maxBytes) } : {}),
          ...(options.trustContentLength !== undefined ? { trustContentLength: options.trustContentLength } : {}),
        }
      : undefined;
  if (lookupHeader(request.headers, VIDEO_DOWNLOAD_STREAM_HEADER) !== VIDEO_DOWNLOAD_STREAM_VERSION || !callbacks.signal) {
    return videoDownloadError(request, 400, 'unsupported_video_download', 'A streaming video download is required');
  }
  const download = videoDownloadSignal(callbacks.signal, options);
  // A file can still fail before the response starts (a refused or broken upstream body), and that is still a clean error.
  let started = false;
  const tracked: ProviderStreamCallbacks = {
    signal: callbacks.signal,
    onResponseStart: (response) => {
      started = true;
      callbacks.onResponseStart(response);
    },
    onResponseChunk: (chunk) => callbacks.onResponseChunk(chunk),
  };
  try {
    const answer = await poll(download.signal);
    if (!(answer instanceof VideoFile)) return answer;
    return await stream(request, answer.source, tracked, download, limitOptions);
  } catch (cause) {
    if (started) throw cause;
    return videoDownloadError(request, download.signal.aborted ? 504 : 502, 'video_download_failed', `Could not retrieve video from ${upstreamName}`);
  } finally {
    download.done();
  }
}
