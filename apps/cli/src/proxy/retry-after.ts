/** A `Retry-After` header value: delay-seconds, or an HTTP date. */
export type RetryAfterValue = { kind: 'seconds'; seconds: number } | { kind: 'date'; at: number }

/**
 * Reads a `Retry-After` value as seconds or as an HTTP date, or null when it
 * is neither. Each caller decides what a negative delay or a past date means.
 */
export function parseRetryAfter(value: string): RetryAfterValue | null {
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return { kind: 'seconds', seconds }
  const at = Date.parse(value)
  return Number.isFinite(at) ? { kind: 'date', at } : null
}
