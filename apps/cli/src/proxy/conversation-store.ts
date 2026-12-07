import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isRoutingSelection, type RoutingSelection, type RoutingServiceTarget } from '@antseed/node'

/**
 * In-memory store for tool conversations seen by the buyer proxy.
 *
 * Each record maps one tool chat session (identified on the wire — see
 * conversation-identity.ts) to an optional user-assigned label, a per-chat
 * routed-model affinity and spend counters, for as long as the buyer runs.
 * A record never holds request or response content, and nothing is written
 * to disk.
 */

export type ConversationRouterSelection = Extract<RoutingSelection, { kind: 'router' }> & { service: RoutingServiceTarget }

export type StoredConversation = {
  routingSelection: ConversationRouterSelection | null
  /** `${tool}:${sessionKey}` — unique per tool chat. */
  id: string
  tool: string
  sessionKey: string
  /** User-assigned name, for display. */
  label: string | null
  /** Per-chat route as `<peerId>@<service>`. Automatic routes are soft
      affinity; user-selected routes are hard pins. Null only until the
      chat's first resolved request. */
  pinnedModel: string | null
  /** How the route's peer was chosen. 'auto' means routing picked it (first
      request affinity, or the desktop re-pointing chats when a seller is
      pinned for the model); 'user' means the user chose this seller for this
      specific chat, which nothing overrides until they clear it. */
  peerSource: 'auto' | 'user'
  /** Model that served the most recent request (`<peerId>@<service>`), for display. */
  lastModel: string | null
  /** Routing service (`<peerId>@<serviceId>`) that chose the most recent turn's model; null when no router was used. */
  lastRouter: string | null
  /** USDC base units authorized for this chat's requests (bigint as string).
      Subagent traffic rolls up into the parent chat, same as everything else
      here. This is what the chat has cost, not what has settled on-chain. */
  spentUsdc: string
  /** Cumulative tokens across this chat's requests (bigint as string).
      `cachedInputTokens` is the cached SUBSET of `inputTokens`, not a separate
      bucket — fresh input is `inputTokens - cachedInputTokens`. */
  inputTokens: string
  cachedInputTokens: string
  outputTokens: string
  /** Requests whose spend was attributed to this chat. */
  requestCount: number
  createdAt: number
  lastActiveAt: number
}

/** What older versions kept in the buyer data dir: the store, and the temp file of its writes. */
const LEGACY_FILES = ['conversations.json', 'conversations.json.tmp']
/** Conversations returned by `list()` and kept up to `MAX_IDLE_MS`. */
export const MAX_LISTED_CONVERSATIONS = 50
/** Active conversations kept beyond the listed cap for the prompt-cache window. */
export const MAX_CONVERSATIONS = 10_000
/** Conversations in the listed tier idle longer than this are pruned. */
const MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000
/** Conversations beyond the listed tier are kept while active within the prompt-cache window. */
export const WARM_RETENTION_MS = 5 * 60_000
/** A chat whose encoded `(buyerIdentity, id)` key is longer than this is not stored. */
export const MAX_CONVERSATION_KEY_LENGTH = 1_024
/** Longer route strings (`<peerId>@<service>`) are not kept in memory across the warm tier. */
export const MAX_ROUTE_LENGTH = 512
const MAX_LABEL_CHARS = 120

function boundedRoute(value: string | null | undefined): string | null {
  if (!value || value.length > MAX_ROUTE_LENGTH) return null
  return value
}

export function conversationId(tool: string, sessionKey: string): string {
  return `${tool}:${sessionKey}`
}

/** Normalize empty string and undefined to the default buyer identity. */
function normalizeIdentity(buyerIdentity?: string): string | undefined {
  return buyerIdentity || undefined
}

/** Encoded so that no identity or chat id, whatever it contains, gives another pair's key. */
function entryKey(id: string, buyerIdentity?: string): string {
  return JSON.stringify([normalizeIdentity(buyerIdentity) ?? '', id])
}

/**
 * Removes the conversation store older versions kept in the buyer data dir.
 * Its records held the start of each chat's first prompt.
 */
export async function removeLegacyConversationFiles(dataDir: string): Promise<void> {
  for (const name of LEGACY_FILES) {
    await rm(join(dataDir, name), { force: true }).catch((error: unknown) => {
      // The file name and error code only: never anything from the file.
      console.warn(`[buyer-proxy] Could not remove ${name}: ${(error as NodeJS.ErrnoException).code ?? 'unknown error'}`)
    })
  }
}

type ConversationEntryGuard = {
  buyerIdentity?: string
  expectedIncarnation?: number | null
}

type ConversationWriteGuard = ConversationEntryGuard & {
  expectedGeneration?: number
  expectedControlGeneration?: number
}

type RecordRoutedModelOptions = ConversationWriteGuard & {
  pinAtRouting?: string | null
}

type SetPinnedModelOptions = ConversationEntryGuard & {
  expectedControlGeneration?: number
  turnSequence?: number
}

type TouchInput = {
  tool: string
  sessionKey: string
  lastModel?: string | null
  buyerIdentity?: string
}

export type ConversationSnapshot = {
  record: StoredConversation | null
  generation: number
  controlGeneration: number
  incarnation: number | null
  lastAnsweredBy: string | null
}

type StoredEntry = {
  record: StoredConversation
  readonly buyerIdentity: string | undefined
  /** The route (`<peerId>@<service>`) whose whole answer the buyer last finished writing to the client. */
  lastAnsweredBy: string | null
  /** Current route generation for this live entry; bumped on explicit pin or router edits. */
  generation: number
  /** Control-plane route generation; bumped only on control edits, deletes, or evictions. */
  controlGeneration: number
  /** Arrival sequence of the latest request-driven explicit pin on this entry. */
  lastPinTurnSequence: number
  /** The chat's generation when this entry was created; turns from an earlier generation belong to a deleted chat. */
  readonly createdGeneration: number
  /** Unique monotonic token for this live chat incarnation; never reused even after eviction. */
  readonly incarnation: number
}

export class ConversationStore {
  /** By encoded `(buyerIdentity, id)` key, oldest activity first. */
  private readonly _entries = new Map<string, StoredEntry>()
  /** Live entry count per normalized buyer identity ('' for default), for per-identity listed vs overflow pruning. */
  private readonly _countByIdentity = new Map<string, number>()
  /** In-flight turn count per live chat incarnation, so long streams in the overflow tier are not idle-pruned. */
  private readonly _activeTurns = new Map<number, number>()
  /** Tombstone generations for deleted or evicted chats so older turns cannot resurrect or overwrite them. */
  private readonly _deletedGenerations = new Map<string, number>()
  /** Floor generation for unknown keys once tombstone history has overflowed MAX_CONVERSATIONS. */
  private _minUnknownGeneration = 0
  private _nextGeneration = 1
  private _nextIncarnation = 1

  constructor(private readonly _now: () => number = () => Date.now()) {}

  /** How many chats are currently retained across both the listed and warm tiers. */
  get size(): number {
    this._prune()
    return this._entries.size
  }

  private _deleteEntry(key: string): boolean {
    const entry = this._entries.get(key)
    if (!entry) return false
    this._entries.delete(key)
    this._activeTurns.delete(entry.incarnation)
    const idKey = entry.buyerIdentity ?? ''
    const nextCount = (this._countByIdentity.get(idKey) ?? 1) - 1
    if (nextCount <= 0) this._countByIdentity.delete(idKey)
    else this._countByIdentity.set(idKey, nextCount)
    this._recordDeletedGeneration(key, this._nextGeneration++)
    return true
  }

  /* The map's insertion order tracks recency (activity re-inserts at the end),
     so ties on lastActiveAt still evict oldest-first. Listed vs overflow status
     is decided per buyer identity (50 per identity), under the global 10,000 cap. */
  private _prune(): void {
    const now = this._now()
    const idleCutoff = now - MAX_IDLE_MS
    const warmCutoff = now - WARM_RETENTION_MS
    for (const [key, entry] of this._entries) {
      const idCount = this._countByIdentity.get(entry.buyerIdentity ?? '') ?? 0
      const hasActiveTurns = (this._activeTurns.get(entry.incarnation) ?? 0) > 0
      const expired = entry.record.lastActiveAt <= idleCutoff
        || (!hasActiveTurns && idCount > MAX_LISTED_CONVERSATIONS && entry.record.lastActiveAt <= warmCutoff)
        || this._entries.size > MAX_CONVERSATIONS
      if (expired) {
        this._deleteEntry(key)
        continue
      }
      if (entry.record.lastActiveAt > warmCutoff) break
    }
  }

  private _touchOrder(key: string, entry: StoredEntry): void {
    const existed = this._entries.delete(key)
    this._entries.set(key, entry)
    if (!existed) {
      const idKey = entry.buyerIdentity ?? ''
      this._countByIdentity.set(idKey, (this._countByIdentity.get(idKey) ?? 0) + 1)
    }
    this._prune()
  }

  private _commitRouteEdit(
    key: string,
    entry: StoredEntry,
    record: StoredConversation,
    turnSequence?: number,
  ): StoredConversation {
    const nextGeneration = this._nextGeneration++
    const controlEdit = turnSequence === undefined
    // Route edits are not chat activity; keep this entry in place.
    this._entries.set(key, {
      ...entry,
      record,
      lastAnsweredBy: null,
      generation: nextGeneration,
      controlGeneration: controlEdit ? nextGeneration : entry.controlGeneration,
      lastPinTurnSequence: turnSequence ?? 0,
    })
    return record
  }

  private _reaffirmControlRoute(key: string, entry: StoredEntry): StoredConversation {
    // Control-plane reaffirmation fences older pending pin and route writes without wiping lastAnsweredBy or generation.
    this._entries.set(key, {
      ...entry,
      controlGeneration: this._nextGeneration++,
      lastPinTurnSequence: 0,
    })
    return entry.record
  }

  private _recordDeletedGeneration(key: string, generation: number): void {
    this._deletedGenerations.delete(key)
    this._deletedGenerations.set(key, generation)
    while (this._deletedGenerations.size > MAX_CONVERSATIONS) {
      const oldest = this._deletedGenerations.entries().next().value
      if (oldest === undefined) break
      this._deletedGenerations.delete(oldest[0])
      if (oldest[1] > this._minUnknownGeneration) this._minUnknownGeneration = oldest[1]
    }
  }

  private _incarnationMismatch(entry: StoredEntry, expectedIncarnation?: number | null): boolean {
    return expectedIncarnation !== undefined && expectedIncarnation !== null && expectedIncarnation !== entry.incarnation
  }

  private _unknownGeneration(key: string): number {
    return this._deletedGenerations.get(key) ?? this._minUnknownGeneration
  }

  /** Current route generation for a chat; increases on explicit route edits, deletes, or evictions. */
  generation(id: string, buyerIdentity?: string): number {
    this._prune()
    const key = entryKey(id, buyerIdentity)
    const entry = this._entries.get(key)
    return entry ? entry.generation : this._unknownGeneration(key)
  }

  /** Current control-plane route generation; increases only on control edits, deletes, or evictions. */
  controlGeneration(id: string, buyerIdentity?: string): number {
    this._prune()
    const key = entryKey(id, buyerIdentity)
    const entry = this._entries.get(key)
    return entry ? entry.controlGeneration : this._unknownGeneration(key)
  }

  /** Unique token of the chat's current live incarnation, or null when no entry is retained. */
  incarnation(id: string, buyerIdentity?: string): number | null {
    this._prune()
    return this._entries.get(entryKey(id, buyerIdentity))?.incarnation ?? null
  }

  /** Read the chat's record, write guards, and last answered route in a single pruning lookup. */
  snapshot(
    id: string,
    buyerIdentity?: string,
    options: { refreshActivity?: boolean } = {},
  ): ConversationSnapshot {
    this._prune()
    const key = entryKey(id, buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) {
      const unknown = this._unknownGeneration(key)
      return {
        record: null,
        generation: unknown,
        controlGeneration: unknown,
        incarnation: null,
        lastAnsweredBy: null,
      }
    }
    let current = entry
    if (options.refreshActivity) {
      current = { ...entry, record: { ...entry.record, lastActiveAt: this._now() } }
      this._entries.delete(key)
      this._entries.set(key, current)
    }
    return {
      record: current.record,
      generation: current.generation,
      controlGeneration: current.controlGeneration,
      incarnation: current.incarnation,
      lastAnsweredBy: current.lastAnsweredBy,
    }
  }

  /**
   * Hold a live chat incarnation against warm-tier idle pruning while a turn is in flight.
   * Explicit removal, the 7-day idle limit, and the global cap still apply unconditionally.
   * Returns an idempotent release callback bound to this incarnation.
   */
  acquireActiveTurn(id: string, incarnation: number, buyerIdentity?: string): () => void {
    const entry = this._entries.get(entryKey(id, buyerIdentity))
    if (!entry || entry.incarnation !== incarnation) return () => {}
    this._activeTurns.set(incarnation, (this._activeTurns.get(incarnation) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const count = this._activeTurns.get(incarnation) ?? 0
      if (count <= 1) this._activeTurns.delete(incarnation)
      else this._activeTurns.set(incarnation, count - 1)
    }
  }

  /**
   * Record activity for a conversation, creating it on first sight.
   *
   * The first model that actually serves the chat becomes its pin: the
   * session default only steers chats that haven't resolved a request yet,
   * so changing the default never re-routes an existing conversation.
   *
   * When `expectedGeneration` (and optionally `expectedIncarnation`) is supplied:
   * - returns `null` if the chat was deleted, evicted, or replaced by a newer incarnation;
   * - skips filling an empty pin from `lastModel` if the chat's route changed since that generation.
   */
  touch(input: TouchInput & { expectedGeneration?: undefined; expectedIncarnation?: never }): StoredConversation
  touch(input: TouchInput & { expectedGeneration: number; expectedIncarnation?: number | null }): StoredConversation | null
  touch(input: TouchInput & {
    expectedGeneration?: number
    expectedIncarnation?: number | null
  }): StoredConversation | null {
    this._prune()
    const id = conversationId(input.tool, input.sessionKey)
    const key = entryKey(id, input.buyerIdentity)
    const existing = this._entries.get(key)
    const currentGen = existing ? existing.generation : this._unknownGeneration(key)
    const { expectedGeneration } = input
    const stale = expectedGeneration !== undefined && expectedGeneration !== currentGen
    if (existing && this._incarnationMismatch(existing, input.expectedIncarnation)) return null
    if (stale && (!existing || expectedGeneration < existing.createdGeneration)) {
      return null
    }
    const now = this._now()
    const model = stale ? null : boundedRoute(input.lastModel)
    let record: StoredConversation
    let entry: StoredEntry
    if (existing) {
      record = {
        ...existing.record,
        lastActiveAt: now,
        lastModel: model ?? existing.record.lastModel,
        pinnedModel: existing.record.pinnedModel ?? model ?? null,
      }
      entry = { ...existing, record }
    } else {
      record = {
        id,
        tool: input.tool,
        sessionKey: input.sessionKey,
        label: null,
        pinnedModel: model,
        peerSource: 'auto',
        routingSelection: null,
        lastModel: model,
        lastRouter: null,
        spentUsdc: '0',
        inputTokens: '0',
        cachedInputTokens: '0',
        outputTokens: '0',
        requestCount: 0,
        createdAt: now,
        lastActiveAt: now,
      }
      entry = {
        record,
        buyerIdentity: normalizeIdentity(input.buyerIdentity),
        lastAnsweredBy: null,
        generation: currentGen,
        controlGeneration: currentGen,
        lastPinTurnSequence: 0,
        createdGeneration: currentGen,
        incarnation: this._nextIncarnation++,
      }
    }
    if (key.length <= MAX_CONVERSATION_KEY_LENGTH) {
      this._deletedGenerations.delete(key)
      this._touchOrder(key, entry)
    }
    return record
  }

  /**
   * Add one signed spend delta to a conversation. No-ops for unknown ids or a
   * replacement incarnation — a chat pruned or deleted mid-request must not
   * attribute an older turn's spend to a different incarnation.
   *
   * A single request can produce several deltas (the buyer- and seller-driven
   * auth paths both advance the cumulative), so `countRequest` is the caller's
   * to decide: it knows which delta was the first for a given request id.
   */
  addSpend(
    id: string,
    delta: { amountUsdc: string; inputTokens: string; cachedInputTokens: string; outputTokens: string },
    countRequest = true,
    options: ConversationEntryGuard = {},
  ): void {
    const key = entryKey(id, options.buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) return
    if (this._incarnationMismatch(entry, options.expectedIncarnation)) return
    const existing = entry.record
    let amount: bigint
    let input: bigint
    let cachedInput: bigint
    let output: bigint
    try {
      amount = BigInt(delta.amountUsdc || '0')
      input = BigInt(delta.inputTokens || '0')
      cachedInput = BigInt(delta.cachedInputTokens || '0')
      output = BigInt(delta.outputTokens || '0')
    } catch {
      return
    }
    // Cached input is a subset of input, so a delta reporting only cached
    // tokens is malformed — clamp rather than let the subset exceed the whole.
    if (cachedInput > input) cachedInput = input
    if (amount <= 0n && input <= 0n && output <= 0n) return
    this._entries.set(key, {
      ...entry,
      record: {
        ...existing,
        spentUsdc: (BigInt(existing.spentUsdc) + (amount > 0n ? amount : 0n)).toString(),
        inputTokens: (BigInt(existing.inputTokens) + (input > 0n ? input : 0n)).toString(),
        cachedInputTokens: (BigInt(existing.cachedInputTokens) + (cachedInput > 0n ? cachedInput : 0n)).toString(),
        outputTokens: (BigInt(existing.outputTokens) + (output > 0n ? output : 0n)).toString(),
        requestCount: existing.requestCount + (countRequest ? 1 : 0),
      },
    })
  }

  /** Up to `MAX_LISTED_CONVERSATIONS` chats, newest-activity first (stable sort over reversed
      insertion order keeps same-millisecond ties in true recency order). */
  list(buyerIdentity?: string): StoredConversation[] {
    this._prune()
    const targetIdentity = normalizeIdentity(buyerIdentity)
    const out: StoredConversation[] = []
    for (const entry of this._entries.values()) {
      if (entry.buyerIdentity === targetIdentity) out.push(entry.record)
    }
    return out.slice(-MAX_LISTED_CONVERSATIONS).reverse().sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  }

  get(id: string, buyerIdentity?: string): StoredConversation | null {
    this._prune()
    return this._entries.get(entryKey(id, buyerIdentity))?.record ?? null
  }

  getPinnedModel(tool: string, sessionKey: string, buyerIdentity?: string): string | null {
    return this.get(conversationId(tool, sessionKey), buyerIdentity)?.pinnedModel ?? null
  }

  /** Record which routing service chose this turn's model, or null for a turn with no router. */
  setLastRouter(id: string, router: string | null, buyerIdentity?: string): void {
    const key = entryKey(id, buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry || entry.record.lastRouter === router) return
    this._entries.set(key, { ...entry, record: { ...entry.record, lastRouter: router } })
  }

  /** `pinAtRouting`: the chat's pin when the request was routed. If it has
      changed since (switched mid-flight), or `expectedGeneration` /
      `expectedControlGeneration` no longer matches, the newer pin is kept.
      A turn from an older incarnation no-ops. */
  recordRoutedModel(
    id: string,
    routedModel: string,
    options: RecordRoutedModelOptions = {},
  ): StoredConversation | null {
    const key = entryKey(id, options.buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) return null
    if (this._incarnationMismatch(entry, options.expectedIncarnation)) return null
    if (options.expectedGeneration !== undefined && options.expectedGeneration < entry.createdGeneration) return null
    const staleGeneration = (options.expectedGeneration !== undefined && options.expectedGeneration !== entry.generation)
      || (options.expectedControlGeneration !== undefined && options.expectedControlGeneration !== entry.controlGeneration)
    const existing = entry.record
    const bounded = boundedRoute(routedModel)
    const keepPin = !bounded
      || Boolean(existing.peerSource === 'user' && existing.pinnedModel)
      || (options.pinAtRouting !== undefined && existing.pinnedModel !== options.pinAtRouting)
      || staleGeneration
    const record: StoredConversation = {
      ...existing,
      pinnedModel: keepPin ? existing.pinnedModel : bounded,
      lastModel: bounded ?? existing.lastModel,
      lastActiveAt: this._now(),
    }
    this._touchOrder(key, { ...entry, record })
    return record
  }

  /** Remembers the route whose whole answer the buyer last finished writing to the client.
      No-ops for unknown ids, stale generations, or an older chat incarnation. */
  recordAnswer(id: string, route: string, options: ConversationWriteGuard = {}): void {
    const key = entryKey(id, options.buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) return
    if (this._incarnationMismatch(entry, options.expectedIncarnation)) return
    if (options.expectedGeneration !== undefined && options.expectedGeneration !== entry.generation) return
    if (options.expectedControlGeneration !== undefined && options.expectedControlGeneration !== entry.controlGeneration) return
    const bounded = boundedRoute(route)
    if (!bounded) return
    const record = { ...entry.record, lastActiveAt: this._now() }
    this._touchOrder(key, { ...entry, record, lastAnsweredBy: bounded })
  }

  /** The route that last answered the chat while this buyer ran, or null. */
  lastAnsweredBy(id: string, buyerIdentity?: string): string | null {
    this._prune()
    return this._entries.get(entryKey(id, buyerIdentity))?.lastAnsweredBy ?? null
  }

  setLabel(id: string, label: string | null, buyerIdentity?: string): StoredConversation | null {
    this._prune()
    const key = entryKey(id, buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) return null
    const clean = label?.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS) || null
    const record = { ...entry.record, label: clean }
    this._entries.set(key, { ...entry, record })
    return record
  }

  setPinnedModel(
    id: string,
    pinnedModel: string | null,
    peerSource: 'auto' | 'user' = 'auto',
    options: SetPinnedModelOptions = {},
  ): StoredConversation | null {
    this._prune()
    const key = entryKey(id, options.buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) return null
    if (this._incarnationMismatch(entry, options.expectedIncarnation)) return null
    if (options.expectedControlGeneration !== undefined && options.expectedControlGeneration !== entry.controlGeneration) {
      return null
    }
    if (options.turnSequence !== undefined && options.turnSequence <= entry.lastPinTurnSequence) {
      return null
    }
    const existing = entry.record
    if (pinnedModel && pinnedModel.length > MAX_ROUTE_LENGTH) return existing
    const nextPin = pinnedModel || null
    // A cleared pin has no peer to attribute, so the source resets with it.
    const nextSource: 'auto' | 'user' = nextPin ? peerSource : 'auto'
    const nextSelection = nextPin && nextSource === 'user' ? null : existing.routingSelection
    if (nextPin !== null
      && existing.pinnedModel === nextPin
      && existing.peerSource === nextSource
      && existing.routingSelection === nextSelection
      && (nextSource === 'user' || entry.lastAnsweredBy === null || entry.lastAnsweredBy === nextPin)) {
      if (options.turnSequence !== undefined) {
        this._entries.set(key, { ...entry, lastPinTurnSequence: options.turnSequence })
        return existing
      }
      return this._reaffirmControlRoute(key, entry)
    }
    const record: StoredConversation = {
      ...existing,
      pinnedModel: nextPin,
      peerSource: nextSource,
      routingSelection: nextSelection,
    }
    return this._commitRouteEdit(key, entry, record, options.turnSequence)
  }

  setRoutingSelection(
    id: string,
    selection: ConversationRouterSelection | null,
    options: ConversationEntryGuard = {},
  ): StoredConversation | null {
    if (selection !== null && (!isRoutingSelection(selection) || selection.kind !== 'router' || !selection.service)) {
      throw new Error('Conversation routing requires a router and an exact routing-service target')
    }
    this._prune()
    const key = entryKey(id, options.buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) return null
    if (this._incarnationMismatch(entry, options.expectedIncarnation)) return null
    const existing = entry.record
    if (existing.pinnedModel === null
      && existing.peerSource === 'auto'
      && entry.lastAnsweredBy === null
      && JSON.stringify(existing.routingSelection) === JSON.stringify(selection)) {
      return this._reaffirmControlRoute(key, entry)
    }
    const record: StoredConversation = {
      ...existing,
      routingSelection: structuredClone(selection),
      pinnedModel: null,
      peerSource: 'auto',
    }
    return this._commitRouteEdit(key, entry, record)
  }

  remove(id: string, buyerIdentity?: string): boolean {
    this._prune()
    return this._deleteEntry(entryKey(id, buyerIdentity))
  }
}
