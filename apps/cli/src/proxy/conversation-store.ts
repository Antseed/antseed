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

/**
 * Opaque turn handle issued by `beginTurn()` for one arriving request.
 *
 * Callers inspect `record` and `lastAnsweredBy` for routing decisions and pass
 * the handle back to turn-scoped writes so route-versioning and lifecycle
 * guards stay internal to `ConversationStore`.
 */
export interface ConversationTurn {
  readonly id: string
  readonly buyerIdentity: string | undefined
  readonly record: StoredConversation | null
  readonly lastAnsweredBy: string | null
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

type SpendDelta = {
  amountUsdc: string
  inputTokens: string
  cachedInputTokens: string
  outputTokens: string
}

type TouchInput = {
  tool: string
  sessionKey: string
  lastModel?: string | null
  buyerIdentity?: string
}

type ControlWriteOptions = {
  buyerIdentity?: string
  /** When set, the write succeeds only if the entry still belongs to the same chat lifetime. */
  expectedTurn?: ConversationTurn
}

type TurnState = {
  readonly key: string
  readonly buyerIdentity: string | undefined
  generation: number
  readonly controlGeneration: number
  /** `createdGeneration` of the live entry this turn belongs to, or null if unknown at arrival. */
  entryCreation: number | null
  readonly turnSequence: number
}

type StoredEntry = {
  record: StoredConversation
  readonly buyerIdentity: string | undefined
  /** The route (`<peerId>@<service>`) whose whole answer the buyer last finished writing to the client. */
  lastAnsweredBy: string | null
  /** Current route generation for this live entry; bumped on explicit pin or router edits. */
  generation: number
  /** Control-plane route generation; bumped on control edits and control reaffirmations. */
  controlGeneration: number
  /** Arrival sequence of the latest request-driven explicit pin on this entry. */
  lastPinTurnSequence: number
  /** Strictly increasing per-key lifetime marker; turns from an earlier generation belong to a deleted chat. */
  readonly createdGeneration: number
  /** In-flight turns holding a warm-tier retention lease on this entry. */
  activeTurns: number
}

export class ConversationStore {
  /** By encoded `(buyerIdentity, id)` key, oldest activity first. */
  private readonly _entries = new Map<string, StoredEntry>()
  /** Live entry count per normalized buyer identity ('' for default), for per-identity listed vs overflow pruning. */
  private readonly _countByIdentity = new Map<string, number>()
  /** Tombstone generations for deleted or evicted chats so older turns cannot resurrect or overwrite them. */
  private readonly _deletedGenerations = new Map<string, number>()
  /** Internal concurrency state for opaque `ConversationTurn` tokens issued by this store. */
  private readonly _turnStates = new WeakMap<ConversationTurn, TurnState>()
  /** Floor generation for unknown keys once tombstone history has overflowed MAX_CONVERSATIONS. */
  private _minUnknownGeneration = 0
  private _nextGeneration = 1
  private _nextTurnSequence = 0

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
    const idKey = entry.buyerIdentity ?? ''
    const nextCount = (this._countByIdentity.get(idKey) ?? 1) - 1
    if (nextCount <= 0) this._countByIdentity.delete(idKey)
    else this._countByIdentity.set(idKey, nextCount)
    this._recordDeletedGeneration(key, this._nextGeneration++)
    return true
  }

  /* The map's insertion order tracks recency (activity re-inserts at the end),
     so ties on lastActiveAt still evict oldest-first. Listed vs overflow status
     is decided per buyer identity (newest 50 per identity, independent of active
     turn leases on older overflow chats), under the global 10,000 cap. */
  private _prune(): void {
    const now = this._now()
    const idleCutoff = now - MAX_IDLE_MS
    const warmCutoff = now - WARM_RETENTION_MS
    let keptByIdentity: Map<string, number> | null = null
    for (const [key, entry] of this._entries) {
      const { lastActiveAt } = entry.record
      if (this._entries.size > MAX_CONVERSATIONS || lastActiveAt <= idleCutoff) {
        this._deleteEntry(key)
        continue
      }
      if (lastActiveAt > warmCutoff) break

      const idKey = entry.buyerIdentity ?? ''
      const total = this._countByIdentity.get(idKey) ?? 0
      const kept = keptByIdentity?.get(idKey) ?? 0
      if (total - kept > MAX_LISTED_CONVERSATIONS && entry.activeTurns === 0) {
        this._deleteEntry(key)
        continue
      }
      keptByIdentity ??= new Map()
      keptByIdentity.set(idKey, kept + 1)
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
  ): { record: StoredConversation; generation: number } {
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
    return { record, generation: nextGeneration }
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

  private _unknownGeneration(key: string): number {
    return this._deletedGenerations.get(key) ?? this._minUnknownGeneration
  }

  private _controlTurnMismatch(entry: StoredEntry, expectedTurn?: ConversationTurn): boolean {
    if (!expectedTurn) return false
    const state = this._turnStates.get(expectedTurn)
    if (!state || state.entryCreation === null) return true
    return entry.createdGeneration !== state.entryCreation
  }

  private _resolveTurnEntry(turn: ConversationTurn): { state: TurnState; entry: StoredEntry } | null {
    const state = this._turnStates.get(turn)
    if (!state || state.entryCreation === null) return null
    const entry = this._entries.get(state.key)
    if (!entry || entry.createdGeneration !== state.entryCreation) return null
    return { state, entry }
  }

  private _routeGenerationsMatch(entry: StoredEntry, state: TurnState): boolean {
    return state.generation === entry.generation && state.controlGeneration === entry.controlGeneration
  }

  private _touchEntry(
    key: string,
    id: string,
    input: TouchInput,
    turnState?: TurnState,
  ): StoredEntry | null {
    this._prune()
    const existing = this._entries.get(key)
    const currentGen = existing ? existing.generation : this._unknownGeneration(key)
    const stale = turnState !== undefined && (existing
      ? !this._routeGenerationsMatch(existing, turnState)
      : turnState.generation !== currentGen)
    if (turnState) {
      if (existing && turnState.entryCreation !== null && existing.createdGeneration !== turnState.entryCreation) return null
      if (stale && (!existing || turnState.generation < existing.createdGeneration)) {
        return null
      }
    }
    const now = this._now()
    const model = stale ? null : boundedRoute(input.lastModel)
    let entry: StoredEntry
    if (existing) {
      const record: StoredConversation = {
        ...existing.record,
        lastActiveAt: now,
        lastModel: model ?? existing.record.lastModel,
        pinnedModel: existing.record.pinnedModel ?? model ?? null,
      }
      entry = { ...existing, record }
    } else {
      const record: StoredConversation = {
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
        activeTurns: 0,
      }
    }
    if (key.length <= MAX_CONVERSATION_KEY_LENGTH) {
      this._deletedGenerations.delete(key)
      this._touchOrder(key, entry)
      if (turnState && turnState.entryCreation === null) {
        turnState.entryCreation = entry.createdGeneration
      }
    }
    return entry
  }

  private _applySpend(key: string, entry: StoredEntry, delta: SpendDelta, countRequest: boolean): void {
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

  private _recordRouted(
    key: string,
    entry: StoredEntry,
    routedModel: string,
    pinAtRouting: string | null | undefined,
    staleGeneration: boolean,
  ): StoredConversation {
    const existing = entry.record
    const bounded = boundedRoute(routedModel)
    const keepPin = !bounded
      || Boolean(existing.peerSource === 'user' && existing.pinnedModel)
      || (pinAtRouting !== undefined && existing.pinnedModel !== pinAtRouting)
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

  /**
   * Begin tracking one arriving turn in a single pruning lookup.
   * Returns an opaque `ConversationTurn` carrying the chat's current route and
   * last answered route, with all concurrency guards kept internal.
   */
  beginTurn(
    id: string,
    buyerIdentity?: string,
    options: { refreshActivity?: boolean } = {},
  ): ConversationTurn {
    this._prune()
    const normalizedIdentity = normalizeIdentity(buyerIdentity)
    const key = entryKey(id, normalizedIdentity)
    const entry = this._entries.get(key)
    const turnSequence = ++this._nextTurnSequence
    if (!entry) {
      const unknown = this._unknownGeneration(key)
      const turn: ConversationTurn = {
        id,
        buyerIdentity: normalizedIdentity,
        record: null,
        lastAnsweredBy: null,
      }
      this._turnStates.set(turn, {
        key,
        buyerIdentity: normalizedIdentity,
        generation: unknown,
        controlGeneration: unknown,
        entryCreation: null,
        turnSequence,
      })
      return turn
    }
    let current = entry
    if (options.refreshActivity) {
      current = { ...entry, record: { ...entry.record, lastActiveAt: this._now() } }
      this._entries.delete(key)
      this._entries.set(key, current)
    }
    const turn: ConversationTurn = {
      id,
      buyerIdentity: normalizedIdentity,
      record: current.record,
      lastAnsweredBy: current.lastAnsweredBy,
    }
    this._turnStates.set(turn, {
      key,
      buyerIdentity: normalizedIdentity,
      generation: current.generation,
      controlGeneration: current.controlGeneration,
      entryCreation: current.createdGeneration,
      turnSequence,
    })
    return turn
  }

  /**
   * Record activity for a turn, creating the chat on first sight.
   * Returns null if the chat was deleted, evicted, or replaced since `beginTurn()`.
   */
  touchTurn(
    turn: ConversationTurn,
    input: { tool: string; sessionKey: string; lastModel?: string | null },
  ): StoredConversation | null {
    const state = this._turnStates.get(turn)
    if (!state) return null
    const id = conversationId(input.tool, input.sessionKey)
    if (id !== turn.id) return null
    return this._touchEntry(state.key, id, { ...input, buyerIdentity: state.buyerIdentity }, state)?.record ?? null
  }

  /**
   * Apply a request-driven explicit `'user'` pin under the turn's ordering and control guards.
   * Advances the turn's internal generation on success so its own completion writes remain valid.
   */
  setTurnPinnedModel(turn: ConversationTurn, pinnedModel: string): StoredConversation | null {
    this._prune()
    const resolved = this._resolveTurnEntry(turn)
    if (!resolved) return null
    const { state, entry } = resolved
    if (state.controlGeneration !== entry.controlGeneration) return null
    if (state.turnSequence <= entry.lastPinTurnSequence) return null
    const existing = entry.record
    if (pinnedModel.length > MAX_ROUTE_LENGTH) return existing
    const nextPin = pinnedModel || null
    const nextSource: 'auto' | 'user' = nextPin ? 'user' : 'auto'
    const nextSelection = nextPin ? null : existing.routingSelection
    if (nextPin !== null
      && existing.pinnedModel === nextPin
      && existing.peerSource === nextSource
      && existing.routingSelection === nextSelection) {
      this._entries.set(state.key, { ...entry, lastPinTurnSequence: state.turnSequence })
      state.generation = entry.generation
      return existing
    }
    const record: StoredConversation = {
      ...existing,
      pinnedModel: nextPin,
      peerSource: nextSource,
      routingSelection: nextSelection,
    }
    const committed = this._commitRouteEdit(state.key, entry, record, state.turnSequence)
    state.generation = committed.generation
    return committed.record
  }

  /** Record which routing service chose this turn's model, ignoring stale or replaced turns. */
  setTurnLastRouter(turn: ConversationTurn, router: string | null): void {
    const resolved = this._resolveTurnEntry(turn)
    if (!resolved) return
    const { state, entry } = resolved
    if (entry.record.lastRouter === router) return
    if (!this._routeGenerationsMatch(entry, state)) return
    this._entries.set(state.key, { ...entry, record: { ...entry.record, lastRouter: router } })
  }

  /** Record the route that served this turn, preserving newer pins if the route changed mid-flight. */
  recordTurnRoutedModel(
    turn: ConversationTurn,
    routedModel: string,
    pinAtRouting?: string | null,
  ): StoredConversation | null {
    const resolved = this._resolveTurnEntry(turn)
    if (!resolved) return null
    const { state, entry } = resolved
    return this._recordRouted(state.key, entry, routedModel, pinAtRouting, !this._routeGenerationsMatch(entry, state))
  }

  /** Remember the route whose whole answer this turn finished writing, if the turn is still current. */
  recordTurnAnswer(turn: ConversationTurn, route: string): void {
    const resolved = this._resolveTurnEntry(turn)
    if (!resolved) return
    const { state, entry } = resolved
    if (!this._routeGenerationsMatch(entry, state)) return
    const bounded = boundedRoute(route)
    if (!bounded) return
    const record = { ...entry.record, lastActiveAt: this._now() }
    this._touchOrder(state.key, { ...entry, record, lastAnsweredBy: bounded })
  }

  /** Attribute a signed spend delta to this turn's chat lifetime; no-ops if deleted or replaced. */
  addTurnSpend(turn: ConversationTurn, delta: SpendDelta, countRequest = true): void {
    const resolved = this._resolveTurnEntry(turn)
    if (!resolved) return
    this._applySpend(resolved.state.key, resolved.entry, delta, countRequest)
  }

  /**
   * Hold this turn's live chat against warm-tier idle pruning while in flight.
   * Explicit removal, the 7-day idle limit, and the global cap still apply unconditionally.
   * Returns an idempotent release callback bound to this chat lifetime.
   */
  acquireTurnLease(turn: ConversationTurn): () => void {
    const resolved = this._resolveTurnEntry(turn)
    if (!resolved) return () => {}
    const { state, entry } = resolved
    const expectedCreation = entry.createdGeneration
    this._entries.set(state.key, { ...entry, activeTurns: entry.activeTurns + 1 })
    let released = false
    return () => {
      if (released) return
      released = true
      const current = this._entries.get(state.key)
      if (!current || current.createdGeneration !== expectedCreation) return
      this._entries.set(state.key, { ...current, activeTurns: Math.max(0, current.activeTurns - 1) })
    }
  }

  /**
   * Record activity for a conversation, creating it on first sight.
   *
   * The first model that actually serves the chat becomes its pin: the
   * session default only steers chats that haven't resolved a request yet,
   * so changing the default never re-routes an existing conversation.
   */
  touch(input: TouchInput): StoredConversation {
    const id = conversationId(input.tool, input.sessionKey)
    const key = entryKey(id, input.buyerIdentity)
    return this._touchEntry(key, id, input)!.record
  }

  /**
   * Add one signed spend delta to a conversation. No-ops for unknown ids.
   *
   * A single request can produce several deltas (the buyer- and seller-driven
   * auth paths both advance the cumulative), so `countRequest` is the caller's
   * to decide: it knows which delta was the first for a given request id.
   */
  addSpend(
    id: string,
    delta: SpendDelta,
    countRequest = true,
    buyerIdentity?: string,
  ): void {
    const key = entryKey(id, buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) return
    this._applySpend(key, entry, delta, countRequest)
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

  /** Record which routing service chose the latest turn's model, or null for a direct turn. */
  setLastRouter(id: string, router: string | null, buyerIdentity?: string): void {
    const key = entryKey(id, buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry || entry.record.lastRouter === router) return
    this._entries.set(key, { ...entry, record: { ...entry.record, lastRouter: router } })
  }

  /** `pinAtRouting`: the chat's pin when the request was routed. If it has changed since, the newer pin is kept. */
  recordRoutedModel(
    id: string,
    routedModel: string,
    options: { pinAtRouting?: string | null; buyerIdentity?: string } = {},
  ): StoredConversation | null {
    const key = entryKey(id, options.buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) return null
    return this._recordRouted(key, entry, routedModel, options.pinAtRouting, false)
  }

  /** Remembers the route whose whole answer the buyer last finished writing to the client. */
  recordAnswer(id: string, route: string, buyerIdentity?: string): void {
    const key = entryKey(id, buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) return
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

  setLabel(id: string, label: string | null, options: ControlWriteOptions = {}): StoredConversation | null {
    this._prune()
    const key = entryKey(id, options.buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) return null
    if (this._controlTurnMismatch(entry, options.expectedTurn)) return null
    const clean = label?.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS) || null
    const record = { ...entry.record, label: clean }
    this._entries.set(key, { ...entry, record })
    return record
  }

  setPinnedModel(
    id: string,
    pinnedModel: string | null,
    peerSource: 'auto' | 'user' = 'auto',
    options: ControlWriteOptions = {},
  ): StoredConversation | null {
    this._prune()
    const key = entryKey(id, options.buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) return null
    if (this._controlTurnMismatch(entry, options.expectedTurn)) return null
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
      return this._reaffirmControlRoute(key, entry)
    }
    const record: StoredConversation = {
      ...existing,
      pinnedModel: nextPin,
      peerSource: nextSource,
      routingSelection: nextSelection,
    }
    return this._commitRouteEdit(key, entry, record).record
  }

  setRoutingSelection(
    id: string,
    selection: ConversationRouterSelection | null,
    options: ControlWriteOptions = {},
  ): StoredConversation | null {
    if (selection !== null && (!isRoutingSelection(selection) || selection.kind !== 'router' || !selection.service)) {
      throw new Error('Conversation routing requires a router and an exact routing-service target')
    }
    this._prune()
    const key = entryKey(id, options.buyerIdentity)
    const entry = this._entries.get(key)
    if (!entry) return null
    if (this._controlTurnMismatch(entry, options.expectedTurn)) return null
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
    return this._commitRouteEdit(key, entry, record).record
  }

  remove(id: string, buyerIdentity?: string): boolean {
    this._prune()
    return this._deleteEntry(entryKey(id, buyerIdentity))
  }
}
