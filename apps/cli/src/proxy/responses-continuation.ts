import { parseJsonObject } from '@antseed/api-adapter'
import { asJsonObject } from '@antseed/provider-core'
import type { ServiceApiProtocol } from './service-api-adapter.js'

const MAX_SSE_ID_SCAN_BYTES = 65_536
const DEFAULT_ROUTE_REGISTRY_MAX_ENTRIES = 2_000
const MAX_ROUTES_PER_EXACT_ID = 16
const MAX_SESSION_KEYS_PER_ROUTE_RECORD = 32

/** Recorded upstream route `(peerId, provider, targetProtocol, serviceId)` for stored OpenAI Responses continuations. */
export interface RecordedUpstreamRoute {
  peerId: string
  provider: string
  targetProtocol: ServiceApiProtocol | null
  serviceId?: string | null
}

/** Result of looking up an exact Responses continuation ID (`previous_response_id` or `conversation`). */
export type ExactRouteLookupResult =
  | { status: 'found'; route: RecordedUpstreamRoute }
  | { status: 'ambiguous'; routes: readonly RecordedUpstreamRoute[] }
  | { status: 'none' }

interface ExactRouteRecord {
  route: RecordedUpstreamRoute
  sessionKeys: Set<string>
}

function sameUpstreamRoute(a: RecordedUpstreamRoute, b: RecordedUpstreamRoute): boolean {
  return a.peerId === b.peerId && a.provider === b.provider && a.targetProtocol === b.targetProtocol
}

/** Build buyer-scoped session keys representing the turn's conversation/cache identity. */
export function buildContinuationSessionKeys(
  buyerScope: string,
  trackedConversationId: string | null | undefined,
  affinityKey: string | null | undefined,
): string[] {
  const keys: string[] = []
  if (trackedConversationId) keys.push(`${buyerScope}\0conv:${trackedConversationId}`)
  if (affinityKey && affinityKey !== trackedConversationId) keys.push(`${buyerScope}\0aff:${affinityKey}`)
  return keys
}

function setWithOldestWriteEviction<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

function addBoundedSessionKey(set: Set<string>, key: string, maxKeys: number): void {
  set.delete(key)
  set.add(key)
  if (set.size > maxKeys) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
}

/**
 * Bounded registry that evicts the least recently written entry; lookups do not
 * refresh eviction order. Tracks which upstream route owns each OpenAI Responses
 * response/conversation ID (scoped per buyer identity) alongside buyer-scoped
 * soft session affinity entries.
 *
 * Exact ID entries never silently overwrite ownership on cross-route collisions:
 * conflicting routes and their issuing-turn session keys are preserved (bounded
 * per route record) so callers can disambiguate via an explicit seller/provider
 * pin, conversation ID, or the issuing turn's session identity, and fail closed
 * otherwise.
 */
export class ResponsesRouteRegistry {
  private readonly _exact = new Map<string, ExactRouteRecord[]>()
  private readonly _affinity = new Map<string, RecordedUpstreamRoute>()
  private readonly _maxEntries: number
  private readonly _maxSessionKeysPerRecord: number

  constructor(
    maxEntries = DEFAULT_ROUTE_REGISTRY_MAX_ENTRIES,
    maxSessionKeysPerRecord = MAX_SESSION_KEYS_PER_ROUTE_RECORD,
  ) {
    this._maxEntries = maxEntries
    this._maxSessionKeysPerRecord = maxSessionKeysPerRecord
  }

  private _responseIdKey(buyerScope: string, id: string): string {
    return `${buyerScope}\0resp-id:${id}`
  }

  private _conversationIdKey(buyerScope: string, id: string): string {
    return `${buyerScope}\0resp-conv:${id}`
  }

  private _recordExactKey(key: string, route: RecordedUpstreamRoute, sessionKeys: readonly string[] = []): void {
    const existing = this._exact.get(key)
    let next: ExactRouteRecord[]
    if (!existing) {
      const bounded = new Set<string>()
      for (const sessionKey of sessionKeys) addBoundedSessionKey(bounded, sessionKey, this._maxSessionKeysPerRecord)
      next = [{ route, sessionKeys: bounded }]
    } else {
      const match = existing.find((candidate) => sameUpstreamRoute(candidate.route, route))
      if (match) {
        if (!match.route.serviceId && route.serviceId) match.route = route
        for (const sessionKey of sessionKeys) addBoundedSessionKey(match.sessionKeys, sessionKey, this._maxSessionKeysPerRecord)
        next = existing
      } else if (existing.length < MAX_ROUTES_PER_EXACT_ID) {
        const bounded = new Set<string>()
        for (const sessionKey of sessionKeys) addBoundedSessionKey(bounded, sessionKey, this._maxSessionKeysPerRecord)
        next = [...existing, { route, sessionKeys: bounded }]
      } else {
        next = existing
      }
    }
    setWithOldestWriteEviction(this._exact, key, next, this._maxEntries)
  }

  /** Record exact native Responses IDs (when present) and buyer-scoped soft Responses affinity for an answered turn. */
  recordAnsweredRoute(
    route: RecordedUpstreamRoute,
    context: {
      buyerScope: string
      responseId?: string | null
      conversationId?: string | null
      trackedConversationId?: string | null
      affinityKey?: string | null
    },
  ): void {
    const sessionKeys = buildContinuationSessionKeys(
      context.buyerScope,
      context.trackedConversationId,
      context.affinityKey,
    )
    if (context.responseId) {
      this._recordExactKey(this._responseIdKey(context.buyerScope, context.responseId), route, sessionKeys)
    }
    if (context.conversationId) {
      this._recordExactKey(this._conversationIdKey(context.buyerScope, context.conversationId), route, sessionKeys)
    }
    if (route.targetProtocol === 'openai-responses') {
      for (const sessionKey of sessionKeys) {
        setWithOldestWriteEviction(this._affinity, sessionKey, route, this._maxEntries)
      }
    }
  }

  lookupAffinity(
    buyerScope: string,
    trackedConversationId: string | null,
    affinityKey: string | null,
  ): RecordedUpstreamRoute | null {
    for (const sessionKey of buildContinuationSessionKeys(buyerScope, trackedConversationId, affinityKey)) {
      const route = this._affinity.get(sessionKey)
      if (route) return route
    }
    return null
  }

  lookupExact(
    buyerScope: string,
    ids: { previousResponseId?: string | null; conversationId?: string | null },
    options: {
      peerId?: string | null
      provider?: string | null
      sessionKeys?: readonly string[]
    } = {},
  ): ExactRouteLookupResult {
    const responseRecords = ids.previousResponseId
      ? this._exact.get(this._responseIdKey(buyerScope, ids.previousResponseId))
      : undefined
    const conversationRecords = ids.conversationId
      ? this._exact.get(this._conversationIdKey(buyerScope, ids.conversationId))
      : undefined

    let candidates = responseRecords ?? conversationRecords
    if (!candidates || candidates.length === 0) return { status: 'none' }

    // If `previous_response_id` collided across routes, intersect with any
    // recorded `conversation` owners when both IDs are present.
    if (responseRecords && responseRecords.length > 1 && conversationRecords && conversationRecords.length > 0) {
      const narrowed = responseRecords.filter((record) =>
        conversationRecords.some((convRecord) => sameUpstreamRoute(record.route, convRecord.route)),
      )
      if (narrowed.length > 0) candidates = narrowed
    }

    const { peerId, provider, sessionKeys } = options
    if (peerId) {
      candidates = candidates.filter((record) => record.route.peerId === peerId)
    }
    if (provider) {
      candidates = candidates.filter((record) => record.route.provider === provider)
    }
    if (candidates.length === 0) return { status: 'none' }
    if (candidates.length === 1) return { status: 'found', route: candidates[0]!.route }

    // Disambiguate colliding upstream IDs using only the session identity
    // recorded on the issuing turn (never mutable latest-turn affinity).
    if (sessionKeys && sessionKeys.length > 0) {
      const matching = candidates.filter((record) =>
        sessionKeys.some((key) => record.sessionKeys.has(key)),
      )
      if (matching.length === 1) return { status: 'found', route: matching[0]!.route }
    }

    return { status: 'ambiguous', routes: candidates.map((record) => record.route) }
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
