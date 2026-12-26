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

export function readStreamErrorTrailer(
  response: http.IncomingMessage,
): { code: string; message: string } | null {
  const rawCode = response.trailers[STREAM_ERROR_CODE_TRAILER]
  const code = typeof rawCode === 'string' ? rawCode.trim().slice(0, MAX_TRAILER_CODE_CHARS) : ''
  if (code.length === 0) return null
  const rawMessage = response.trailers[STREAM_ERROR_MESSAGE_TRAILER]
  const message = typeof rawMessage === 'string' && rawMessage.trim().length > 0
    ? rawMessage.trim().slice(0, MAX_TRAILER_VALUE_CHARS)
    : 'Upstream stream failed'
  return { code, message }
}

/** Ends a failed stream normally on the wire, with a trailer, where one was announced, that tells the gateway and the system proxy that it failed. */
export function endFailedStream(res: http.ServerResponse, advertisedTrailer: boolean, code: string, reason: string): void {
  if (advertisedTrailer && res.chunkedEncoding !== false && typeof res.addTrailers === 'function') {
    try {
      res.addTrailers({
        [STREAM_ERROR_CODE_TRAILER]: sanitizeStreamErrorTrailerValue(code, 'upstream_stream_interrupted'),
        [STREAM_ERROR_MESSAGE_TRAILER]: sanitizeStreamErrorTrailerValue(reason, 'Upstream stream failed'),
      })
    } catch {
      // Best-effort: only chunked HTTP/1.1 transports support trailing headers.
    }
  }
  res.end()
}

/**
 * Breaks off a response that has started, so that its client does not take it for complete. An HTTP/1.0
 * client reads a closed connection as the normal end, so it gets a reset instead.
 */
export function abortResponse(res: http.ServerResponse): void {
  if (res.useChunkedEncodingByDefault === false && res.socket) {
    try {
      res.socket.resetAndDestroy()
      return
    } catch {
      // Only a plain TCP socket can be reset.
    }
  }
  res.destroy()
}

/** How long `abortResponseAfterWrites` waits for a client that has stopped reading. */
const ABORT_WRITES_TIMEOUT_MS = 5_000

/** As `abortResponse`, once what was already written is on its way: a client must get the reply's status and its first part. */
export function abortResponseAfterWrites(res: http.ServerResponse, timeoutMs = ABORT_WRITES_TIMEOUT_MS): void {
  if (!res.socket) {
    abortResponse(res)
    return
  }
  // Node hands a response's writes to the socket at the end of the tick.
  setImmediate(() => {
    if (!res.socket?.writable) {
      abortResponse(res)
      return
    }
    const timer = setTimeout(() => abortResponse(res), timeoutMs)
    res.socket.write('', () => {
      clearTimeout(timer)
      abortResponse(res)
    })
  })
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
