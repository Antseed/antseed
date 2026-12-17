import { once } from 'node:events'
import type { ServerResponse } from 'node:http'
import {
  VIDEO_DELIVERED_HEADER,
  VIDEO_DELIVERY_UNRECORDED,
  VIDEO_DOWNLOAD_DEFAULT_WINDOW,
  VIDEO_DOWNLOAD_HARD_MAX_BYTES,
  VIDEO_DOWNLOAD_MAX_BYTES,
  VIDEO_DOWNLOAD_MAX_BYTES_HEADER,
  VIDEO_DOWNLOAD_STREAM_HEADER,
  VIDEO_DOWNLOAD_STREAM_VERSION,
  VIDEO_DOWNLOAD_WINDOW_HEADER,
  VIDEO_JOB_RETIRED_HEADER,
  VIDEO_TOO_LARGE_CODE,
  isPermanentVideoTooLargeResponse,
  type RequestStreamCallbacks,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
} from '@antseed/node'

type SendDownload = (request: SerializedHttpRequest, callbacks: RequestStreamCallbacks, signal: AbortSignal) => Promise<SerializedHttpResponse>

/** Seconds a client is told to wait when every download slot is taken; a slot frees when a transfer ends. */
export const VIDEO_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS = 5
/** Idle timeout (ms) before a stalled download is aborted; reset on response start and each chunk. */
export const VIDEO_DOWNLOAD_IDLE_TIMEOUT_MS = 60_000
/** Maximum total wall-clock duration (ms) for one video download, bounding slow-loris stalls. */
export const VIDEO_DOWNLOAD_MAX_DURATION_MS = 30 * 60_000

export interface DownloadVideoOptions {
  /** Largest finished video this buyer accepts in bytes. Default: VIDEO_DOWNLOAD_MAX_BYTES (512 MiB). */
  maxBytes?: number
  /** Idle timeout in ms, reset on response start and each non-empty chunk. Default: 60_000. */
  idleTimeoutMs?: number
  /** Maximum total wall-clock duration in ms. Default: 30 * 60_000. */
  maxDurationMs?: number
}

/** Request headers the buyer proxy controls itself on video retrieves, never accepted from local clients. */
const STRIPPED_REQUEST_HEADERS = new Set([
  'range',
  'if-range',
  'content-length',
  'accept-encoding',
  VIDEO_DOWNLOAD_STREAM_HEADER,
  VIDEO_DOWNLOAD_WINDOW_HEADER,
  VIDEO_DOWNLOAD_MAX_BYTES_HEADER,
])

/** The finished videos one buyer streams at once (`buyer.maxVideoDownloads`), shared by every client of the buyer. */
export class VideoDownloadSlots {
  private active = 0
  constructor(readonly max: number) {}
  take(): boolean {
    if (this.active >= this.max) return false
    this.active += 1
    return true
  }
  release(): void {
    this.active -= 1
  }
}

/** Seller error codes safe to pass to clients, so they can tell a temporary failure from a lasting one. */
const SELLER_ERROR_CODES = new Set([
  'video_download_failed', 'video_download_unavailable', 'video_download_busy', 'video_status_unavailable',
  VIDEO_TOO_LARGE_CODE, 'unsupported_video_download', 'unsupported_video_request', 'resource_ownership_unavailable',
])
const RETURNED_STATUSES = new Set([400, 404, 409, 410, 413, 429])
/** The seller no longer has the job: it can never be delivered. */
const JOB_GONE_STATUSES = new Set([404, 410])
const RETIRED = { [VIDEO_JOB_RETIRED_HEADER]: '1' }
const PROCESSING_STATUSES = new Set(['PROCESSING', 'QUEUED', 'PENDING', 'IN_QUEUE', 'IN_PROGRESS', 'RUNNING'])
const FAILED_STATUSES = new Set(['FAILED', 'ERROR', 'CANCELLED', 'CANCELED'])

/**
 * One status vocabulary for every video seller and plugin version:
 * - `processing` / `failed`: what the seller reported (`upstream_status` keeps its word). A JSON `completed`
 *   becomes `failed` (`video_not_delivered`): a finished video arrives as the MP4 stream itself.
 * - `unknown` (200): the seller answered but could not read the job's state right now; poll again.
 * - `seller_unreachable` (502/504): the seller could not be reached; the job is kept, poll again later.
 */
export type VideoJobStatus = 'processing' | 'failed' | 'completed' | 'unknown' | 'seller_unreachable'

export function normalizeVideoStatus(status: unknown): VideoJobStatus | null {
  if (typeof status !== 'string') return null
  const upper = status.toUpperCase()
  if (PROCESSING_STATUSES.has(upper)) return 'processing'
  if (FAILED_STATUSES.has(upper)) return 'failed'
  if (upper === 'COMPLETED') return 'completed'
  return null
}

function parseObject(body: Uint8Array): Record<string, unknown> | null {
  if (body.length > 1024 * 1024) return null
  try {
    const parsed = JSON.parse(Buffer.from(body).toString('utf8')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

/** A seller's JSON status answer with `status` mapped to the shared vocabulary; unchanged when it has no known status. */
function withNormalizedStatus(body: Uint8Array): Uint8Array {
  const parsed = parseObject(body)
  const status = normalizeVideoStatus(parsed?.status)
  if (!parsed || !status) return body
  // Finished videos arrive as an MP4 stream, so a JSON "completed" means the seller will not deliver one.
  if (status === 'completed') {
    return Buffer.from(JSON.stringify({
      status: 'failed',
      upstream_status: parsed.status,
      error: { code: 'video_not_delivered', message: 'The seller reported the job as completed but did not send the video' },
    }))
  }
  return Buffer.from(JSON.stringify({ ...parsed, status, upstream_status: parsed.status }))
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  if (headers[name] !== undefined) return headers[name]
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}

function sellerErrorCode(body: Uint8Array): string | null {
  if (body.length > 4096) return null
  try {
    const code = (JSON.parse(Buffer.from(body).toString('utf8')) as { error?: { code?: unknown } })?.error?.code
    return typeof code === 'string' && SELLER_ERROR_CODES.has(code) ? code : null
  } catch {
    return null
  }
}

/**
 * Streams a finished video, or answers the job's status. Before an answer that
 * ends the job (it failed, including a JSON `completed` with no video, the
 * seller answers 404/410 because it no longer has the job, or a 413
 * `video_too_large` exceeds the seller's own limit), `retire` must durably
 * retire it; that answer then carries VIDEO_JOB_RETIRED_HEADER. When the job
 * cannot be retired, the answer is a retryable `unknown` instead, so no caller
 * treats the job as finished while it can still be charged.
 * `onInterrupted` runs when the download is cut off, before the connection is
 * destroyed, so telemetry reports it for what it was: `cancelled` when the
 * client left, `buyer` when the file was good but this buyer could not save
 * its delivery, `seller` otherwise.
 * A download holds one of `slots` for the whole transfer; with none free it is
 * answered 429 `video_download_busy` with Retry-After, and the job is kept.
 */
export async function downloadVideo(
  request: SerializedHttpRequest,
  response: ServerResponse,
  send: SendDownload,
  clientSignal: AbortSignal,
  slots: VideoDownloadSlots,
  retire: () => Promise<boolean> = async () => true,
  onInterrupted: (by: 'seller' | 'buyer' | 'cancelled') => void = () => {},
  options: DownloadVideoOptions = {},
): Promise<void> {
  const reply = (httpStatus: number, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) => {
    response.writeHead(httpStatus, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extraHeaders })
    response.end(JSON.stringify(body))
  }
  const error = (httpStatus: number, code: string) => reply(httpStatus, { error: { code, message: 'Video download unavailable' } })
  const pending = (httpStatus: number, status: 'unknown' | 'seller_unreachable', code: string, message: string) =>
    reply(httpStatus, { status, retryable: true, error: { code, message } })
  if (!slots.take()) {
    reply(429, { retryable: true, error: { code: 'video_download_busy', message: 'This buyer is downloading as many videos as it allows at once; retry shortly' } },
      { 'retry-after': String(VIDEO_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS) })
    return
  }
  const rawMaxBytes = options.maxBytes ?? VIDEO_DOWNLOAD_MAX_BYTES
  const maxBytes = Number.isSafeInteger(rawMaxBytes) && rawMaxBytes >= 1
    ? Math.min(rawMaxBytes, VIDEO_DOWNLOAD_HARD_MAX_BYTES)
    : VIDEO_DOWNLOAD_MAX_BYTES
  const idleTimeoutMs = options.idleTimeoutMs ?? VIDEO_DOWNLOAD_IDLE_TIMEOUT_MS
  const maxDurationMs = options.maxDurationMs ?? VIDEO_DOWNLOAD_MAX_DURATION_MS
  const timeoutController = new AbortController()
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let totalTimer: ReturnType<typeof setTimeout> | null = null
  const clearTimers = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    if (totalTimer !== null) {
      clearTimeout(totalTimer)
      totalTimer = null
    }
  }
  const abortTimeout = (reason: string) => {
    clearTimers()
    if (!timeoutController.signal.aborted) timeoutController.abort(new Error(reason))
  }
  const resetIdleTimer = () => {
    if (idleTimer !== null) clearTimeout(idleTimer)
    if (timeoutController.signal.aborted || clientSignal.aborted) {
      idleTimer = null
      return
    }
    idleTimer = setTimeout(() => abortTimeout('Video download idle timeout'), idleTimeoutMs)
    idleTimer.unref?.()
  }
  if (!clientSignal.aborted) {
    clientSignal.addEventListener('abort', clearTimers, { once: true })
    totalTimer = setTimeout(() => abortTimeout('Video download exceeded maximum duration'), maxDurationMs)
    totalTimer.unref?.()
    resetIdleTimer()
  }
  const signal = AbortSignal.any([clientSignal, timeoutController.signal])
  // The flow-control window and download size limit are the buyer's own choices, never a client's.
  const headers = Object.fromEntries(Object.entries(request.headers).filter(([key]) => !STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())))
  let length: number | null = null
  let received = 0
  let sellerAnswered = false
  // The file was good but this buyer could not save its delivery: a buyer-side failure.
  let unrecorded = false
  try {
    const body = request.method === 'GET' ? new Uint8Array(0) : request.body
    const result = await send({
      ...request,
      headers: {
        ...headers,
        [VIDEO_DOWNLOAD_STREAM_HEADER]: VIDEO_DOWNLOAD_STREAM_VERSION,
        // A seller on this release sends up to this many chunks before an acknowledgement; an older one, one at a time.
        [VIDEO_DOWNLOAD_WINDOW_HEADER]: String(VIDEO_DOWNLOAD_DEFAULT_WINDOW),
        // Tell the seller the largest video this buyer accepts; sellers before this release ignore it and cap at 64 MiB.
        [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: String(maxBytes),
      },
      body,
    }, {
      onResponseStart: (start, metadata) => {
        sellerAnswered = true
        resetIdleTimer()
        if (!metadata.streaming) return
        const lengthHeader = headerValue(start.headers, 'content-length')
        length = lengthHeader === undefined ? null : Number(lengthHeader)
        if (start.statusCode !== 200 || headerValue(start.headers, 'content-type')?.trim().toLowerCase() !== 'video/mp4'
          || (length !== null && (!Number.isSafeInteger(length) || length <= 0 || length > maxBytes))) throw new Error('Invalid video stream')
        response.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      },
      onResponseChunk: async chunk => {
        signal.throwIfAborted()
        if (chunk.data.length > 0) resetIdleTimer()
        received += chunk.data.length
        if (received > maxBytes || (length !== null && received > length)) throw new Error('Invalid video size')
        if (chunk.data.length && !response.write(Buffer.from(chunk.data))) {
          await once(response, 'drain', { signal })
          resetIdleTimer()
        }
      },
    }, signal)
    signal.throwIfAborted()
    if (!response.headersSent) {
      // A JSON answer instead of a stream: a status such as Venice "PROCESSING", or a seller error.
      const isJson = headerValue(result.headers, 'content-type')?.trim().toLowerCase().startsWith('application/json') === true
      if (isJson && result.statusCode < 500) {
        const answer = result.statusCode === 200 ? withNormalizedStatus(result.body) : result.body
        const ends = result.statusCode === 200
          ? parseObject(answer)?.status === 'failed'
          : JOB_GONE_STATUSES.has(result.statusCode) || isPermanentVideoTooLargeResponse(result)
        if (ends && !await retire().catch(() => false)) {
          pending(200, 'unknown', 'video_status_unavailable', 'The video job status could not be recorded; poll again')
          return
        }
        // A seller that is busy (429) says when to try again; that is the only seller header passed on.
        const retryAfter = result.statusCode === 429 ? headerValue(result.headers, 'retry-after')?.trim() : undefined
        response.writeHead(result.statusCode, {
          'content-type': 'application/json', 'cache-control': 'no-store', ...(ends ? RETIRED : {}),
          ...(retryAfter && /^\d{1,6}$/.test(retryAfter) ? { 'retry-after': retryAfter } : {}),
        })
        response.end(Buffer.from(answer))
        return
      }
      const code = isJson ? sellerErrorCode(result.body) : null
      if (JOB_GONE_STATUSES.has(result.statusCode)) {
        if (!await retire().catch(() => false)) {
          pending(200, 'unknown', 'video_status_unavailable', 'The video job status could not be recorded; poll again')
          return
        }
        reply(result.statusCode, { error: { code: code ?? 'video_download_unavailable', message: 'Video download unavailable' } }, RETIRED)
        return
      }
      if (RETURNED_STATUSES.has(result.statusCode)) { error(result.statusCode, code ?? 'video_download_unavailable'); return }
      // The seller answered, so it is reachable; it just could not read the job's state right now.
      pending(200, 'unknown', code ?? 'video_status_unavailable', 'The seller could not read the video job status right now; poll again')
      return
    }
    if (result.statusCode !== 200 || (length !== null && received !== length)) throw new Error('Incomplete video')
    // Only a file the buyer accepted as the finished video is a delivery (and is charged). Any other stream is cut
    // off, so no client or gateway takes it for one. A rejected file is retired first (it would only be rejected
    // again), so the next poll answers it is gone and a gateway stops holding its price; a good file whose delivery
    // could not be saved keeps its job, so it can be downloaded again.
    const delivered = headerValue(result.headers, VIDEO_DELIVERED_HEADER)
    if (delivered === VIDEO_DELIVERY_UNRECORDED) unrecorded = true
    if (delivered !== '1') {
      if (delivered !== VIDEO_DELIVERY_UNRECORDED) await retire().catch(() => false)
      throw new Error('Video not accepted')
    }
    response.end()
  } catch {
    if (response.headersSent || clientSignal.aborted) {
      onInterrupted(clientSignal.aborted ? 'cancelled' : unrecorded ? 'buyer' : 'seller')
      response.destroy()
    }
    else if (sellerAnswered) error(502, 'video_download_failed')
    else pending(signal.aborted ? 504 : 502, 'seller_unreachable', 'video_download_failed', 'The seller holding this video job could not be reached; the job is kept, poll again later')
  } finally {
    clientSignal.removeEventListener('abort', clearTimers)
    clearTimers()
    slots.release()
  }
}
