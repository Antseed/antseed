import { parseJsonObject } from '@antseed/api-adapter'
import { createHash } from 'node:crypto'
import { deriveSession, isModelItem, storedContinuation, type DerivedSession, type SessionHashScope } from './conversation-identity.js'
import { Answer, asList, asObject, asText, ReadLimit } from './model-answer.js'
import { isSseContentType, MAX_INSPECTED_ANSWER_BYTES, SseStreamTracker } from './response-quality.js'

/**
 * Which seller answered the requests of clients that name no session (plain
 * SDK calls), so a request that continues an answer goes back to the seller
 * that gave it: by the answer it sends back, or by the stored response it names.
 * In memory only: after a restart those requests are routed freely, and a
 * stored response may then be named to a seller that doesn't hold it.
 */

type Json = Record<string, unknown>

/** Derived sessions remembered, as many as the chats the buyer keeps. */
const MAX_SESSIONS = 10_000
/** Answers remembered per derived session: conversations can share one opening. */
const MAX_ANSWERS_PER_SESSION = 8
const MAX_STORED_RESPONSES = 10_000
/** How much of a buffered stream is decoded at a time. */
const STREAM_SLICE_BYTES = 64 * 1024

/** A Responses event about a part of the answer (`response.output_item.done`). The others carry the response itself, which says whether it is stored. */
const PART_EVENT = /^response\.\w+\.\w/

/** A request from a client that named no session. */
export type AnonymousTurn = {
  session: DerivedSession | null
  buyerIdentity: string | null
  /** The stored response it continues (`previous_response_id`). */
  previousResponseId: string | null
  /** False when the client asked the seller not to store the response (`store: false`). */
  stored: boolean
}

/** One seller's service through one of its providers. With no service: any of that provider's. */
export type SellerRoute = { peerId: string; provider: string; serviceId: string | null }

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

export function readAnonymousTurn(body: Json | null, scope: SessionHashScope): AnonymousTurn | null {
  if (!body) return null
  const stored = storedContinuation(body)
  return {
    session: deriveSession(body, scope),
    buyerIdentity: scope.buyerIdentity,
    previousResponseId: stored === 'previous_response_id' ? String(body[stored]) : null,
    stored: body['store'] !== false,
  }
}

export function isOnRoute(route: SellerRoute, peerId: string, provider: string, serviceId: string): boolean {
  return peerId.toLowerCase() === route.peerId.toLowerCase()
    && provider.toLowerCase() === route.provider.toLowerCase()
    && (route.serviceId === null || serviceId === route.serviceId)
}

export class DerivedAffinity {
  /** By derived session id, the oldest answer first. */
  private readonly sessions = new Map<string, Answered[]>()
  /** By wallet and response id (`responseKey`). */
  private readonly responses = new Map<string, SellerRoute>()

  /** Where the turn this one continues was answered; null when it continues none this buyer knows. */
  routeFor(turn: AnonymousTurn): SellerRoute | null {
    if (turn.previousResponseId) return this.responses.get(responseKey(turn, turn.previousResponseId)) ?? null
    return (turn.session && this.continued(turn.session)?.route) ?? null
  }

  record(turn: AnonymousTurn, reply: ReplyReader, route: SellerRoute): void {
    // The provider's upstream holds a stored response, whichever model continues it.
    if (turn.stored && reply.responseId) setNewest(this.responses, responseKey(turn, reply.responseId), { ...route, serviceId: null }, MAX_STORED_RESPONSES)
    const answers = reply.answerDigests()
    if (!turn.session || answers.length === 0) return
    const { id, history } = turn.session
    const request = history.at(-1)!
    const known = this.sessions.get(id) ?? []
    const first = history.slice(1).find((entry) => known.some((earlier) => earlier.first === entry)) ?? request
    // A turn takes the place of the one it continues, so a long conversation
    // doesn't push out others. The opening stays: another conversation may
    // have got the same answer to it.
    const continued = this.continued(turn.session)
    const others = known.filter((entry) => (entry !== continued || entry.request === history[0])
      && !(entry.request === request && answers.includes(entry.answer)))
    setNewest(this.sessions, id, [...others, ...answers.map((answer) => ({ request, first, answer, route }))].slice(-MAX_ANSWERS_PER_SESSION), MAX_SESSIONS)
  }

  /**
   * The answer a request continues: one given to the longest answered request
   * it starts with, when it sends that same answer back. Without it this is the
   * same question again, a new one as in a batch over one prompt, or a
   * conversation that got another answer. A shorter request doesn't count then,
   * also when a later turn has replaced that request's own answer.
   */
  private continued({ id, history, items }: DerivedSession): Answered | undefined {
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
function responseKey({ buyerIdentity }: AnonymousTurn, responseId: string): string {
  return createHash('sha256').update(JSON.stringify([buyerIdentity, responseId])).digest('base64')
}

/** Makes `key` the newest entry of `map`, and drops the oldest one past `max`. */
function setNewest<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > max) map.delete(map.keys().next().value!)
}

/** Reads the reply a client gets, in the client's protocol, for the answers it may send back and the response it may name. */
export class ReplyReader {
  /** The buyer translated the reply: its response id is the buyer's own, and no seller stores it. */
  translated = false
  private id: string | null = null
  /** The seller said it did not store the response. */
  private notStored = false
  /** It may have said so in an event too long to read. The last event says it again. */
  private storageUnread = false
  private sawOutputItem = false
  private readonly limit = new ReadLimit()
  /** By choice index, up to as many as are remembered; only a chat reply can have several. */
  private readonly answers = new Map<number, Answer>()

  /** The response its seller may have stored. */
  get responseId(): string | null {
    return this.translated || this.notStored || this.storageUnread ? null : this.id
  }

  /** One for each different answer. None when the reply was too long to read whole. */
  answerDigests(): string[] {
    const digests = [...this.answers.values()].map((answer) => answer.digest())
    return [...new Set(digests.filter((digest) => digest !== null))]
  }

  readBody(contentType: string | undefined, body: Uint8Array): void {
    if (isSseContentType(contentType)) {
      const stream = new SseStreamTracker(contentType, this.readEvent)
      for (let at = 0; at < body.length; at += STREAM_SLICE_BYTES) stream.feed(body.subarray(at, at + STREAM_SLICE_BYTES))
      stream.finish()
      return
    }
    const reply = body.length > MAX_INSPECTED_ANSWER_BYTES ? null : parseJsonObject(body)
    if (!reply) return
    if (Array.isArray(reply['output'])) this.readResponse(reply, true)
    else if (Array.isArray(reply['choices'])) {
      for (const [position, choice] of reply['choices'].map(asObject).entries()) this.choice(choice?.['index'] ?? position)?.add({ ...asObject(choice?.['message']), role: 'assistant' })
    } else this.choice(0)?.add({ role: 'assistant', content: reply['content'] })
  }

  /** One event of a streamed reply; null for one too long to read, with its type when known. */
  readonly readEvent = (event: Json | null, unreadType: string | null = null): void => {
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

  /** The answer of one choice; none past the number of answers remembered. */
  private choice(index: unknown): Answer | undefined {
    const key = Number(index)
    if (!this.answers.has(key) && this.answers.size < MAX_ANSWERS_PER_SESSION) this.answers.set(key, new Answer(this.limit))
    return this.answers.get(key)
  }

  private readResponse(response: Json | null, withOutput: boolean): void {
    if (response?.['store'] === false) this.notStored = true
    if (typeof response?.['id'] === 'string') this.id = response['id']
    if (withOutput) for (const item of asList(response?.['output'])) this.choice(0)?.add(item)
  }
}
