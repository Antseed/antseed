import type * as http from 'node:http'

export const STREAM_ERROR_CODE_TRAILER = 'x-antseed-stream-error'
export const STREAM_ERROR_MESSAGE_TRAILER = 'x-antseed-stream-error-message'
export const STREAM_ERROR_TRAILER_HEADER = `${STREAM_ERROR_CODE_TRAILER}, ${STREAM_ERROR_MESSAGE_TRAILER}`

const MAX_TRAILER_CODE_CHARS = 100
const MAX_TRAILER_VALUE_CHARS = 500

export function sanitizeStreamErrorTrailerValue(value: string, fallback: string): string {
  const cleaned = value.replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, MAX_TRAILER_VALUE_CHARS)
  return cleaned.length > 0 ? cleaned : fallback
}

/** How a streamed reply failed, as its trailer says it. */
export interface StreamError {
  code: string
  message: string
}

/** A seller's stream that ended without its end. */
export const SELLER_DID_NOT_FINISH: StreamError = { code: 'upstream_stream_interrupted', message: 'The seller did not finish the answer' }

/** A stream that outgrew what the buyer keeps of one. */
export const BUYER_STREAM_LIMIT: StreamError = { code: 'buyer_stream_limit', message: 'Response exceeded local stream buffer limit' }

/**
 * Closes the connection of a reply that failed, so its client sees a failed transfer. A reply that is not sent in
 * chunks (HTTP/1.0) also ends when its connection closes: only a reset tells the two apart.
 */
export function abortReply(res: http.ServerResponse): void {
  const { socket } = res
  if (res.headersSent && !res.chunkedEncoding && socket && !socket.destroyed) socket.resetAndDestroy()
  else res.destroy()
}

/** How long a reader that is slow, or has stopped reading, may keep a reply open that is being broken off. */
const BROKEN_REPLY_FLUSH_MS = 5_000

/** As `abortReply`, once what was written has gone out: a slow reader still gets it, within `BROKEN_REPLY_FLUSH_MS`. */
export function breakOffReply(res: http.ServerResponse): void {
  const { socket } = res
  if (!socket || socket.destroyed) {
    res.destroy()
    return
  }
  const giveUp = setTimeout(() => abortReply(res), BROKEN_REPLY_FLUSH_MS)
  socket.once('close', () => clearTimeout(giveUp))
  try {
    res.write('', () => (res.chunkedEncoding ? socket.destroySoon() : abortReply(res)))
  } catch {
    clearTimeout(giveUp)
    socket.destroy()
  }
}

/** Whether `res`, sent with `status` and `headers`, goes out in chunks: Node refuses a `Trailer` header on any other reply. */
function sentInChunks(status: number, headers: http.OutgoingHttpHeaders, res: http.ServerResponse): boolean {
  const hasBody = status >= 200 && status !== 204 && status !== 304 && res.req?.method !== 'HEAD'
  const hasLength = res.hasHeader('content-length') || Object.keys(headers).some((name) => name.toLowerCase() === 'content-length')
  return hasBody && !hasLength && res.useChunkedEncodingByDefault
}

/**
 * `headers` for `res`, which passes on the buyer proxy's `reply` with `status`: with the stream error trailer
 * announced when the reply announced it and `res` can carry it. No other trailer is passed on.
 */
export function withStreamErrorTrailer(
  status: number,
  headers: http.OutgoingHttpHeaders,
  reply: { headers?: http.IncomingHttpHeaders },
  res: http.ServerResponse,
): http.OutgoingHttpHeaders {
  const announced = (reply.headers?.trailer ?? '').toLowerCase().split(',').some((name) => name.trim() === STREAM_ERROR_CODE_TRAILER)
  return announced && sentInChunks(status, headers, res) ? { ...headers, trailer: STREAM_ERROR_TRAILER_HEADER } : headers
}

/** Adds the stream error trailer to `res`, before its end. False when it cannot: only a chunked HTTP/1.1 reply has trailers. */
export function addStreamErrorTrailer(res: http.ServerResponse, error: StreamError): boolean {
  if (res.chunkedEncoding === false || typeof res.addTrailers !== 'function') return false
  try {
    res.addTrailers({
      [STREAM_ERROR_CODE_TRAILER]: sanitizeStreamErrorTrailerValue(error.code, 'upstream_stream_interrupted'),
      [STREAM_ERROR_MESSAGE_TRAILER]: sanitizeStreamErrorTrailerValue(error.message, 'Upstream stream failed'),
    })
    return true
  } catch {
    return false
  }
}

/**
 * Ends `res` as the buyer proxy's `reply` that is piped to it ended: when `readError` says that it failed, with the
 * trailer. A reply that cannot carry it must not look whole: it is broken off. Call it before the pipe, whose own
 * listener ends `res`.
 */
export function endAsReplyEnded(
  reply: http.IncomingMessage,
  res: http.ServerResponse,
  readError: () => StreamError | null,
  breakOff: (res: http.ServerResponse) => void = breakOffReply,
): void {
  reply.once('end', () => {
    const streamError = readError()
    if (!streamError || addStreamErrorTrailer(res, streamError)) return
    reply.unpipe(res)
    breakOff(res)
  })
}

export function readStreamErrorTrailer(response: http.IncomingMessage): StreamError | null {
  const rawCode = response.trailers[STREAM_ERROR_CODE_TRAILER]
  const code = typeof rawCode === 'string' ? rawCode.trim().slice(0, MAX_TRAILER_CODE_CHARS) : ''
  if (code.length === 0) return null
  const rawMessage = response.trailers[STREAM_ERROR_MESSAGE_TRAILER]
  const message = typeof rawMessage === 'string' && rawMessage.trim().length > 0
    ? rawMessage.trim().slice(0, MAX_TRAILER_VALUE_CHARS)
    : 'Upstream stream failed'
  return { code, message }
}

export function observeResponseInterruption(
  response: http.IncomingMessage,
  onInterrupt: (reason?: string) => void,
  messages: { aborted?: string; prematureClose?: string } = {},
): void {
  response.once('error', (err) => onInterrupt(err.message))
  response.once('aborted', () => onInterrupt(messages.aborted))
  response.once('close', () => {
    if (!response.complete) onInterrupt(messages.prematureClose)
  })
}
