import { parseJsonObject } from '@antseed/api-adapter'
import { createHash } from 'node:crypto'
import { deriveSession, isModelItem, type DerivedSession, type SessionHashScope } from './conversation-identity.js'
import { isSseContentType, SseStreamTracker } from './response-quality.js'

/**
 * Which seller answered the requests of clients that name no session (plain
 * SDK calls), so a request that continues an answer goes back to the seller
 * that gave it: by the answer it sends back, or by the stored response it names.
 */

type Json = Record<string, unknown>

/** Derived sessions remembered, as many as the chats the buyer keeps. */
const MAX_SESSIONS = 10_000
/** Answers remembered per derived session: conversations can share one opening. */
const MAX_ANSWERS_PER_SESSION = 8
const MAX_STORED_RESPONSES = 10_000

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

type Answered = { /** The request's last `history` entry. */ request: string; answer: string; route: SellerRoute }

export function readAnonymousTurn(body: Json | null, scope: SessionHashScope): AnonymousTurn | null {
  if (!body) return null
  const previous = body['previous_response_id']
  return {
    session: deriveSession(body, scope),
    buyerIdentity: scope.buyerIdentity,
    previousResponseId: typeof previous === 'string' && previous ? previous : null,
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
    const answer = reply.answer.digest()
    if (!turn.session || !answer) return
    const { id, history } = turn.session
    const request = history.at(-1)!
    // A turn takes the place of the one it continues, so a long conversation
    // doesn't push out others. The opening stays: another conversation may
    // have got the same answer to it.
    const continued = this.continued(turn.session)
    const others = (this.sessions.get(id) ?? []).filter((entry) => (entry !== continued || entry.request === history[0])
      && !(entry.request === request && entry.answer === answer))
    setNewest(this.sessions, id, [...others, { request, answer, route }].slice(-MAX_ANSWERS_PER_SESSION), MAX_SESSIONS)
  }

  /**
   * The answer a request continues: one given to the longest answered request
   * it starts with, when it sends that same answer back. Without it this is the
   * same question again, a new one as in a batch over one prompt, or a
   * conversation that got another answer. A shorter request doesn't count then.
   */
  private continued({ id, history, items }: DerivedSession): Answered | undefined {
    const answers = this.sessions.get(id) ?? []
    let index = history.length - 1
    while (index >= 0 && !answers.some(({ request }) => request === history[index])) index -= 1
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

function asObject(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null
}

const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const asText = (value: unknown): string => typeof value === 'string' ? value : ''

/** A tool call's input by value: clients may send its JSON back with other spacing or key order. */
function inputJson(input: unknown): string {
  let value = input
  if (typeof input === 'string') {
    try { value = JSON.parse(input || '{}') } catch { /* a custom tool's plain text */ }
  }
  return JSON.stringify(value ?? null, (_key, part: unknown) => {
    const object = asObject(part)
    return object ? Object.fromEntries(Object.entries(object).sort(([a], [b]) => a < b ? -1 : 1)) : part
  })
}

/** What of a model's answer a client sends back in any protocol: its text and its tool calls. Reasoning is often left out. */
class Answer {
  private text = ''
  private readonly calls = new Map<unknown, { id: unknown; name: unknown; input: unknown }>()
  /** Ids of items that are neither. */
  private readonly otherIds: string[] = []

  addText(text: unknown): void {
    this.text += asText(text)
  }

  /** Adds to the tool call under `key`; a streamed one comes in parts. */
  addCall(key: unknown, { id, name, input }: { id?: unknown; name?: unknown; input?: unknown }): void {
    const call = this.calls.get(key)
    this.calls.set(key, {
      id: call?.id ?? id,
      name: call?.name ?? name,
      input: typeof call?.input === 'string' ? call.input + asText(input) : input ?? call?.input,
    })
  }

  hasCall(key: unknown): boolean {
    return this.calls.has(key)
  }

  addChatCall(key: unknown, call: Json | null): void {
    const { name, arguments: args, input } = asObject(call?.['function']) ?? asObject(call?.['custom']) ?? {}
    this.addCall(key, { id: call?.['id'], name, input: args ?? input })
  }

  /** An assistant message, or a Responses output item. */
  add(value: unknown): void {
    const item = asObject(value)
    if (!item) return
    const { role, type, content, id, call_id: callId, name } = item
    if (role === 'assistant' || type === 'message') {
      for (const part of Array.isArray(content) ? content : [content]) {
        const block = asObject(part)
        if (block?.['type'] === 'tool_use') this.addCall(block, block)
        else this.addText(block ? block['text'] ?? block['refusal'] : part)
      }
      this.addText(item['refusal'])
      for (const call of asList(item['tool_calls'])) this.addChatCall(call, asObject(call))
    } else if (callId !== undefined) {
      this.addCall(item, { id: callId, name, input: item['arguments'] ?? item['input'] ?? item['action'] })
    } else if (type !== 'reasoning' && typeof id === 'string') {
      this.otherIds.push(id)
    }
  }

  /** Null when there is nothing to tell the answer by. */
  digest(): string | null {
    const text = this.text.trim()
    const others = text || this.calls.size > 0 ? [] : this.otherIds
    if (!text && this.calls.size === 0 && others.length === 0) return null
    try {
      const calls = [...this.calls.values()].map(({ id, name, input }) => JSON.stringify([id, name, inputJson(input)])).sort()
      return createHash('sha256').update(JSON.stringify([text, calls, others])).digest('base64')
    } catch {
      // Nested too deep to serialize.
      return null
    }
  }
}

/** Reads the reply a client gets, in the client's protocol, for the answer it may send back and the response it may name. */
export class ReplyReader {
  readonly answer = new Answer()
  /** The buyer translated the reply: its response id is the buyer's own, and no seller stores it. */
  translated = false
  private id: string | null = null
  private sawOutputItem = false

  /** The response its seller may have stored. */
  get responseId(): string | null {
    return this.translated ? null : this.id
  }

  readBody(contentType: string | undefined, body: Uint8Array): void {
    if (isSseContentType(contentType)) {
      const stream = new SseStreamTracker(contentType, this.readEvent)
      stream.feed(body)
      stream.finish()
      return
    }
    const reply = parseJsonObject(body)
    if (!reply) return
    if (Array.isArray(reply['output'])) this.readResponse(reply, true)
    else if (Array.isArray(reply['choices'])) this.answer.add({ ...asObject(asObject(reply['choices'][0])?.['message']), role: 'assistant' })
    else this.answer.add({ role: 'assistant', content: reply['content'] })
  }

  /** One event of a streamed reply. */
  readonly readEvent = (event: Json): void => {
    const type = asText(event['type'])
    if (type.startsWith('response.')) {
      if (type === 'response.output_item.done') {
        this.sawOutputItem = true
        this.answer.add(event['item'])
      }
      // The last event repeats the items, for a seller that sent no event for each.
      const ended = type === 'response.completed' || type === 'response.incomplete'
      this.readResponse(asObject(event['response']), ended && !this.sawOutputItem)
    } else if (type === 'content_block_start') {
      const block = asObject(event['content_block'])
      if (block?.['type'] === 'tool_use') this.answer.addCall(event['index'], block)
      else this.answer.addText(block?.['text'])
    } else if (type === 'content_block_delta') {
      const delta = asObject(event['delta'])
      if (delta?.['type'] === 'input_json_delta') {
        // The input of a tool the API runs itself is no call of the client's.
        if (this.answer.hasCall(event['index'])) this.answer.addCall(event['index'], { input: delta['partial_json'] })
      } else this.answer.addText(delta?.['text'])
    } else {
      // Of several choices, the first is the one a conversation goes on with.
      const choice = asList(event['choices']).map(asObject).find((entry) => (entry?.['index'] ?? 0) === 0)
      const delta = asObject(choice?.['delta'])
      this.answer.addText(delta?.['content'])
      this.answer.addText(delta?.['refusal'])
      for (const call of asList(delta?.['tool_calls']).map(asObject)) this.answer.addChatCall(call?.['index'] ?? call?.['id'], call)
    }
  }

  private readResponse(response: Json | null, withOutput: boolean): void {
    if (typeof response?.['id'] === 'string' && response['store'] !== false) this.id = response['id']
    if (withOutput) for (const item of asList(response?.['output'])) this.answer.add(item)
  }
}
