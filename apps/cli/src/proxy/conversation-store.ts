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
  /** Unique per tool chat (`conversationId`). */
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
/** LRU cap — oldest by lastActiveAt beyond this are pruned. */
const MAX_CONVERSATIONS = 10_000
const MAX_LISTED = 50
/** Conversations idle longer than this are pruned. */
const MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000
const MAX_LABEL_CHARS = 120

/** `keyScope`: the gateway API key the chat came with (`readKeyScope`), whose client picked `sessionKey`. */
export function conversationId(tool: string, sessionKey: string, keyScope: string | null = null): string {
  return `${tool}:${keyScope === null ? '' : `${keyScope}:`}${sessionKey}`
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

export class ConversationStore {
  private readonly _byId = new Map<string, StoredConversation>()
  /** The route (`<peerId>@<service>`) that last answered each chat. `lastModel` is set before an answer too. */
  private readonly _answeredBy = new Map<string, string>()

  /* The map's insertion order tracks recency (touch() re-inserts), so ties
     on lastActiveAt — e.g. many chats touched in the same millisecond —
     still evict oldest-first. */
  private _prune(): void {
    const cutoff = Date.now() - MAX_IDLE_MS
    for (const [id, record] of this._byId) {
      if (record.lastActiveAt < cutoff) this.remove(id)
    }
    while (this._byId.size > MAX_CONVERSATIONS) {
      const oldest = this._byId.keys().next().value
      if (oldest === undefined) break
      this.remove(oldest)
    }
  }

  /**
   * Record activity for a conversation, creating it on first sight.
   *
   * The first model that actually serves the chat becomes its pin: the
   * session default only steers chats that haven't resolved a request yet,
   * so changing the default never re-routes an existing conversation.
   */
  touch(input: { tool: string; sessionKey: string; keyScope?: string | null; lastModel?: string | null }): StoredConversation {
    const id = conversationId(input.tool, input.sessionKey, input.keyScope)
    const existing = this._byId.get(id)
    const now = Date.now()
    let record: StoredConversation
    if (existing) {
      record = {
        ...existing,
        lastActiveAt: now,
        lastModel: input.lastModel ?? existing.lastModel,
        pinnedModel: existing.pinnedModel ?? input.lastModel ?? null,
      }
    } else {
      record = {
        id,
        tool: input.tool,
        sessionKey: input.sessionKey,
        label: null,
        pinnedModel: input.lastModel ?? null,
        peerSource: 'auto',
        routingSelection: null,
        lastModel: input.lastModel ?? null,
        lastRouter: null,
        spentUsdc: '0',
        inputTokens: '0',
        cachedInputTokens: '0',
        outputTokens: '0',
        requestCount: 0,
        createdAt: now,
        lastActiveAt: now,
      }
    }
    this._byId.delete(id) // re-insert so map order tracks recency
    this._byId.set(id, record)
    this._prune()
    return record
  }

  /**
   * Add one signed spend delta to a conversation. No-ops for unknown ids —
   * a chat pruned mid-request should not resurrect as a spend-only row.
   *
   * A single request can produce several deltas (the buyer- and seller-driven
   * auth paths both advance the cumulative), so `countRequest` is the caller's
   * to decide: it knows which delta was the first for a given request id.
   */
  addSpend(
    id: string,
    delta: { amountUsdc: string; inputTokens: string; cachedInputTokens: string; outputTokens: string },
    countRequest = true,
  ): void {
    const existing = this._byId.get(id)
    if (!existing) return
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
    this._byId.set(id, {
      ...existing,
      spentUsdc: (BigInt(existing.spentUsdc) + (amount > 0n ? amount : 0n)).toString(),
      inputTokens: (BigInt(existing.inputTokens) + (input > 0n ? input : 0n)).toString(),
      cachedInputTokens: (BigInt(existing.cachedInputTokens) + (cachedInput > 0n ? cachedInput : 0n)).toString(),
      outputTokens: (BigInt(existing.outputTokens) + (output > 0n ? output : 0n)).toString(),
      requestCount: existing.requestCount + (countRequest ? 1 : 0),
    })
  }

  /** Newest-activity first (stable sort over reversed insertion order keeps
      same-millisecond ties in true recency order). */
  list(): StoredConversation[] {
    return [...this._byId.values()].reverse().sort((a, b) => b.lastActiveAt - a.lastActiveAt).slice(0, MAX_LISTED)
  }

  get(id: string): StoredConversation | null {
    return this._byId.get(id) ?? null
  }

  getPinnedModel(tool: string, sessionKey: string): string | null {
    return this._byId.get(conversationId(tool, sessionKey))?.pinnedModel ?? null
  }

  /** Record which routing service chose this turn's model, or null for a turn with no router. */
  setLastRouter(id: string, router: string | null): void {
    const existing = this._byId.get(id)
    if (!existing || existing.lastRouter === router) return
    this._byId.set(id, { ...existing, lastRouter: router })
  }

  /** `pinAtRouting`: the chat's pin when the request was routed. If it has
      changed since (switched mid-flight), the newer pin is kept. */
  recordRoutedModel(id: string, routedModel: string, pinAtRouting?: string | null): StoredConversation | null {
    const existing = this._byId.get(id)
    if (!existing) return null
    const record = {
      ...existing,
      pinnedModel: (existing.peerSource === 'user' && existing.pinnedModel)
        || (pinAtRouting !== undefined && existing.pinnedModel !== pinAtRouting)
        ? existing.pinnedModel
        : routedModel,
      lastModel: routedModel,
      lastActiveAt: Date.now(),
    }
    this._byId.set(id, record)
    return record
  }

  /** Remembers the route whose whole answer the buyer last finished writing to the client. No-ops for unknown ids. */
  recordAnswer(id: string, route: string): void {
    if (this._byId.has(id)) this._answeredBy.set(id, route)
  }

  /** The route that last answered the chat while this buyer ran, or null. */
  lastAnsweredBy(id: string): string | null {
    return this._answeredBy.get(id) ?? null
  }

  setLabel(id: string, label: string | null): StoredConversation | null {
    const existing = this._byId.get(id)
    if (!existing) return null
    const clean = label?.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS) || null
    const record = { ...existing, label: clean }
    this._byId.set(id, record)
    return record
  }

  setPinnedModel(id: string, pinnedModel: string | null, peerSource: 'auto' | 'user' = 'auto'): StoredConversation | null {
    const existing = this._byId.get(id)
    if (!existing) return null
    // A cleared pin has no peer to attribute, so the source resets with it.
    const record = {
      ...existing,
      pinnedModel: pinnedModel || null,
      peerSource: pinnedModel ? peerSource : 'auto' as const,
      routingSelection: pinnedModel && peerSource === 'user' ? null : existing.routingSelection,
    }
    this._byId.set(id, record)
    return record
  }

  setRoutingSelection(id: string, selection: ConversationRouterSelection | null): StoredConversation | null {
    if (selection !== null && (!isRoutingSelection(selection) || selection.kind !== 'router' || !selection.service)) {
      throw new Error('Conversation routing requires a router and an exact routing-service target')
    }
    const existing = this._byId.get(id)
    if (!existing) return null
    const record: StoredConversation = {
      ...existing, routingSelection: structuredClone(selection), pinnedModel: null, peerSource: 'auto',
    }
    this._byId.set(id, record)
    return record
  }

  remove(id: string): boolean {
    this._answeredBy.delete(id)
    return this._byId.delete(id)
  }
}
