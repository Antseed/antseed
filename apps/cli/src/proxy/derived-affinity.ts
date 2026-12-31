import { createHash } from 'node:crypto'
import { isModelItem, type DerivedSession } from './conversation-identity.js'
import { Answer, asList, asText, ReadLimit } from './model-answer.js'
import { asObject, type AnswerListener } from './response-quality.js'
import { isSameProvider, type SellerRoute } from './seller-route.js'

/**
 * Which seller gave an answer. A request of a client that names no session (a
 * plain SDK call) and sends an answer back prefers the seller that gave it
 * (`routeFor`). One that names a stored response, whether or not its client
 * names a session, can only be served by the seller that stored it
 * (`ownersOf`). In memory only, and the oldest are dropped past a limit: a
 * request whose seller is forgotten is routed freely, and a direct call may then
 * name a stored response to a seller that doesn't hold it. One with a gateway
 * API key is refused.
 */

type Json = Record<string, unknown>

/** Derived sessions remembered, as many as the chats the buyer keeps. */
const MAX_SESSIONS = 10_000
/** Answers remembered per derived session: conversations can share one opening. */
const MAX_ANSWERS_PER_SESSION = 8
const MAX_STORED_RESPONSES = 10_000
/** Providers remembered per response id: each upstream makes its own ids, so two can make the same one. */
const MAX_OWNERS_PER_RESPONSE = 8
/** A Responses event about a part of the answer (`response.output_item.done`). The others carry the response itself, which says whether it is stored. */
const PART_EVENT = /^response\.\w+\.\w/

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
  route: SellerRoute
}

/** Whose stored responses these are: two wallets, or two of a gateway's API keys, never share one. */
export type ResponseHolder = { buyerIdentity: string | null; keyScope: string | null }

/** Who stored a response, and the session that got it; null when its client named none. */
export type StoredOwner = SellerRoute & { session: string | null }

export class DerivedAffinity {
  /** By derived session id, the oldest answer first. */
  private readonly sessions = new Map<string, Answered[]>()
  /** By wallet and response id (`responseKey`). */
  private readonly responses = new Map<string, StoredOwner[]>()
  /** What `continued` found when a turn was routed, for when its reply is recorded. */
  private readonly continuedBy = new WeakMap<DerivedSession, { answered: Answered | undefined }>()

  /** Where the answer this turn sends back was given; null when it continues none this buyer knows. Only a preference: any seller can take the turn. */
  routeFor(session: DerivedSession): SellerRoute | null {
    return this.continued(session)?.route ?? null
  }

  /** The only routes that can continue a stored response `responseId` of this holder, each its own one; none when this buyer doesn't know it. */
  ownersOf(holder: ResponseHolder, responseId: string): readonly StoredOwner[] {
    return this.responses.get(responseKey(holder, responseId)) ?? []
  }

  /** Remembers that `route` stored the response in its `reply`, if it did, for the `session` of the holder that got it. */
  recordStored(holder: ResponseHolder, session: string | null, reply: ReplyReader, route: SellerRoute): void {
    if (!reply.responseId) return
    // The provider's upstream holds a stored response, whichever model continues it.
    const owner = { ...route, serviceId: null, session }
    const others = this.ownersOf(holder, reply.responseId).filter((known) => !isSameProvider(known, owner))
    setNewest(this.responses, responseKey(holder, reply.responseId), [...others, owner].slice(-MAX_OWNERS_PER_RESPONSE), MAX_STORED_RESPONSES)
  }

  /** Remembers that `route` gave the answers in its `reply` to a request of `session`. */
  record(session: DerivedSession, reply: ReplyReader, route: SellerRoute): void {
    const answers = reply.answerDigests()
    if (answers.length === 0) return
    const { id, history } = session
    const request = history.at(-1)!
    const known = this.sessions.get(id) ?? []
    const first = history.slice(1).find((entry) => known.some((earlier) => earlier.first === entry)) ?? request
    // A turn takes the place of the one it continues, so a long conversation
    // doesn't push out others. The opening stays: another conversation may
    // have got the same answer to it.
    const continued = this.continued(session)
    const others = known.filter((entry) => (entry !== continued || entry.request === history[0])
      && !(entry.request === request && answers.includes(entry.answer)))
    setNewest(this.sessions, id, [...others, ...answers.map((answer) => ({ request, first, answer, route }))].slice(-MAX_ANSWERS_PER_SESSION), MAX_SESSIONS)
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

/** Hashed, so what a seller calls its responses takes no more room. */
function responseKey({ buyerIdentity, keyScope }: ResponseHolder, responseId: string): string {
  return createHash('sha256').update(JSON.stringify([buyerIdentity, keyScope, responseId])).digest('base64')
}

/** Makes `key` the newest entry of `map`, and drops the oldest one past `max`. */
function setNewest<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > max) map.delete(map.keys().next().value!)
}

/** Reads the reply a client gets, in the client's protocol, for the answers it may send back and the response it may name. */
export class ReplyReader implements AnswerListener {
  /** The buyer translated the reply: its response id is the buyer's own, and no seller stores it. */
  translated = false
  private id: string | null = null
  /** The seller said it did not store the response. */
  private notStored = false
  /** It may have said so in an event too long to read. The last event says it again. */
  private storageUnread = false
  /** Reading it failed, so nothing it said is used. */
  private failed = false
  private sawOutputItem = false
  private readonly limit = new ReadLimit()
  /** By choice index, up to as many as are remembered; only a chat reply can have several. */
  private readonly answers = new Map<number, Answer>()

  /** `withAnswers`: false when only the response it may name is of use. */
  constructor(private readonly withAnswers = true) {}

  /** The response its seller may have stored. */
  get responseId(): string | null {
    return this.translated || this.notStored || this.storageUnread || this.failed ? null : this.id
  }

  /** One for each different answer. None when the reply was too long to read whole. */
  answerDigests(): string[] {
    if (this.failed) return []
    const digests = [...this.answers.values()].map((answer) => answer.digest())
    return [...new Set(digests.filter((digest) => digest !== null))]
  }

  readJson(body: Json): void {
    this.guarded(() => this.inspectReply(body))
  }

  /** One event of a streamed reply; null for one too long to read, with its type when known. */
  readonly readEvent = (event: Json | null, unreadType: string | null = null): void => {
    this.guarded(() => this.inspectEvent(event, unreadType))
  }

  /** The reply is only read for affinity: whatever is in it, the client still gets it. */
  private guarded(inspect: () => void): void {
    if (this.failed) return
    try {
      inspect()
    } catch {
      this.failed = true
    }
  }

  private inspectReply(reply: Json): void {
    if (Array.isArray(reply['output'])) this.readResponse(reply, true)
    else if (Array.isArray(reply['choices'])) {
      for (const [position, choice] of reply['choices'].map(asObject).entries()) this.choice(choice?.['index'] ?? position)?.add({ ...asObject(choice?.['message']), role: 'assistant' })
    } else this.choice(0)?.add({ role: 'assistant', content: reply['content'] })
  }

  private inspectEvent(event: Json | null, unreadType: string | null): void {
    if (!event) {
      this.limit.exceeded = true
      if (!PART_EVENT.test(unreadType ?? '')) this.storageUnread = true
      return
    }
    const type = asText(event['type'])
    if (type.startsWith('response.')) {
      if (type === 'response.output_item.done') {
        this.sawOutputItem = true
        this.choice(0)?.add(event['item'])
      }
      // The last event repeats the items, for a seller that sent no event for each.
      const ended = type === 'response.completed' || type === 'response.incomplete'
      if (ended) this.storageUnread = false
      this.readResponse(asObject(event['response']), ended && !this.sawOutputItem)
    } else if (type === 'content_block_start') {
      const block = asObject(event['content_block'])
      if (block?.['type'] === 'tool_use') this.choice(0)?.addCall(event['index'], block)
      else this.choice(0)?.addText(block?.['text'])
    } else if (type === 'content_block_delta') {
      const delta = asObject(event['delta'])
      const answer = this.choice(0)
      if (delta?.['type'] === 'input_json_delta') {
        // The input of a tool the API runs itself is no call of the client's.
        if (answer?.hasCall(event['index'])) answer.addCall(event['index'], { input: delta['partial_json'] })
      } else answer?.addText(delta?.['text'])
    } else {
      for (const choice of asList(event['choices']).map(asObject)) {
        const answer = this.choice(choice?.['index'] ?? 0)
        const delta = asObject(choice?.['delta'])
        answer?.addText(delta?.['content'])
        answer?.addText(delta?.['refusal'])
        for (const call of asList(delta?.['tool_calls']).map(asObject)) answer?.addChatCall(call?.['index'] ?? call?.['id'], call)
      }
    }
  }

  /** The answer of one choice; none past the number of answers remembered, or for an index that is none. */
  private choice(index: unknown): Answer | undefined {
    if (!this.withAnswers || typeof index !== 'number' || !Number.isInteger(index) || index < 0) return undefined
    if (!this.answers.has(index) && this.answers.size < MAX_ANSWERS_PER_SESSION) this.answers.set(index, new Answer(this.limit))
    return this.answers.get(index)
  }

  private readResponse(response: Json | null, withOutput: boolean): void {
    if (response?.['store'] === false) this.notStored = true
    if (typeof response?.['id'] === 'string') this.id = response['id']
    if (withOutput) for (const item of asList(response?.['output'])) this.choice(0)?.add(item)
  }
}
