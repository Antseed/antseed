import { untilAbortedOr } from '../../utils.js'
import { isReplayWitnessReply, isReplayWitnessService, type ReplayAuditedModel } from './audited-model.js'

/**
 * The votes of a model's sellers that a check's crowds share in one run, measured or still in flight: each seller's own
 * first ask, or one sent for another seller's crowd. A vote that ends without a measure is dropped, so the next crowd
 * that needs the seller asks it again; a crowd that finds another's new ask already out waits for that one.
 */
export interface CrowdVoteCache<Vote> {
  /** The peer's vote, measured or in flight; undefined when there is none. */
  get: (peer: string) => Promise<Vote> | undefined
  /** Keeps `pending` as the peer's vote unless it has one: a seller's own first ask, published while it is out. */
  rememberIfAbsent: (peer: string, pending: Promise<Vote>) => void
  /** Keeps `pending` as the peer's vote in place of any other: an ask sent for a crowd. */
  track: (peer: string, pending: Promise<Vote>) => void
  /**
   * The peer's vote for a crowd: the cached one when it is measured; after one that ended without a measure, a
   * replacement another crowd already has out, or else one fresh ask. `waitForVote` bounds each wait (null: the time ran
   * out, returned as is); `askAfresh` sends a new ask and tracks it.
   */
  resolve: (peer: string, waitForVote: (pending: Promise<Vote>) => Promise<Vote | null>, askAfresh: () => Promise<Vote>) => Promise<Vote | null>
}

/** A vote cache whose entries `isMeasured` keeps once they resolve; any other is dropped while it is still the entry. */
export function createCrowdVoteCache<Vote>(isMeasured: (vote: Vote) => boolean): CrowdVoteCache<Vote> {
  const votes = new Map<string, Promise<Vote>>()
  const drop = (peer: string, pending: Promise<Vote>): void => {
    if (votes.get(peer) === pending) votes.delete(peer)
  }
  const keep = (peer: string, pending: Promise<Vote>): void => {
    votes.set(peer, pending)
    void pending.then((vote) => { if (!isMeasured(vote)) drop(peer, pending) }, () => drop(peer, pending))
  }
  return {
    get: (peer) => votes.get(peer),
    rememberIfAbsent: (peer, pending) => {
      if (!votes.has(peer)) keep(peer, pending)
    },
    track: keep,
    resolve: async (peer, waitForVote, askAfresh) => {
      const known = votes.get(peer)
      if (!known) return askAfresh()
      const vote = await waitForVote(known)
      if (vote === null || isMeasured(vote)) return vote
      // A shared ask that ended without a measure is asked again, once: a crowd that finds another's new ask for that
      // seller already out waits for it.
      const replacement = votes.get(peer)
      if (replacement && replacement !== known) return waitForVote(replacement)
      return askAfresh()
    },
  }
}

/**
 * One crowd's time: `signal` ends when `timeLimitMs` is up or `stop` fires (the audited seller's clock). `waitForVote`
 * waits for a vote until then, null when the time ran out first, and `timedOut` says whether any vote was still pending
 * at that point (a vote that failed in time is no timeout).
 */
export interface CrowdDeadline {
  signal: AbortSignal
  waitForVote: <Vote>(pending: Promise<Vote>) => Promise<Vote | null>
  timedOut: () => boolean
}

export function createCrowdDeadline(timeLimitMs: number, stop?: AbortSignal): CrowdDeadline {
  const signal = AbortSignal.any([AbortSignal.timeout(timeLimitMs), ...(stop ? [stop] : [])])
  let pending = false
  return {
    signal,
    waitForVote: async <Vote>(vote: Promise<Vote>): Promise<Vote | null> => {
      const answer = await untilAbortedOr(vote, signal, null)
      if (answer === null) pending = true
      return answer
    },
    timedOut: () => pending,
  }
}

/** Cache key for one witness peer/service offer in a bank-scoped crowd vote cache. */
export function witnessVoteKey(peer: string, service: string): string {
  return `${peer}\u0000${service.trim().toLowerCase()}`
}

/**
 * Resolves a single replay-admissible witness vote for `peer`: prefers a tracked vote for
 * `selectedOffer`, otherwise checks already-tracked replayable alias offers in order (stopping
 * on deadline timeout), then falls back to `cache.resolve` and verifies replay admission on the
 * returned reply. Returns `null` when the deadline expires or the reply is not replay-admissible,
 * letting the caller build its own unanswered vote record.
 */
export async function resolveReplayWitnessVote<Offer extends { service: string }, Vote>(input: {
  cache: CrowdVoteCache<Vote>
  peer: string
  selectedOffer: Offer
  peerOffers: readonly Offer[]
  audited: ReplayAuditedModel
  waitForVote: (pending: Promise<Vote>) => Promise<Vote | null>
  askAfresh: (cacheKey: string, offer: Offer) => Promise<Vote>
  isMeasured: (vote: Vote) => boolean
  hasReply: (vote: Vote) => boolean
  askedService: (vote: Vote) => string
  signedService: (vote: Vote) => string | undefined
}): Promise<Vote | null> {
  const { cache, peer, selectedOffer, peerOffers, audited, waitForVote, askAfresh, isMeasured, hasReply, askedService, signedService } = input
  const selectedKey = witnessVoteKey(peer, selectedOffer.service)
  // Reuse an already-tracked replayable alias vote for this peer (when not yet tracked under `selectedOffer.service`).
  if (!cache.get(selectedKey)) {
    for (const candidate of peerOffers) {
      if (!isReplayWitnessService(candidate.service, audited)) continue
      const candidateKey = witnessVoteKey(peer, candidate.service)
      if (candidateKey === selectedKey) continue
      const existing = cache.get(candidateKey)
      if (!existing) continue
      const cached = await waitForVote(existing)
      if (cached === null) return null
      if (isMeasured(cached) && isReplayWitnessReply(askedService(cached), signedService(cached), audited)) {
        return cached
      }
    }
  }
  // A shared vote that ended without a measure is asked again, once, under the selected replayable offer.
  const resolved = await cache.resolve(selectedKey, waitForVote, () => askAfresh(selectedKey, selectedOffer))
  if (resolved === null) return null
  // A cached reply asked or signed under an operator-configured alias replay will not recognize cannot vote.
  if (hasReply(resolved) && !isReplayWitnessReply(askedService(resolved), signedService(resolved), audited)) {
    return null
  }
  return resolved
}
