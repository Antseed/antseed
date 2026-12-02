/**
 * Seller pin parsing shared by the buyer proxy and routing policy. It has no
 * dependencies, so policy consumers don't load the proxy's request utilities.
 */

export function normalizePeerId(value: string): string | null {
  const trimmed = value.trim().toLowerCase()
  const withoutPrefix = trimmed.startsWith('0x') ? trimmed.slice(2) : trimmed
  return /^[0-9a-f]{40}$/.test(withoutPrefix) ? withoutPrefix : null
}

/**
 * Splits a `<peerId>@<service>` pin. The part before the first `@` must be a
 * peer id (40 hex characters, optional `0x`, case and surrounding spaces
 * ignored); otherwise the value pins no seller and this returns null, so a
 * service id that itself contains `@`, such as a Runware AIR (`runware:100@1`),
 * is not a pin. Routing policy splits model ids with this same parser.
 */
export function parsePeerPinnedService(value: string): { peerId: string; service: string } | null {
  const separatorIndex = value.indexOf('@')
  if (separatorIndex <= 0 || separatorIndex === value.length - 1) {
    return null
  }

  const peerId = normalizePeerId(value.slice(0, separatorIndex))
  const service = value.slice(separatorIndex + 1).trim()
  if (!peerId || service.length === 0) {
    return null
  }
  return { peerId, service }
}
