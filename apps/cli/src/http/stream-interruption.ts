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

/**
 * `headers` for `res`, which passes on the buyer proxy's `reply`: with the stream error trailer announced
 * when the reply announced it. No other trailer is passed on. A reply sent without chunks (to an HTTP/1.0
 * client, or with a length) has no trailers, and Node refuses the announcement there.
 */
export function withStreamErrorTrailer(
  headers: http.OutgoingHttpHeaders,
  reply: { headers?: http.IncomingHttpHeaders },
  res: http.ServerResponse,
): http.OutgoingHttpHeaders {
  const announced = (reply.headers?.trailer ?? '').toLowerCase().split(',').some((name) => name.trim() === STREAM_ERROR_CODE_TRAILER)
  return announced && res.useChunkedEncodingByDefault && headers['content-length'] === undefined
    ? { ...headers, trailer: STREAM_ERROR_TRAILER_HEADER }
    : headers
}

/** Adds the stream error trailer to `res`, before its end. Best-effort: only a chunked HTTP/1.1 reply has trailers. */
export function addStreamErrorTrailer(res: http.ServerResponse, error: StreamError): void {
  if (res.chunkedEncoding === false || typeof res.addTrailers !== 'function') return
  try {
    res.addTrailers({
      [STREAM_ERROR_CODE_TRAILER]: sanitizeStreamErrorTrailerValue(error.code, 'upstream_stream_interrupted'),
      [STREAM_ERROR_MESSAGE_TRAILER]: sanitizeStreamErrorTrailerValue(error.message, 'Upstream stream failed'),
    })
  } catch {
    // The reply still ends without it.
  }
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
