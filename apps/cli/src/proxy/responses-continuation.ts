import { parseJsonObject } from '@antseed/api-adapter'
import { asJsonObject } from '@antseed/provider-core'
import type { ServiceApiProtocol } from './service-api-adapter.js'

const MAX_SSE_ID_SCAN_BYTES = 65_536
const DEFAULT_ROUTE_REGISTRY_MAX_ENTRIES = 2_000
const MAX_ROUTES_PER_EXACT_ID = 16

/** Recorded upstream route `(peerId, provider, targetProtocol)` for stored OpenAI Responses continuations. */
export interface RecordedUpstreamRoute {
  peerId: string
  provider: string
  targetProtocol: ServiceApiProtocol | null
}

/** Result of looking up an exact Responses continuation ID (`previous_response_id` or `conversation`). */
export type ExactRouteLookupResult =
  | { status: 'found'; route: RecordedUpstreamRoute }
  | { status: 'ambiguous'; routes: readonly RecordedUpstreamRoute[] }
  | { status: 'none' }

function sameUpstreamRoute(a: RecordedUpstreamRoute, b: RecordedUpstreamRoute): boolean {
  return a.peerId === b.peerId && a.provider === b.provider && a.targetProtocol === b.targetProtocol
}

function lruSet<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

/**
 * Bounded LRU registry tracking which upstream route owns each OpenAI Responses
 * response/conversation ID (scoped per buyer identity) alongside soft session
 * affinity entries.
 *
 * Exact ID entries never silently overwrite ownership on cross-route collisions:
 * conflicting routes are preserved so callers can disambiguate via an explicit
 * seller pin, conversation ID, or session affinity, and fail closed otherwise.
 */
export class ResponsesRouteRegistry {
  private readonly _exact = new Map<string, RecordedUpstreamRoute[]>()
  private readonly _affinity = new Map<string, RecordedUpstreamRoute>()
  private readonly _maxEntries: number

  constructor(maxEntries = DEFAULT_ROUTE_REGISTRY_MAX_ENTRIES) {
    this._maxEntries = maxEntries
  }

  private _responseIdKey(buyerScope: string, id: string): string {
    return `${buyerScope}\0resp-id:${id}`
  }

  private _conversationIdKey(buyerScope: string, id: string): string {
    return `${buyerScope}\0resp-conv:${id}`
  }

  private _recordExactKey(key: string, route: RecordedUpstreamRoute): void {
    const existing = this._exact.get(key)
    let next: RecordedUpstreamRoute[]
    if (!existing) {
      next = [route]
    } else if (existing.some((candidate) => sameUpstreamRoute(candidate, route))) {
      next = existing
    } else {
      next = existing.length < MAX_ROUTES_PER_EXACT_ID ? [...existing, route] : existing
    }
    lruSet(this._exact, key, next, this._maxEntries)
  }

  recordResponseId(buyerScope: string, responseId: string, route: RecordedUpstreamRoute): void {
    this._recordExactKey(this._responseIdKey(buyerScope, responseId), route)
  }

  recordConversationId(buyerScope: string, conversationId: string, route: RecordedUpstreamRoute): void {
    this._recordExactKey(this._conversationIdKey(buyerScope, conversationId), route)
  }

  recordAffinity(key: string, route: RecordedUpstreamRoute): void {
    lruSet(this._affinity, key, route, this._maxEntries)
  }

  lookupAffinity(trackedConversationId: string | null, affinityKey: string | null): RecordedUpstreamRoute | null {
    if (trackedConversationId) {
      const tracked = this._affinity.get(trackedConversationId)
      if (tracked) return tracked
    }
    if (affinityKey) {
      const affinity = this._affinity.get(affinityKey)
      if (affinity) return affinity
    }
    return null
  }

  lookupExact(
    buyerScope: string,
    ids: { previousResponseId?: string | null; conversationId?: string | null },
    options: {
      peerId?: string | null
      affinityRoute?: RecordedUpstreamRoute | null
      preferredPeerId?: string | null
    } = {},
  ): ExactRouteLookupResult {
    const responseRoutes = ids.previousResponseId
      ? this._exact.get(this._responseIdKey(buyerScope, ids.previousResponseId))
      : undefined
    const conversationRoutes = ids.conversationId
      ? this._exact.get(this._conversationIdKey(buyerScope, ids.conversationId))
      : undefined

    let candidates = responseRoutes ?? conversationRoutes
    if (!candidates || candidates.length === 0) return { status: 'none' }

    // If `previous_response_id` collided across routes, intersect with any
    // recorded `conversation` owners when both IDs are present.
    if (responseRoutes && responseRoutes.length > 1 && conversationRoutes && conversationRoutes.length > 0) {
      const narrowed = responseRoutes.filter((route) =>
        conversationRoutes.some((convRoute) => sameUpstreamRoute(route, convRoute)),
      )
      if (narrowed.length > 0) candidates = narrowed
    }

    if (options.peerId) {
      const onPeer = candidates.filter((route) => route.peerId === options.peerId)
      if (onPeer.length === 0) return { status: 'none' }
      if (onPeer.length === 1) return { status: 'found', route: onPeer[0]! }
      if (options.affinityRoute) {
        const exactMatch = onPeer.find((route) => sameUpstreamRoute(route, options.affinityRoute!))
        if (exactMatch) return { status: 'found', route: exactMatch }
      }
      return { status: 'ambiguous', routes: onPeer }
    }

    if (candidates.length === 1) {
      return { status: 'found', route: candidates[0]! }
    }

    // Disambiguate colliding upstream IDs using independent session affinity
    // only when affinity points to one of the routes that actually issued the ID.
    if (options.affinityRoute) {
      const exactMatch = candidates.find((route) => sameUpstreamRoute(route, options.affinityRoute!))
      if (exactMatch) return { status: 'found', route: exactMatch }
      const peerMatches = candidates.filter((route) => route.peerId === options.affinityRoute!.peerId)
      if (peerMatches.length === 1) return { status: 'found', route: peerMatches[0]! }
    }
    if (options.preferredPeerId) {
      const peerMatches = candidates.filter((route) => route.peerId === options.preferredPeerId)
      if (peerMatches.length === 1) return { status: 'found', route: peerMatches[0]! }
    }

    return { status: 'ambiguous', routes: candidates }
  }
}

function extractPreviousResponseId(fields: Record<string, unknown> | null): string | null {
  if (!fields) return null
  const id = fields['previous_response_id']
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null
}

function extractResponsesConversationId(fields: Record<string, unknown> | null): string | null {
  if (!fields) return null
  const conv = fields['conversation']
  if (typeof conv === 'string' && conv.trim().length > 0) return conv.trim()
  const convObj = asJsonObject(conv)
  if (typeof convObj?.['id'] === 'string' && convObj['id'].trim().length > 0) return convObj['id'].trim()
  return null
}

/** Extract stored OpenAI Responses continuation IDs (`previous_response_id` and `conversation`) from parsed body fields. */
export function extractResponsesContinuationIds(fields: Record<string, unknown> | null): {
  previousResponseId: string | null
  conversationId: string | null
} {
  return {
    previousResponseId: extractPreviousResponseId(fields),
    conversationId: extractResponsesConversationId(fields),
  }
}

/** Extract the response `id` from a buffered OpenAI Responses JSON payload. */
export function extractResponsesReplyId(body: Uint8Array): string | null {
  if (body.length === 0) return null
  const parsed = parseJsonObject(body)
  if (!parsed || parsed['error'] != null) return null
  const id = parsed['id']
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null
}

/** Extract the response `id` from a single OpenAI Responses SSE `data:` line. */
export function extractResponsesStreamEventId(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return null
  const payload = trimmed.slice(5).trim()
  if (!payload || payload === '[DONE]') return null
  const parsed = parseJsonObject(payload)
  if (!parsed) return null
  const nested = asJsonObject(parsed['response'])
  const nestedId = nested?.['id']
  if (typeof nestedId === 'string' && nestedId.trim().length > 0) return nestedId.trim()
  if (parsed['object'] === 'response' && typeof parsed['id'] === 'string' && parsed['id'].trim().length > 0) {
    return parsed['id'].trim()
  }
  return null
}

/** Incremental bounded SSE scanner that extracts the first OpenAI Responses `id` from streamed chunks. */
export function createResponsesIdStreamScanner(): {
  feed: (bytes: Uint8Array) => void
  finish: () => string | null
} {
  const decoder = new TextDecoder()
  let capturedId: string | null = null
  let pending = ''
  let scannedBytes = 0

  const scan = (bytes: Uint8Array, flush: boolean): void => {
    if (capturedId !== null) return
    if (!flush) {
      if (scannedBytes >= MAX_SSE_ID_SCAN_BYTES) return
      scannedBytes += bytes.length
    }
    pending += decoder.decode(bytes, { stream: !flush })
    const lines = pending.split('\n')
    pending = flush ? '' : (lines.pop() ?? '')
    for (const line of lines) {
      const id = extractResponsesStreamEventId(line)
      if (id) {
        capturedId = id
        pending = ''
        break
      }
    }
  }

  return {
    feed: (bytes: Uint8Array) => scan(bytes, false),
    finish: () => {
      scan(new Uint8Array(0), true)
      return capturedId
    },
  }
}
