/** How many conversations' empty-answer sellers are remembered at once. */
const MAX_EMPTY_ANSWER_ENTRIES = 1_000
/** How long a conversation's next requests try other sellers before one that just answered it empty. */
const EMPTY_ANSWER_MEMORY_MS = 10 * 60_000
const MAX_EMPTY_ANSWER_SELLERS_PER_CONVERSATION = 4

/**
 * Per-conversation memory of sellers that recently returned an empty answer (or a cut-off
 * Responses stream before any output), so follow-up retries prefer other ready sellers while
 * keeping remembered sellers as fallbacks.
 */
export class EmptyAnswerMemory {
  private readonly _entries = new Map<string, Map<string, number>>()

  get size(): number {
    return this._entries.size
  }

  /** Returns a read-only copy of remembered seller ids per conversation (for diagnostics/tests). */
  snapshot(): string[][] {
    return [...this._entries.values()].map((sellers) => [...sellers.keys()])
  }

  private _activeEntry(key: string, now: number): Map<string, number> | null {
    const entry = this._entries.get(key)
    if (!entry) return null
    for (const [peerId, notedAt] of entry) {
      if (now - notedAt > EMPTY_ANSWER_MEMORY_MS) entry.delete(peerId)
    }
    if (entry.size === 0) {
      this._entries.delete(key)
      return null
    }
    return entry
  }

  /** Sellers whose answers to the conversation were empty within the memory window. */
  activeSellers(key: string | null, now: number): Set<string> {
    const entry = key ? this._activeEntry(key, now) : null
    return entry ? new Set(entry.keys()) : new Set()
  }

  /** Remembers a seller as having answered the conversation empty at `now`. */
  remember(key: string | null, peerId: string, now: number): void {
    if (!key) return
    const seller = peerId.toLowerCase()
    const sellers = this._activeEntry(key, now) ?? new Map<string, number>()
    sellers.delete(seller)
    sellers.set(seller, now)
    while (sellers.size > MAX_EMPTY_ANSWER_SELLERS_PER_CONVERSATION) {
      const oldest = sellers.keys().next().value
      if (oldest !== undefined) sellers.delete(oldest)
    }
    this._entries.delete(key)
    this._entries.set(key, sellers)
    if (this._entries.size > MAX_EMPTY_ANSWER_ENTRIES) {
      const oldest = this._entries.keys().next().value
      if (oldest !== undefined) this._entries.delete(oldest)
    }
  }

  /** Clears a seller from the conversation's avoided set once it delivers a complete answer. */
  forget(key: string | null, peerId: string, now: number): void {
    if (!key) return
    const entry = this._activeEntry(key, now)
    if (!entry?.delete(peerId.toLowerCase())) return
    if (entry.size === 0) this._entries.delete(key)
  }

  /** Undoes avoidance entries for `peerIds` recorded at or after `cutoff` (buyer outage / suspend rollback). */
  rollback(peerIds: readonly string[], cutoff: number): void {
    if (this._entries.size === 0 || peerIds.length === 0) return
    const rolledBack = new Set(peerIds.map((peerId) => peerId.toLowerCase()))
    for (const [key, sellers] of this._entries) {
      for (const [peerId, notedAt] of sellers) {
        if (rolledBack.has(peerId) && notedAt >= cutoff) sellers.delete(peerId)
      }
      if (sellers.size === 0) this._entries.delete(key)
    }
  }
}
