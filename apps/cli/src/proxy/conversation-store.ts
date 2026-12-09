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
  readonly record: StoredConversation | null
  readonly lastAnsweredBy: string | null
}

/** What older versions kept in the buyer data dir: the store, and the temp file of its writes. */
const LEGACY_FILES = ['conversations.json', 'conversations.json.tmp']
/** Conversations returned by `list()`. */
export const MAX_LISTED_CONVERSATIONS = 50
/** Active conversations retained in memory (newest `MAX_LISTED_CONVERSATIONS` are returned by `list()`). */
export const MAX_CONVERSATIONS = 10_000
/** Conversations idle longer than this are pruned. */
export const MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000
/** A chat whose id is longer than this is not stored. */
export const MAX_CONVERSATION_KEY_LENGTH = 1_024
/** Longer route strings (`<peerId>@<service>`) are not kept in memory. */
export const MAX_ROUTE_LENGTH = 512
const MAX_LABEL_CHARS = 120

function boundedRoute(value: string | null | undefined): string | null {
  if (!value || value.length > MAX_ROUTE_LENGTH) return null
  return value
}

export function conversationId(tool: string, sessionKey: string): string {
  return `${tool}:${sessionKey}`
}

type ModelPinFields = Pick<StoredConversation, 'pinnedModel' | 'peerSource' | 'routingSelection'>

function modelPinFields(
  existing: StoredConversation,
  value: string | null,
  source: StoredConversation['peerSource'],
): ModelPinFields {
  const pinnedModel = value || null
  // A cleared pin has no peer to attribute, so the source resets with it.
  const peerSource: StoredConversation['peerSource'] = pinnedModel ? source : 'auto'
  return {
    pinnedModel,
    peerSource,
    routingSelection: pinnedModel && peerSource === 'user' ? null : existing.routingSelection,
  }
}

function isSameNonEmptyPin(current: ModelPinFields, next: ModelPinFields): boolean {
  return next.pinnedModel !== null
    && current.pinnedModel === next.pinnedModel
    && current.peerSource === next.peerSource
    && current.routingSelection === next.routingSelection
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
}

type ControlWriteOptions = {
  /** When set, the write succeeds only if the entry still belongs to the same chat lifetime. */
  expectedTurn?: ConversationTurn
}

type TurnState = {
  readonly id: string
  generation: number
  controlGeneration: number
  /** `createdGeneration` of the live entry this turn belongs to, or null if unknown at arrival. */
  entryCreation: number | null
  readonly turnSequence: number
}

type StoredEntry = {
  record: StoredConversation
  /** The route (`<peerId>@<service>`) whose whole answer the buyer last finished writing to the client. */
  lastAnsweredBy: string | null
  /** Current route generation for this live entry; bumped on explicit pin or router edits. */
  generation: number
  /** Control-plane route generation; bumped on control edits and control reaffirmations. */
  controlGeneration: number
  /** Arrival sequence of the latest request-driven explicit pin on this entry. */
  lastPinTurnSequence: number
  /** Strictly increasing per-id lifetime marker; turns from an earlier generation belong to a deleted chat. */
  readonly createdGeneration: number
}

export class ConversationStore {
  /** By conversation id, oldest activity first. */
  private readonly _entries = new Map<string, StoredEntry>()
  /** Tombstone generations for deleted or evicted chats so older turns cannot resurrect or overwrite them. */
  private readonly _deletedGenerations = new Map<string, number>()
  /** Internal concurrency state for opaque `ConversationTurn` tokens issued by this store. */
  private readonly _turnStates = new WeakMap<ConversationTurn, TurnState>()
  /** Floor generation for unknown ids once tombstone history has overflowed MAX_CONVERSATIONS. */
  private _minUnknownGeneration = 0
  private _nextGeneration = 1
  private _nextTurnSequence = 0
  /** Highest activity timestamp seen; if wall clock steps backward, `_prune()` scans past newer entries. */
  private _maxRecordedActivityAt = -Infinity
  private _timestampsOrdered = true

  constructor(private readonly _now: () => number = () => Date.now()) {}

  /** How many chats are currently retained in memory. */
  get size(): number {
    this._prune()
    return this._entries.size
  }

  private _noteActivityTimestamp(now: number): void {
    if (now < this._maxRecordedActivityAt) this._timestampsOrdered = false
    else this._maxRecordedActivityAt = now
  }

  private _deleteEntry(id: string): boolean {
    if (!this._entries.delete(id)) return false
    this._recordDeletedGeneration(id, this._nextGeneration++)
    return true
  }

  /* The map's insertion order tracks recency (activity re-inserts at the end),
     so ties on lastActiveAt still evict oldest-first. When timestamps stay
     monotonic, pruning stops at the first unexpired entry; after a backward
     wall-clock step it scans through until order is restored. */
  private _prune(): void {
    const idleCutoff = this._now() - MAX_IDLE_MS
    let prevActiveAt = -Infinity
    let stillOrdered = true
    for (const [id, entry] of this._entries) {
      const { lastActiveAt } = entry.record
      if (this._entries.size > MAX_CONVERSATIONS || lastActiveAt <= idleCutoff) {
        this._deleteEntry(id)
        continue
      }
      if (this._timestampsOrdered) break
      if (lastActiveAt < prevActiveAt) stillOrdered = false
      prevActiveAt = lastActiveAt
    }
    if (!this._timestampsOrdered && stillOrdered) {
      this._timestampsOrdered = true
      this._maxRecordedActivityAt = prevActiveAt
    }
  }

  private _moveToMostRecent(id: string, entry: StoredEntry): void {
    this._noteActivityTimestamp(entry.record.lastActiveAt)
    this._entries.delete(id)
    this._entries.set(id, entry)
  }

  private _touchOrder(id: string, entry: StoredEntry): void {
    this._moveToMostRecent(id, entry)
    this._prune()
  }

  private _commitRouteEdit(
    id: string,
    entry: StoredEntry,
    record: StoredConversation,
    edit: { kind: 'control' } | { kind: 'turn'; pinSequence: number },
  ): { record: StoredConversation; generation: number } {
    const nextGeneration = this._nextGeneration++
    // Route edits are not chat activity; keep this entry in place.
    this._entries.set(id, {
      ...entry,
      record,
      lastAnsweredBy: null,
      generation: nextGeneration,
      controlGeneration: edit.kind === 'control' ? nextGeneration : entry.controlGeneration,
      lastPinTurnSequence: edit.kind === 'control' ? 0 : edit.pinSequence,
    })
    return { record, generation: nextGeneration }
  }

  private _reaffirmControlRoute(id: string, entry: StoredEntry): StoredConversation {
    // Control-plane reaffirmation fences older pending pin and route writes without wiping lastAnsweredBy or generation.
    this._entries.set(id, {
      ...entry,
      controlGeneration: this._nextGeneration++,
      lastPinTurnSequence: 0,
    })
    return entry.record
  }

  private _recordDeletedGeneration(id: string, generation: number): void {
    this._deletedGenerations.delete(id)
    this._deletedGenerations.set(id, generation)
    while (this._deletedGenerations.size > MAX_CONVERSATIONS) {
      const oldest = this._deletedGenerations.entries().next().value
      if (oldest === undefined) break
      this._deletedGenerations.delete(oldest[0])
      if (oldest[1] > this._minUnknownGeneration) this._minUnknownGeneration = oldest[1]
    }
  }

  private _unknownGeneration(id: string): number {
    return this._deletedGenerations.get(id) ?? this._minUnknownGeneration
  }

  private _controlTurnMismatch(entry: StoredEntry, expectedTurn?: ConversationTurn): boolean {
    if (!expectedTurn) return false
    const state = this._turnStates.get(expectedTurn)
    if (!state || state.entryCreation === null) return true
    return entry.createdGeneration !== state.entryCreation
  }

  private _resolveControlEntry(id: string, options: ControlWriteOptions): StoredEntry | null {
    this._prune()
    const entry = this._entries.get(id)
    if (!entry) return null
    if (this._controlTurnMismatch(entry, options.expectedTurn)) return null
    return entry
  }

  private _resolveTurnEntry(turn: ConversationTurn): { state: TurnState; entry: StoredEntry } | null {
    const state = this._turnStates.get(turn)
    if (!state || state.entryCreation === null) return null
    const entry = this._entries.get(state.id)
    if (!entry || entry.createdGeneration !== state.entryCreation) return null
    return { state, entry }
  }

  private _routeGenerationsMatch(entry: StoredEntry, state: TurnState): boolean {
    return state.generation === entry.generation && state.controlGeneration === entry.controlGeneration
  }

  private _touchEntry(id: string, input: TouchInput, turnState?: TurnState): StoredEntry | null {
    this._prune()
    const existing = this._entries.get(id)
    const currentGen = existing ? existing.generation : this._unknownGeneration(id)
    let modelInput = input.lastModel
    if (turnState) {
      if (!existing) {
        // For an unseen ID, `turnState.generation` is the arrival deletion watermark; reject only if
        // this ID was deleted (or tombstone history rolled past that watermark) after arrival.
        if (currentGen > turnState.generation) return null
      } else if (turnState.entryCreation !== null) {
        if (existing.createdGeneration !== turnState.entryCreation) return null
        if (!this._routeGenerationsMatch(existing, turnState)) {
          modelInput = null // Same chat lifetime: refresh activity, but do not update the model.
        }
      } else {
        // Unseen at arrival, now created by a sibling turn: reject if it was deleted/recreated after arrival.
        if (existing.createdGeneration > turnState.generation) return null
        if (existing.generation > turnState.generation || existing.controlGeneration > turnState.controlGeneration) {
          modelInput = null
        }
      }
    }
    const now = this._now()
    const model = boundedRoute(modelInput)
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
        lastAnsweredBy: null,
        generation: currentGen,
        controlGeneration: currentGen,
        lastPinTurnSequence: 0,
        createdGeneration: currentGen,
      }
    }
    if (id.length <= MAX_CONVERSATION_KEY_LENGTH) {
      this._deletedGenerations.delete(id)
      this._touchOrder(id, entry)
      if (turnState && turnState.entryCreation === null) {
        turnState.entryCreation = entry.createdGeneration
        // Bind the unseen turn to the created/joined entry's generations unless a route edit already occurred after arrival.
        if (entry.generation <= turnState.generation) turnState.generation = entry.generation
        if (entry.controlGeneration <= turnState.controlGeneration) turnState.controlGeneration = entry.controlGeneration
      }
    }
    return entry
  }

  private _applySpend(id: string, entry: StoredEntry, delta: SpendDelta, countRequest: boolean): void {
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
    this._entries.set(id, {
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

  /**
   * Begin tracking one arriving turn in a single pruning lookup.
   * Returns an opaque `ConversationTurn` carrying the chat's current route and
   * last answered route, with all concurrency guards kept internal.
   */
  beginTurn(id: string, options: { refreshActivity?: boolean } = {}): ConversationTurn {
    this._prune()
    let current = this._entries.get(id)
    if (current && options.refreshActivity) {
      current = { ...current, record: { ...current.record, lastActiveAt: this._now() } }
      this._moveToMostRecent(id, current)
    }
    // For unseen IDs, capture the latest generation issued before arrival so unrelated rollover of older
    // tombstones cannot invalidate this turn while still fencing deletions made after arrival.
    const arrivalWatermark = this._nextGeneration - 1
    const turn: ConversationTurn = {
      id,
      record: current?.record ?? null,
      lastAnsweredBy: current?.lastAnsweredBy ?? null,
    }
    this._turnStates.set(turn, {
      id,
      generation: current ? current.generation : arrivalWatermark,
      controlGeneration: current ? current.controlGeneration : arrivalWatermark,
      entryCreation: current?.createdGeneration ?? null,
      turnSequence: ++this._nextTurnSequence,
    })
    return turn
  }

  /**
   * Record activity for a turn, creating the chat on first sight.
   * Returns null if the chat ID exceeds `MAX_CONVERSATION_KEY_LENGTH`, or if the
   * chat was deleted, evicted, or replaced since `beginTurn()`.
   */
  touchTurn(turn: ConversationTurn, input: TouchInput): StoredConversation | null {
    const state = this._turnStates.get(turn)
    if (!state) return null
    const id = conversationId(input.tool, input.sessionKey)
    if (id !== state.id || id.length > MAX_CONVERSATION_KEY_LENGTH) return null
    return this._touchEntry(state.id, input, state)?.record ?? null
  }

  /**
   * Apply a request-driven `'user'` pin under the turn's ordering and control guards.
   * When `explicit` is false (an alias or system-routed turn initializing an unpinned chat from a
   * peer-pinned default route), the pin does not advance `lastPinTurnSequence`, so an earlier
   * explicit seller selection waiting in preflight still wins.
   * Advances the turn's internal generation on success so its own completion writes remain valid.
   */
  setTurnPinnedModel(
    turn: ConversationTurn,
    pinnedModel: string,
    options: { explicit?: boolean } = {},
  ): StoredConversation | null {
    this._prune()
    const resolved = this._resolveTurnEntry(turn)
    if (!resolved) return null
    const { state, entry } = resolved
    const explicit = options.explicit !== false
    if (state.controlGeneration !== entry.controlGeneration) return null
    if (explicit) {
      if (state.turnSequence <= entry.lastPinTurnSequence) return null
    } else if (!this._routeGenerationsMatch(entry, state) || entry.record.peerSource === 'user' || entry.lastPinTurnSequence > 0) {
      return null
    }
    const existing = entry.record
    if (pinnedModel.length > MAX_ROUTE_LENGTH) return existing
    const next = modelPinFields(existing, pinnedModel, 'user')
    if (isSameNonEmptyPin(existing, next)) {
      if (explicit) {
        this._entries.set(state.id, { ...entry, lastPinTurnSequence: state.turnSequence })
      }
      state.generation = entry.generation
      return existing
    }
    const committed = this._commitRouteEdit(state.id, entry, { ...existing, ...next }, {
      kind: 'turn',
      pinSequence: explicit ? state.turnSequence : entry.lastPinTurnSequence,
    })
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
    this._entries.set(state.id, { ...entry, record: { ...entry.record, lastRouter: router } })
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
    const existing = entry.record
    const bounded = boundedRoute(routedModel)
    const keepPin = !bounded
      || Boolean(existing.peerSource === 'user' && existing.pinnedModel)
      || (pinAtRouting !== undefined && existing.pinnedModel !== pinAtRouting)
      || !this._routeGenerationsMatch(entry, state)
    const record: StoredConversation = {
      ...existing,
      pinnedModel: keepPin ? existing.pinnedModel : bounded,
      lastModel: bounded ?? existing.lastModel,
      lastActiveAt: this._now(),
    }
    this._touchOrder(state.id, { ...entry, record })
    return record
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
    this._touchOrder(state.id, { ...entry, record, lastAnsweredBy: bounded })
  }

  /** Attribute a signed spend delta to this turn's chat lifetime; no-ops if deleted or replaced. */
  addTurnSpend(turn: ConversationTurn, delta: SpendDelta, countRequest = true): void {
    const resolved = this._resolveTurnEntry(turn)
    if (!resolved) return
    this._applySpend(resolved.state.id, resolved.entry, delta, countRequest)
  }

  /**
   * Record activity for a conversation, creating it on first sight.
   *
   * The first model that actually serves the chat becomes its pin: the
   * session default only steers chats that haven't resolved a request yet,
   * so changing the default never re-routes an existing conversation.
   */
  touch(input: TouchInput): StoredConversation {
    return this._touchEntry(conversationId(input.tool, input.sessionKey), input)!.record
  }

  /** Up to `MAX_LISTED_CONVERSATIONS` chats, newest-activity first (stable sort over reversed
      insertion order keeps same-millisecond ties in true recency order). */
  list(): StoredConversation[] {
    this._prune()
    let skip = Math.max(0, this._entries.size - MAX_LISTED_CONVERSATIONS)
    const out: StoredConversation[] = []
    for (const entry of this._entries.values()) {
      if (skip > 0) {
        skip -= 1
        continue
      }
      out.push(entry.record)
    }
    return out.reverse().sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  }

  get(id: string): StoredConversation | null {
    this._prune()
    return this._entries.get(id)?.record ?? null
  }

  getPinnedModel(tool: string, sessionKey: string): string | null {
    return this.get(conversationId(tool, sessionKey))?.pinnedModel ?? null
  }

  /** The route that last answered the chat while this buyer ran, or null. */
  lastAnsweredBy(id: string): string | null {
    this._prune()
    return this._entries.get(id)?.lastAnsweredBy ?? null
  }

  setLabel(id: string, label: string | null, options: ControlWriteOptions = {}): StoredConversation | null {
    const entry = this._resolveControlEntry(id, options)
    if (!entry) return null
    const clean = label?.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS) || null
    const record = { ...entry.record, label: clean }
    this._entries.set(id, { ...entry, record })
    return record
  }

  setPinnedModel(
    id: string,
    pinnedModel: string | null,
    peerSource: 'auto' | 'user' = 'auto',
    options: ControlWriteOptions = {},
  ): StoredConversation | null {
    const entry = this._resolveControlEntry(id, options)
    if (!entry) return null
    const existing = entry.record
    if (pinnedModel && pinnedModel.length > MAX_ROUTE_LENGTH) return existing
    const next = modelPinFields(existing, pinnedModel, peerSource)
    if (isSameNonEmptyPin(existing, next)
      && (next.peerSource === 'user' || entry.lastAnsweredBy === null || entry.lastAnsweredBy === next.pinnedModel)) {
      return this._reaffirmControlRoute(id, entry)
    }
    return this._commitRouteEdit(id, entry, { ...existing, ...next }, { kind: 'control' }).record
  }

  setRoutingSelection(
    id: string,
    selection: ConversationRouterSelection | null,
    options: ControlWriteOptions = {},
  ): StoredConversation | null {
    if (selection !== null && (!isRoutingSelection(selection) || selection.kind !== 'router' || !selection.service)) {
      throw new Error('Conversation routing requires a router and an exact routing-service target')
    }
    const entry = this._resolveControlEntry(id, options)
    if (!entry) return null
    const existing = entry.record
    if (existing.pinnedModel === null
      && existing.peerSource === 'auto'
      && entry.lastAnsweredBy === null
      && JSON.stringify(existing.routingSelection) === JSON.stringify(selection)) {
      return this._reaffirmControlRoute(id, entry)
    }
    const record: StoredConversation = {
      ...existing,
      routingSelection: structuredClone(selection),
      pinnedModel: null,
      peerSource: 'auto',
    }
    return this._commitRouteEdit(id, entry, record, { kind: 'control' }).record
  }

  remove(id: string): boolean {
    this._prune()
    return this._deleteEntry(id)
  }
}
