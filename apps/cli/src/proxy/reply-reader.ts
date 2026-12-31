import { Answer, asList, asText, MAX_ANSWERS, ReadLimit } from './model-answer.js'
import { asObject, type AnswerListener } from './response-quality.js'

type Json = Record<string, unknown>

/** A Responses event about a part of the answer (`response.output_item.done`). The others carry the response itself, which says whether it is stored. */
const PART_EVENT = /^response\.\w+\.\w/

/** Reads the reply a client gets, in the client's protocol, for the answers it may send back and the response it may name. */
export class ReplyReader implements AnswerListener {
  /** The buyer translated the reply: its response id is the buyer's own, and no seller stores it. */
  translated = false
  private id: string | null = null
  /** The seller said it did not store the response, or that the response failed. */
  private notStored = false
  /** It may have said so in an event that could not be read. The last event says it again. */
  private storageUnread = false
  /** A Responses stream has ended: nothing of the response comes after that. */
  ended = false
  /** The response already remembered for this reply. */
  recordedId: string | null = null
  /** The stream has reported a failure, before or after the response ended, or is over without the response having ended. */
  streamFailed = false
  /** Reading it failed, so nothing it said is used. */
  private failed = false
  private sawOutputItem = false
  private readonly limit = new ReadLimit()
  /** By choice index; only a chat reply can have several. */
  private readonly answers = new Map<number, Answer>()

  /** `withAnswers`: false when only the response it may name is of use. */
  constructor(private readonly withAnswers = true) {}

  /** The response its seller may have stored. */
  get responseId(): string | null {
    return this.translated || this.notStored || this.streamFailed || this.storageUnread || this.failed ? null : this.id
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

  /** One event of a streamed reply. */
  readonly readEvent = (event: Json, tooLong = false): void => {
    this.guarded(() => this.inspectEvent(event, tooLong))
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
      for (const [position, entry] of reply['choices'].entries()) {
        const choice = asObject(entry)
        this.choice(choice?.['index'] ?? position)?.add({ ...asObject(choice?.['message']), role: 'assistant' })
      }
    } else this.choice(0)?.add({ role: 'assistant', content: reply['content'] })
  }

  private inspectEvent(event: Json, tooLong: boolean): void {
    const type = asText(event['type'])
    const ended = type === 'response.completed' || type === 'response.incomplete'
    if (tooLong) {
      this.limit.exceeded = true
      if (PART_EVENT.test(type)) return
      if (!ended || !asObject(event['response'])) {
        this.storageUnread = true
        this.readStorage(asObject(event['response']))
        return
      }
    }
    if (type.startsWith('response.')) {
      if (type === 'response.output_item.done') {
        this.sawOutputItem = true
        this.choice(0)?.add(event['item'])
      }
      // The last event repeats the items, for a seller that sent no event for each.
      if (ended) {
        this.ended = true
        this.storageUnread = false
      }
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
      for (const entry of asList(event['choices'])) {
        const choice = asObject(entry)
        const answer = this.choice(choice?.['index'] ?? 0)
        const delta = asObject(choice?.['delta'])
        answer?.addText(delta?.['content'])
        answer?.addText(delta?.['refusal'])
        for (const part of asList(delta?.['tool_calls'])) {
          const call = asObject(part)
          answer?.addChatCall(call?.['index'] ?? call?.['id'], call)
        }
      }
    }
  }

  /** The answer of one choice; none past the most that are read, or for an index that is none. */
  private choice(index: unknown): Answer | undefined {
    if (!this.withAnswers || typeof index !== 'number' || !Number.isInteger(index) || index < 0) return undefined
    if (!this.answers.has(index) && this.answers.size < MAX_ANSWERS) this.answers.set(index, new Answer(this.limit))
    return this.answers.get(index)
  }

  /** A response that is not stored, or failed, stays so, whatever a later event says or leaves out. */
  private readStorage(response: Json | null): void {
    if (response?.['store'] === false || (response?.['error'] ?? null) !== null) this.notStored = true
  }

  private readResponse(response: Json | null, withOutput: boolean): void {
    this.readStorage(response)
    if (typeof response?.['id'] === 'string') this.id = response['id']
    if (withOutput) for (const item of asList(response?.['output'])) this.choice(0)?.add(item)
  }
}
