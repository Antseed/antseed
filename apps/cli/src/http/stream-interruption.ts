import type * as http from 'node:http'

export const STREAM_ERROR_CODE_TRAILER = 'x-antseed-stream-error'
export const STREAM_ERROR_MESSAGE_TRAILER = 'x-antseed-stream-error-message'
export const STREAM_ERROR_TRAILER_HEADER = `${STREAM_ERROR_CODE_TRAILER}, ${STREAM_ERROR_MESSAGE_TRAILER}`

/** Set to `1` by the buyer on a stream it pays nothing for, whatever usage the stream reports: every image was refused. */
export const STREAM_NOT_CHARGED_TRAILER = 'x-antseed-stream-not-charged'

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
