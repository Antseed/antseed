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
import { readBounded } from './bounded-read.js';
import { parsePositiveIntegerSetting } from './config-utils.js';

export function videoDownloadError(request: SerializedHttpRequest, statusCode: number, code: string, message: string, headers: Record<string, string> = {}): SerializedHttpResponse {
  return {
    requestId: request.requestId, statusCode, headers: { 'content-type': 'application/json', ...headers },
    body: Buffer.from(JSON.stringify({ error: { code, message } })),
  };
}

const VIDEO_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** Keep downloads bounded by the ordinary request timeout. */
export function videoDownloadSignal(callerSignal: AbortSignal): { signal: AbortSignal; progress: () => void; done: () => void } {
  return {
    signal: AbortSignal.any([callerSignal, AbortSignal.timeout(VIDEO_DOWNLOAD_TIMEOUT_MS)]),
    progress: () => {},
    done: () => {},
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
    if (!follow || !REDIRECT_STATUSES.has(response.status) || !location) return response;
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
  try {
    const parsed = JSON.parse(body.toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Time allowed to send a create and get its answer: 60 s plus 1 s per 256 KB of body, at most 10 min. */
export function videoSubmitTimeoutMs(bodyBytes: number): number {
  return Math.min(10 * 60_000, 60_000 + Math.ceil(bodyBytes / (256 * 1024)) * 1000);
}

/**
 * Validates an upstream MP4 response and streams it to the buyer in bounded
 * chunks. Returns an error response (nothing sent yet) when the upstream answer
 * is not a usable video. Throws once bytes have started so the buyer never sees
 * a truncated file as complete.
 */
export async function streamVideoResponse(
  request: SerializedHttpRequest,
  upstream: Response,
  callbacks: ProviderStreamCallbacks,
  download: { signal: AbortSignal; progress: () => void },
): Promise<SerializedHttpResponse> {
  const lengthHeader = upstream.headers.get('content-length');
  const length = lengthHeader === null ? null : Number(lengthHeader);
  const validLength = lengthHeader === null || (length !== null && /^[1-9][0-9]*$/.test(lengthHeader) && Number.isSafeInteger(length) && length <= VIDEO_DOWNLOAD_MAX_BYTES);
  if (upstream.status !== 200 || !validLength
    || upstream.headers.get('content-type')?.split(';')[0]?.trim() !== 'video/mp4'
    || ![null, 'identity'].includes(upstream.headers.get('content-encoding'))) {
    await upstream.body?.cancel();
    return videoDownloadError(request, length !== null && length > VIDEO_DOWNLOAD_MAX_BYTES ? 413 : [404, 410].includes(upstream.status) ? upstream.status : 502, 'video_download_unavailable', 'Video is unavailable or exceeds download limits');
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
  try {
    callbacks.onResponseStart(response);
    while (true) {
      download.signal.throwIfAborted();
      const { value, done } = await reader.read();
      // Cancelling the reader on abort can end a pending read as if the file were done: a cut-off video is never complete.
      download.signal.throwIfAborted();
      if (done) break;
      received += value.length;
      if (received > VIDEO_DOWNLOAD_MAX_BYTES || (length !== null && received > length)) throw new Error('Video exceeds download limit');
      for (let offset = 0; offset < value.length; offset += VIDEO_DOWNLOAD_CHUNK_BYTES) {
        download.signal.throwIfAborted();
        await callbacks.onResponseChunk({ requestId: request.requestId, data: value.subarray(offset, offset + VIDEO_DOWNLOAD_CHUNK_BYTES), done: false });
        download.progress();
      }
    }
    if (length !== null && received !== length) throw new Error('Incomplete video');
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

/**
 * The code of the answer when every download slot is taken. The seller passes
 * it to the buyer unchanged instead of reporting an upstream rate limit; it
 * must match `VIDEO_DOWNLOAD_BUSY_CODE` in `@antseed/node`, which this package
 * does not import so that it still loads under an older node.
 */
export const VIDEO_DOWNLOAD_BUSY_CODE = 'video_download_busy';
/** Seconds a buyer waits before trying a busy download again. */
export const VIDEO_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS = 5;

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

/** What fetching a finished video gave: the file's upstream response, or an answer to send instead (a stale link, say). */
export type VideoFetch = { file: Response } | { answer: SerializedHttpResponse };

/** A finished video: the result file's upstream response, or how to fetch it once a download slot is free. */
export type VideoSource = Response | (() => Promise<VideoFetch>);

/** Streams a {@link VideoSource} to the buyer, as {@link createVideoResponseStreamer} makes one. */
export type VideoStreamer = (
  request: SerializedHttpRequest,
  source: VideoSource,
  callbacks: ProviderStreamCallbacks,
  download: { signal: AbortSignal; progress: () => void },
) => Promise<SerializedHttpResponse>;

/**
 * {@link streamVideoResponse} limited to `maxDownloads` at a time; call once per provider instance. A file still to be
 * fetched is fetched only once it has a slot, so a busy seller never opens it.
 */
export function createVideoResponseStreamer(maxDownloads: number): VideoStreamer {
  let activeDownloads = 0;
  return async (request, source, callbacks, download) => {
    if (activeDownloads >= maxDownloads) {
      if (typeof source !== 'function') await source.body?.cancel();
      return videoDownloadError(request, 429, VIDEO_DOWNLOAD_BUSY_CODE, 'Too many concurrent video downloads; retry shortly',
        { 'retry-after': String(VIDEO_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS) });
    }
    activeDownloads += 1;
    try {
      if (typeof source !== 'function') return await streamVideoResponse(request, source, callbacks, download);
      const fetched = await source();
      return 'answer' in fetched ? fetched.answer : await streamVideoResponse(request, fetched.file, callbacks, download);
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
): Promise<SerializedHttpResponse> {
  if (request.headers[VIDEO_DOWNLOAD_STREAM_HEADER] !== VIDEO_DOWNLOAD_STREAM_VERSION || !callbacks.signal) {
    return videoDownloadError(request, 400, 'unsupported_video_download', 'A streaming video download is required');
  }
  const download = videoDownloadSignal(callbacks.signal);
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
    return await stream(request, answer.source, tracked, download);
  } catch (cause) {
    if (started) throw cause;
    return videoDownloadError(request, download.signal.aborted ? 504 : 502, 'video_download_failed', `Could not retrieve video from ${upstreamName}`);
  } finally {
    download.done();
  }
}
