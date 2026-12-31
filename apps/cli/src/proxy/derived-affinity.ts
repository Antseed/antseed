import { isModelItem, type DerivedSession } from './conversation-identity.js'
import { Answer } from './model-answer.js'
import { isSameRoute, type SellerRoute } from './seller-route.js'

/**
 * Which seller gave an answer. A request of a client that names no session (a
 * plain SDK call) and sends an answer back prefers the seller that gave it
 * (`routeFor`). In memory only, and the oldest are dropped past a limit: a
 * request whose seller is forgotten is routed freely. Which seller stored a
 * response is kept apart, see `stored-responses.ts`.
 */

/** Derived sessions remembered, as many as the chats the buyer keeps. */
const MAX_SESSIONS = 10_000
/** Answers remembered per derived session: conversations can share one opening. */
const MAX_ANSWERS_PER_SESSION = 8

type Answered = {
  /** The request's last `history` entry. */
  request: string
  /**
   * That entry of the first request answered after the opening in the same
   * conversation (its own when there was none). Every later request starts with
   * it, so it tells one that was itself answered, whose own entry a later turn
   * has replaced, from a new continuation of the opening.
   */
  first: string
  answer: string
  /** Null when several routes gave this answer to this request: nothing tells whose conversation a later turn continues. */
  route: SellerRoute | null
}

export class DerivedAffinity {
  /** By derived session id, the oldest answer first. */
  private readonly sessions = new Map<string, Answered[]>()
  /** What `continued` found when a turn was routed, for when its reply is recorded. */
  private readonly continuedBy = new WeakMap<DerivedSession, { answered: Answered | undefined }>()

  /** Where the answer this turn sends back was given; null when it continues none this buyer knows, or one that several routes may have given. Only a preference: any seller can take the turn. */
  routeFor(session: DerivedSession): SellerRoute | null {
    return this.continued(session)?.route ?? null
  }

  /** Remembers that `route` gave the `answers` (their digests) to a request of `session`. */
  record(session: DerivedSession, answers: readonly string[], route: SellerRoute): void {
    if (answers.length === 0) return
    const { id, history } = session
    const request = history.at(-1)
    if (request === undefined) return
    const known = this.sessions.get(id) ?? []
    const first = history.slice(1).find((entry) => known.some((earlier) => earlier.first === entry)) ?? request
    // A turn takes the place of the one it continues, so a long conversation
    // doesn't push out others. The opening stays: another conversation may
    // have got the same answer to it.
    const continued = this.continued(session)
    const others = known.filter((entry) => (entry !== continued || entry.request === history[0])
      && !(entry.request === request && answers.includes(entry.answer)))
    const routeOf = (answer: string): SellerRoute | null => {
      const earlier = known.find((entry) => entry.request === request && entry.answer === answer)
      return !earlier || (earlier.route && isSameRoute(earlier.route, route)) ? route : null
    }
    setNewest(this.sessions, id, [...others, ...answers.map((answer) => ({ request, first, answer, route: routeOf(answer) }))].slice(-MAX_ANSWERS_PER_SESSION), MAX_SESSIONS)
  }

  /**
   * The answer a request continues: one given to the longest answered request
   * it starts with, when it sends that same answer back. Without it this is the
   * same question again, a new one as in a batch over one prompt, or a
   * conversation that got another answer. A shorter request doesn't count then,
   * also when a later turn has replaced that request's own answer. Looked up
   * once for each turn.
   */
  private continued(session: DerivedSession): Answered | undefined {
    const known = this.continuedBy.get(session)
    if (known) return known.answered
    const answered = this.findContinued(session)
    this.continuedBy.set(session, { answered })
    return answered
  }

  private findContinued({ id, history, items }: DerivedSession): Answered | undefined {
    const answers = this.sessions.get(id) ?? []
    let index = history.length - 1
    while (index >= 0 && !answers.some(({ request, first }) => request === history[index] || first === history[index])) index -= 1
    if (index < 0) return undefined
    const replayed = new Answer()
    for (const item of items.slice(index + 1)) {
      if (!isModelItem(item)) break
      replayed.add(item)
    }
    const digest = replayed.digest()
    return digest === null ? undefined : answers.find(({ request, answer }) => request === history[index] && answer === digest)
  }
}

/** Makes `key` the newest entry of `map`, and drops the oldest one past `max`. */
function setNewest<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > max) map.delete(map.keys().next().value!)
}
