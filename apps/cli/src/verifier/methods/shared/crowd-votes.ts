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
  }
}
