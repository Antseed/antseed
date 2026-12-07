/**
 * Which seller answered each chat's last turn, for a short while, kept apart
 * from the conversation store, which holds only its latest chats. A chat whose
 * route the store dropped can then still go back to the seller holding its
 * prompt cache.
 *
 * Entries are per buyer identity and chat. The user's route changes and
 * deletion forget a chat's entries, and a reply still open then may not write
 * one back: each turn takes a claim before it is ranked or sent, and those
 * changes revoke the claims of the chat's open replies.
 */

/** How long a chat's last answer is remembered. */
export const WARM_TURN_TTL_MS = 5 * 60_000
/** At most this many chats are remembered; the oldest go first. */
export const MAX_WARM_TURNS = 10_000
/** A chat with a longer key (identity and chat id, encoded) is not remembered. */
export const MAX_WARM_TURN_KEY_LENGTH = 1_024

/** A turn's right to write its chat's last answer: revoked when the user changes or deletes the chat's route. */
export type WarmTurnClaim = { live: boolean }

/** The part of a reply a claim needs: whether it is closed, and when it closes. */
export interface ClaimableReply {
  readonly closed: boolean
  once(event: 'close', listener: () => void): unknown
}

export class WarmTurnMemory {
  /** By key (keyOf), oldest first. */
  private readonly _entries = new Map<string, { conversationId: string; seller: string; at: number }>()
  /** The claims of the replies still open, by chat id. */
  private readonly _claims = new Map<string, Set<WarmTurnClaim>>()

  constructor(private readonly _now: () => number) {}

  /** How many chats are remembered, expired ones included until they are pruned. */
  get size(): number {
    return this._entries.size
  }

  /** The seller that answered the chat's last turn within WARM_TURN_TTL_MS, or null. */
  lookup(buyerIdentity: string | undefined, conversationId: string): string | null {
    const last = this._entries.get(keyOf(buyerIdentity, conversationId))
    return last !== undefined && this._now() - last.at < WARM_TURN_TTL_MS ? last.seller : null
  }

  /**
   * A claim for a turn of the chat, held until `reply` closes. Only the user's own route changes
   * and deletion revoke it: a deleted chat looks the same as one the store dropped, and a pin
   * another turn of the chat set is no change by the user.
   */
  claimReply(conversationId: string, reply: ClaimableReply): WarmTurnClaim {
    if (reply.closed) return { live: false }
    const claim: WarmTurnClaim = { live: true }
    const existing = this._claims.get(conversationId)
    const claims = existing ?? new Set<WarmTurnClaim>()
    if (!existing) this._claims.set(conversationId, claims)
    claims.add(claim)
    reply.once('close', () => {
      claims.delete(claim)
      if (claims.size === 0) this._claims.delete(conversationId)
    })
    return claim
  }

  /** Make `peerId` the chat's last answer, pruning expired entries and holding at most MAX_WARM_TURNS. */
  recordAnswer(buyerIdentity: string | undefined, conversationId: string, peerId: string): void {
    const key = keyOf(buyerIdentity, conversationId)
    if (key.length > MAX_WARM_TURN_KEY_LENGTH) return
    const now = this._now()
    this._entries.delete(key)
    for (const [oldKey, last] of this._entries) {
      if (now - last.at < WARM_TURN_TTL_MS && this._entries.size < MAX_WARM_TURNS) break
      this._entries.delete(oldKey)
    }
    this._entries.set(key, { conversationId, seller: peerId.toLowerCase(), at: now })
  }

  /** Forget the chat's last answer under every buyer identity, and revoke its open replies' claims. */
  forgetConversation(conversationId: string): void {
    for (const [key, last] of this._entries) {
      if (last.conversationId === conversationId) this._entries.delete(key)
    }
    for (const claim of this._claims.get(conversationId) ?? []) claim.live = false
  }
}

/** Encoded so that no identity or chat id, whatever it contains, gives another pair's key. */
function keyOf(buyerIdentity: string | undefined, conversationId: string): string {
  return JSON.stringify([buyerIdentity ?? '', conversationId])
}
