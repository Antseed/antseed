/**
 * Whether a seller's successful-looking answer actually answered.
 *
 * A seller can return 200 with nothing in it: no text, no tool call. For the
 * buyer that is a failed request, and routing must treat it like one. Only
 * shapes this module parses are judged; anything it does not recognise counts
 * as an answer, so an unfamiliar protocol never makes a seller look broken.
 *
 * A stream is read once, as it arrives, by `SseStreamTracker`, in memory that
 * does not grow with the stream: every check of a stream reads its summary.
 */
import { isStreamError, isStreamErrorType } from '@antseed/api-adapter'
import type { FinishReason } from '../telemetry/buyer.js'
import { isResponsesToolCallType, OverflowJsonCompactor, type OverflowEventFields } from './overflow-json-compactor.js'

type Json = Record<string, unknown>

/** Non-streamed bodies longer than this are not read: they count as answers. A stream is read whatever its length. */
export const MAX_INSPECTED_ANSWER_BYTES = 4 * 1024 * 1024

/** The most characters one SSE event's data is kept to as it arrives; a longer one is compacted (`OverflowJsonCompactor`). */
const MAX_SSE_EVENT_CHARS = 64 * 1024
/** The most chat choices a stream tracks; a stream with more is not judged on its choices. */
const MAX_TRACKED_CHOICES = 64
/** A field name longer than this is no field the tracker reads (`data`, `event`). */
const MAX_FIELD_NAME_CHARS = 16
/** The most characters of an `event:` name kept. */
const MAX_EVENT_NAME_CHARS = 128

function asObject(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null
}

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

/** Accumulates what an answer contained, from a full JSON body or from stream events. */
class AnswerContent {
  recognised = false
  answered = false
  /** The answer stopped at the output cap: emptiness may be the request's max_tokens, not the seller. */
  truncated = false

  /** `choices`: where a stream check tracks which chat choices have finished. */
  constructor(private readonly choices: ChatChoices | null = null) {}

  /** OpenAI chat or legacy completion choice, or one streamed chunk of it. */
  chatChoice(choice: Json): void {
    const parts = [asObject(choice['message']), asObject(choice['delta'])].filter((part): part is Json => part !== null)
    // Only judge shapes we know: a chat message/delta or a legacy completion's text.
    if (parts.length === 0 && !('text' in choice)) return
    this.recognised = true
    if (hasText(choice['text'])) this.answered = true
    for (const part of parts) {
      if (hasText(part['content']) || hasText(part['refusal']) || asObject(part['function_call'])
        || (Array.isArray(part['tool_calls']) && part['tool_calls'].length > 0)) this.answered = true
      if (Array.isArray(part['content']) && part['content'].some((block) => hasText(asObject(block)?.['text']))) this.answered = true
    }
    if (choice['finish_reason'] === 'length') this.truncated = true
  }

  /** Anthropic content block (full message or `content_block_start`/`content_block_delta`). */
  anthropicBlock(block: Json): void {
    this.recognised = true
    const type = block['type']
    if (type === 'tool_use' || type === 'server_tool_use' || type === 'input_json_delta') this.answered = true
    if ((type === 'text' || type === 'text_delta') && hasText(block['text'])) this.answered = true
  }

  /** OpenAI Responses output item. */
  responsesItem(item: Json): void {
    this.recognised = true
    const type = item['type']
    if (isResponsesToolCallType(type) || type === 'image_generation_call') this.answered = true
    if (type === 'message' && Array.isArray(item['content'])
      && item['content'].some((part) => hasText(asObject(part)?.['text']) || hasText(asObject(part)?.['refusal']))) this.answered = true
  }

  stopReason(reason: unknown): void {
    if (reason === 'max_tokens' || reason === 'length' || reason === 'max_output_tokens') this.truncated = true
    // A refusal is the model's answer, even when it carries no text.
    if (reason === 'refusal') this.answered = true
  }

  feed(event: Json): void {
    if (Array.isArray(event['choices'])) {
      for (const choice of event['choices']) {
        const parsed = asObject(choice)
        if (!parsed) continue
        this.choices?.feed(parsed['index'], parsed['finish_reason'])
        this.chatChoice(parsed)
      }
      return
    }
    // Anthropic: a full message, or stream events.
    if (event['type'] === 'message' && Array.isArray(event['content'])) {
      this.recognised = true
      for (const block of event['content']) {
        const parsed = asObject(block)
        if (parsed) this.anthropicBlock(parsed)
      }
      this.stopReason(event['stop_reason'])
      return
    }
    if (event['type'] === 'content_block_start' || event['type'] === 'content_block_delta') {
      const block = asObject(event['content_block']) ?? asObject(event['delta'])
      if (block) this.anthropicBlock(block)
      return
    }
    if (event['type'] === 'message_delta') {
      this.stopReason(asObject(event['delta'])?.['stop_reason'])
      return
    }
    // OpenAI Responses: a full response, or stream events.
    const response = event['object'] === 'response' ? event : asObject(event['response'])
    if (response && Array.isArray(response['output'])) {
      this.recognised = true
      for (const item of response['output']) {
        const parsed = asObject(item)
        if (parsed) this.responsesItem(parsed)
      }
      this.stopReason(asObject(response['incomplete_details'])?.['reason'])
      return
    }
    if ((event['type'] === 'response.output_text.delta' || event['type'] === 'response.refusal.delta') && hasText(event['delta'])) {
      this.recognised = true
      this.answered = true
    }
    if (event['type'] === 'response.output_item.added' || event['type'] === 'response.output_item.done') {
      const item = asObject(event['item'])
      if (item) this.responsesItem(item)
    }
  }
}

/**
 * True for an event that ends its protocol's stream: Anthropic's `message_stop` or stop reason, or the
 * Responses API's last event. A chat stream ends choice by choice (`ChatChoices`).
 */
function endsStream(event: Json): boolean {
  if (Array.isArray(event['choices'])) return false
  const type = event['type']
  if (type === 'message_stop') return true
  if (type === 'message_delta') return typeof asObject(event['delta'])?.['stop_reason'] === 'string'
  return type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed'
}

/**
 * The choices of a chat stream: it has ended when each choice in it has its finish reason (`length` included).
 * One with more choices than it tracks is taken as ended: it is not judged on them.
 */
class ChatChoices {
  /** Whether each choice seen has finished; a later chunk never reopens a finished one. */
  private readonly finishedByIndex = new Map<number, boolean>()
  private overflowed = false

  /** One choice of a streamed chunk: its `index` and `finish_reason`. */
  feed(rawIndex: unknown, finishReason: unknown): void {
    const index = typeof rawIndex === 'number' ? rawIndex : 0
    if (!this.finishedByIndex.has(index) && this.finishedByIndex.size >= MAX_TRACKED_CHOICES) {
      this.overflowed = true
      return
    }
    if (typeof finishReason === 'string') this.finishedByIndex.set(index, true)
    else if (!this.finishedByIndex.has(index)) this.finishedByIndex.set(index, false)
  }

  /** A stream with more choices than tracked: it is not judged on them. */
  markOverflowed(): void {
    this.overflowed = true
  }

  get ended(): boolean {
    return this.finishedByIndex.size > 0 && (this.overflowed || [...this.finishedByIndex.values()].every(Boolean))
  }
}

/** Event types of an Anthropic message stream: one of them makes the stream recognised, even with no content block in it. */
const ANTHROPIC_STREAM_EVENTS = new Set(['message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop'])

/** Maps one provider reason onto the fixed set. */
function normalizeFinishReason(reason: unknown): FinishReason | null {
  if (typeof reason !== 'string' || reason.length === 0) return null
  switch (reason.toLowerCase()) {
    case 'stop':
    case 'end_turn':
    case 'stop_sequence':
    case 'completed':
      return 'stop'
    case 'length':
    case 'max_tokens':
    case 'max_output_tokens':
      return 'length'
    case 'tool_calls':
    case 'function_call':
    case 'tool_use':
      return 'tool_call'
    case 'content_filter':
      return 'content_filter'
    case 'refusal':
      return 'refusal'
    default:
      return 'other'
  }
}

/** A Responses output item that calls a tool. */
function isResponsesToolCall(item: unknown): boolean {
  return isResponsesToolCallType(asObject(item)?.['type'])
}

/** The finish reason one JSON body or stream event carries, if any (telemetry only). */
export function finishReasonOfEvent(event: Json): FinishReason | null {
  // OpenAI chat and legacy completions: the last choice that says.
  if (Array.isArray(event['choices'])) {
    let found: FinishReason | null = null
    for (const choice of event['choices']) {
      const reason = normalizeFinishReason(asObject(choice)?.['finish_reason'])
      if (reason) found = reason
    }
    return found
  }
  // Anthropic: a full message, or the stream's message_delta.
  if (event['type'] === 'message') return normalizeFinishReason(event['stop_reason'])
  if (event['type'] === 'message_delta') return normalizeFinishReason(asObject(event['delta'])?.['stop_reason'])
  // OpenAI Responses: a full response, or the stream's final response event.
  const response = event['object'] === 'response' ? event : asObject(event['response'])
  if (response && typeof response['status'] === 'string') {
    if (response['status'] === 'incomplete') {
      return normalizeFinishReason(asObject(response['incomplete_details'])?.['reason']) ?? 'other'
    }
    if (response['status'] !== 'completed') return null
    const output = Array.isArray(response['output']) ? response['output'] : []
    return output.some(isResponsesToolCall) ? 'tool_call' : 'stop'
  }
  return null
}

export function isSseContentType(contentType: string | undefined): boolean {
  return (contentType ?? '').toLowerCase().includes('text/event-stream')
}

/**
 * What a client got from an SSE stream, to tell a whole answer from one that
 * is not: `unfinished` (recognised, with or without content, but no complete
 * end event: a finish reason on each of a chat stream's choices, `[DONE]`,
 * Anthropic's stop reason or `message_stop`, or the Responses API's last
 * event), `empty` (ended with no text, refusal or tool call, and not cut at
 * the output cap), `no_events` (no complete event with a JSON payload at
 * all) or `answered`. A stream in a format this does not recognise counts as
 * `answered`.
 */
export type StreamAnswerState = 'answered' | 'empty' | 'no_events' | 'unfinished'

/**
 * What a seller's stream, started with a success status, amounts to:
 * `error` (its provider failed after the stream started: the wire ends
 * normally, but the answer never completed), `unfinished` (it ended without
 * its protocol's end signal and without an error, so the answer was cut off,
 * before or after any text), `empty` (no text or tool call) or `other`.
 */
export type SellerStreamVerdict = 'error' | 'unfinished' | 'empty' | 'other'

/** What one SSE stream amounted to, once it ended. */
export interface SseStreamSummary {
  /**
   * The stream reported a failure partway through: an `event: error` frame
   * (what a seller sends when its provider throws after the stream started),
   * an Anthropic or Responses error event, or a chunk carrying an `error`
   * object. Such a stream ends normally on the wire, but it is not a
   * completed answer.
   */
  readonly hasError: boolean
  /** What a client got from it (`StreamAnswerState`). For answer attribution; only `unfinished`, read on the seller's own stream, also counts against the seller. */
  readonly streamState: StreamAnswerState
  /**
   * It carried no text, no refusal and no tool call in a shape this reads, and
   * was not cut at the output cap. Unlike an `empty` stream state, an
   * Anthropic stream with no content block at all is not judged.
   */
  readonly isEmpty: boolean
  /** Why the answer ended, for telemetry; `unknown` when no event said. */
  readonly finishReason: FinishReason
  /**
   * The seller's verdict, checked in this order: `error`, `unfinished` (never
   * when the client left first, which is not the seller's doing), `empty`,
   * `other`.
   */
  classifySeller(clientAborted: boolean): SellerStreamVerdict
}

function streamSummary(hasError: boolean, streamState: StreamAnswerState, isEmpty: boolean, finishReason: FinishReason): SseStreamSummary {
  return {
    hasError,
    streamState,
    isEmpty,
    finishReason,
    classifySeller(clientAborted: boolean): SellerStreamVerdict {
      if (hasError) return 'error'
      if (!clientAborted && streamState === 'unfinished') return 'unfinished'
      if (isEmpty) return 'empty'
      return 'other'
    },
  }
}

/** The data of the event being read, as far as it can be: none, `[DONE]`, a JSON object, or the fields of one too large to parse. */
type PendingData = { kind: 'json'; event: Json } | { kind: 'done' } | { kind: 'overflow'; fields: OverflowEventFields } | null

/**
 * Reads one SSE stream as it arrives, a chunk at a time, in memory that does
 * not grow with the stream, for every check of it: whether it reported an
 * error, whether it ended with its protocol's end signal, whether it had any
 * text, and why it ended. Only complete events (ended by a blank line) count:
 * one cut off before its blank line never finished arriving, though an error
 * in it is still seen. A body that is not SSE is not read, and counts as an
 * answer.
 */
export class SseStreamTracker {
  private readonly sse: boolean
  private readonly decoder = new TextDecoder('utf-8', { fatal: false })
  private readonly choices = new ChatChoices()
  private readonly content = new AnswerContent(this.choices)
  private summary: SseStreamSummary | null = null
  private sawEvent = false
  private anthropicStream = false
  private ended = false
  private hasError = false
  private finishReason: FinishReason | null = null
  private sawResponsesToolCall = false
  // Line framing: a `\r` that ended the last text, so a `\n` opening the next is the same line break.
  private pendingCr = false
  private lineState: 'start' | 'event' | 'data' | 'ignore' = 'start'
  private fieldName = ''
  private expectOptionalSpace = false
  // The event being read.
  private eventName = ''
  /** The `data:` lines of the event so far. */
  private dataLineCount = 0
  /**
   * The current `data:` line after the first, kept (up to `MAX_SSE_EVENT_CHARS`)
   * to check it for an error on its own: some sellers send one JSON object per
   * line with no blank line between them, which is not one JSON event joined.
   */
  private currentDataLine: string | null = null
  /** The current `data:` line, once longer than is kept: read for an error as it arrives instead. */
  private lineCompactor: OverflowJsonCompactor | null = null
  /** One `data:` line of the event, read on its own, was an error. */
  private lineErrorInCurrentEvent = false
  private data = ''
  private compactor: OverflowJsonCompactor | null = null

  constructor(contentType: string | undefined) {
    this.sse = isSseContentType(contentType)
  }

  feed(chunk: Uint8Array): void {
    if (!this.sse || this.summary || chunk.length === 0) return
    const text = this.decoder.decode(chunk, { stream: true })
    if (text.length > 0) this.feedText(text)
  }

  /** Ends the stream and says what it amounted to; later calls return the same summary. */
  finish(): SseStreamSummary {
    if (this.summary) return this.summary
    if (!this.sse) return (this.summary = streamSummary(false, 'answered', false, 'unknown'))
    const rest = this.decoder.decode()
    if (rest.length > 0) this.feedText(rest)
    // A last event cut off before its blank line did not arrive, but an error in it did.
    if (isStreamErrorType(this.eventName.trim())) this.hasError = true
    this.finishCurrentDataLine()
    if (this.pendingPayloadHasError(this.readPendingData())) this.hasError = true
    const isEmpty = this.content.recognised && !this.content.answered && !this.content.truncated
    return (this.summary = streamSummary(this.hasError, this.streamState(), isEmpty, this.finishReason ?? 'unknown'))
  }

  private streamState(): StreamAnswerState {
    if (!this.sawEvent) return 'no_events'
    if (!(this.content.recognised || this.anthropicStream)) return 'answered'
    if (!this.ended && !this.choices.ended) return 'unfinished'
    // A cut at the output cap is not judged empty: the request's own max_tokens may have caused it.
    return this.content.answered || this.content.truncated ? 'answered' : 'empty'
  }

  private feedText(text: string): void {
    let i = 0
    if (this.pendingCr) {
      this.pendingCr = false
      if (text.charCodeAt(0) === 0x0a) i = 1
    }
    while (i < text.length) {
      let end = i
      while (end < text.length) {
        const code = text.charCodeAt(end)
        if (code === 0x0a || code === 0x0d) break
        end += 1
      }
      this.lineText(text, i, end)
      if (end === text.length) return
      this.endLine()
      if (text.charCodeAt(end) === 0x0d) {
        if (end + 1 === text.length) this.pendingCr = true
        else if (text.charCodeAt(end + 1) === 0x0a) end += 1
      }
      i = end + 1
    }
  }

  /** `text[start, end)`: part of the current line, with no line break in it. */
  private lineText(text: string, start: number, end: number): void {
    let i = start
    while (i < end) {
      if (this.lineState === 'ignore') return
      if (this.lineState === 'start') {
        let stop = i
        while (stop < end && text.charCodeAt(stop) !== 0x3a /* : */ && this.fieldName.length + (stop - i) <= MAX_FIELD_NAME_CHARS) stop += 1
        this.fieldName += text.slice(i, stop)
        if (this.fieldName.length > MAX_FIELD_NAME_CHARS) {
          this.lineState = 'ignore'
          return
        }
        if (stop === end) return
        i = stop + 1
        this.startField()
        continue
      }
      if (this.expectOptionalSpace) {
        this.expectOptionalSpace = false
        if (text.charCodeAt(i) === 0x20) {
          i += 1
          continue
        }
      }
      if (this.lineState === 'event') {
        const room = MAX_EVENT_NAME_CHARS - this.eventName.length
        if (room > 0) this.eventName += text.slice(i, Math.min(end, i + room))
        return
      }
      const slice = text.slice(i, end)
      this.appendData(slice)
      if (this.lineCompactor) {
        this.lineCompactor.write(slice)
      } else if (this.currentDataLine !== null) {
        if (this.currentDataLine.length + slice.length <= MAX_SSE_EVENT_CHARS) {
          this.currentDataLine += slice
        } else {
          // Too long to keep: read on for its error fields alone, keeping none of its text.
          this.lineCompactor = new OverflowJsonCompactor({ maxOutputChars: 0, maxChoices: 0 })
          this.lineCompactor.write(this.currentDataLine)
          this.lineCompactor.write(slice)
          this.currentDataLine = null
        }
      }
      return
    }
  }

  private startField(): void {
    if (this.fieldName === 'data') {
      this.lineState = 'data'
      this.expectOptionalSpace = true
      // The first line is checked on its own once a second one shows the event has several.
      if (this.dataLineCount === 1) {
        if (this.compactor) this.lineErrorInCurrentEvent ||= isWholeObjectError(this.compactor.fields)
        else this.checkDataLineForError(this.data)
      }
      if (this.dataLineCount > 0) this.appendData('\n')
      this.dataLineCount += 1
      this.currentDataLine = this.dataLineCount > 1 && !this.lineErrorInCurrentEvent ? '' : null
    } else if (this.fieldName === 'event') {
      this.lineState = 'event'
      this.expectOptionalSpace = true
      this.eventName = ''
    } else {
      // A comment (`:` first), or a field this does not read.
      this.lineState = 'ignore'
    }
  }

  private endLine(): void {
    if (this.lineState === 'start' && this.fieldName === '') this.dispatch()
    else if (this.lineState === 'event' && isStreamErrorType(this.eventName.trim())) this.hasError = true
    else if (this.lineState === 'data') this.finishCurrentDataLine()
    this.lineState = 'start'
    this.fieldName = ''
    this.expectOptionalSpace = false
  }

  private appendData(text: string): void {
    if (this.compactor) {
      this.compactor.write(text)
      return
    }
    if (this.data.length + text.length <= MAX_SSE_EVENT_CHARS) {
      this.data += text
      return
    }
    this.compactor = new OverflowJsonCompactor({ maxOutputChars: MAX_SSE_EVENT_CHARS, maxChoices: MAX_TRACKED_CHOICES })
    this.compactor.write(this.data)
    this.data = ''
    this.compactor.write(text)
  }

  /** The data of the event being read, decoded. */
  private readPendingData(): PendingData {
    if (this.dataLineCount === 0) return null
    if (this.compactor?.overflowed) return { kind: 'overflow', fields: this.compactor.fields }
    // A compacted object that is not one whole object (cut off, or with more after it) is not JSON.
    if (this.compactor?.fields.isObject && !this.compactor.fields.closedObject) return null
    const payload = (this.compactor ? this.compactor.output : this.data).trim()
    if (payload === '[DONE]') return { kind: 'done' }
    try {
      const event = asObject(JSON.parse(payload))
      return event ? { kind: 'json', event } : null
    } catch {
      // Not JSON: judge on the rest.
      return null
    }
  }

  /** A blank line: the event read so far is complete. */
  private dispatch(): void {
    const pending = this.readPendingData()
    if (pending?.kind === 'done') this.ended = true
    // Data that parses as one event is read as one: a line of it that parsed on its own is part of it.
    else if (pending?.kind === 'json') this.feedEvent(pending.event, this.eventName.trim())
    else if (pending?.kind === 'overflow') this.dispatchUnreadable(pending.fields, this.pendingPayloadHasError(pending))
    else if (this.pendingPayloadHasError(pending)) this.hasError = true
    this.eventName = ''
    this.dataLineCount = 0
    this.currentDataLine = null
    this.lineCompactor = null
    this.lineErrorInCurrentEvent = false
    this.data = ''
    this.compactor = null
  }

  /** Whether the event being read reports a failure in its data (an `event:` name is checked on its own). */
  private pendingPayloadHasError(pending: PendingData): boolean {
    if (pending === null) return this.lineErrorInCurrentEvent
    if (pending.kind === 'done') return false
    if (pending.kind === 'json') return isStreamError(pending.event)
    return hasOverflowPayloadError(pending.fields, this.lineErrorInCurrentEvent)
  }

  /** The current `data:` line has ended: check it on its own, kept or read as it came. */
  private finishCurrentDataLine(): void {
    if (this.lineCompactor) {
      if (isWholeObjectError(this.lineCompactor.fields)) this.lineErrorInCurrentEvent = true
      this.lineCompactor = null
      return
    }
    if (this.currentDataLine !== null) this.checkDataLineForError(this.currentDataLine)
  }

  /** One `data:` line of an event with several, read on its own: a JSON error object in it is the stream's error. */
  private checkDataLineForError(line: string): void {
    this.currentDataLine = null
    const trimmed = line.trim()
    if (this.lineErrorInCurrentEvent || !trimmed.startsWith('{')) return
    try {
      const event = asObject(JSON.parse(trimmed))
      if (event && isStreamError(event)) this.lineErrorInCurrentEvent = true
    } catch {
      // Not a whole JSON object on its own: part of one event spread over lines.
    }
  }

  /** One parsed event; `eventName` (its `event:` line) stands in for a `type` its data leaves out. */
  private feedEvent(data: Json, eventName: string): void {
    const event = typeof data['type'] === 'string' || eventName.length === 0 ? data : { ...data, type: eventName }
    this.sawEvent = true
    if (isStreamError(event)) this.hasError = true
    if (typeof event['type'] === 'string' && ANTHROPIC_STREAM_EVENTS.has(event['type'])) this.anthropicStream = true
    this.content.feed(event)
    if (endsStream(event)) this.ended = true
    const reason = finishReasonOfEvent(event)
    if (reason) this.finishReason = reason
    if (event['type'] === 'response.output_item.added' || event['type'] === 'response.output_item.done') {
      if (isResponsesToolCall(event['item'])) this.sawResponsesToolCall = true
    }
    const output = asObject(event['response'])?.['output']
    if (Array.isArray(output) && output.some(isResponsesToolCall)) this.sawResponsesToolCall = true
  }

  /**
   * An event too large to parse even compacted, judged on the fields read
   * from it. Its content was not all read, so it counts as having some: what
   * was not read is never taken as absent. Only a `response.output` seen to
   * have no item in it carries none. It ends the stream only by an end
   * signal it was seen to carry. An error counts even in data that is not
   * whole JSON; anything else only in one whole object, as a parsed event.
   */
  private dispatchUnreadable(fields: OverflowEventFields, payloadError: boolean): void {
    const name = this.eventName.trim()
    const type = fields.type ?? name
    if (payloadError || isStreamErrorType(name)) {
      this.sawEvent = true
      this.hasError = true
      this.content.recognised = true
      this.ended = true
      return
    }
    if (!fields.closedObject) return
    this.sawEvent = true
    if (fields.hasResponseOutput) this.content.recognised = true
    if (fields.sawToolCall) this.sawResponsesToolCall = true
    // A `response.output` with no item in it (an opening event, whatever metadata it carries) has no answer.
    const mayCarryOutput = !fields.hasResponseOutput || fields.hasResponseOutputItems
    if (type === 'response.completed') {
      this.content.recognised = true
      if (mayCarryOutput) this.content.answered = true
      this.ended = true
      this.finishReason = this.sawResponsesToolCall ? 'tool_call' : 'stop'
      return
    }
    if (type === 'response.incomplete') {
      this.content.recognised = true
      if (mayCarryOutput) this.content.answered = true
      this.content.stopReason(fields.incompleteReason)
      this.ended = true
      this.finishReason = normalizeFinishReason(fields.incompleteReason) ?? 'other'
      return
    }
    if (type === 'message_stop') {
      this.anthropicStream = true
      this.ended = true
      return
    }
    if (type === 'message_delta') {
      this.anthropicStream = true
      this.content.stopReason(fields.anthropicStopReason)
      if (fields.anthropicStopReason !== null) {
        this.ended = true
        this.finishReason = normalizeFinishReason(fields.anthropicStopReason) ?? this.finishReason
      }
      return
    }
    if (fields.hasChoices) {
      // Recognised as `AnswerContent.chatChoice` would: a choice with a delta, a message or a legacy `text`.
      if (fields.choicesOverflowed || fields.choices.some((choice) => choice.recognised)) this.content.recognised = true
      this.content.answered = true
      if (fields.choicesOverflowed) this.choices.markOverflowed()
      for (const choice of fields.choices) {
        this.choices.feed(choice.index, choice.finishReason)
        this.content.stopReason(choice.finishReason)
        const reason = normalizeFinishReason(choice.finishReason)
        if (reason) this.finishReason = reason
      }
      return
    }
    if (typeof type === 'string' && ANTHROPIC_STREAM_EVENTS.has(type)) this.anthropicStream = true
    if (fields.sawToolCall) this.content.recognised = true
    if (mayCarryOutput || fields.sawToolCall) this.content.answered = true
  }
}

/**
 * An oversized event's data reports a failure: an error or `response.failed`
 * type, a top-level `error` object, or (`lineError`) one of its lines read on
 * its own, when the lines together are not one whole object.
 */
function hasOverflowPayloadError(fields: OverflowEventFields, lineError = false): boolean {
  return isStreamErrorType(fields.type) || fields.hasErrorObject || (lineError && !fields.closedObject)
}

/** One `data:` line, read on its own, is one whole JSON object that reports a failure. */
function isWholeObjectError(fields: OverflowEventFields): boolean {
  return fields.closedObject && hasOverflowPayloadError(fields)
}

/** One whole body read as a stream. */
export function summarizeStreamBody(contentType: string | undefined, body: Uint8Array): SseStreamSummary {
  const tracker = new SseStreamTracker(contentType)
  tracker.feed(body)
  return tracker.finish()
}

/**
 * True when a 2xx inference response carried no text, no refusal and no tool call. A
 * response cut off at the output cap is not judged: the request's own
 * max_tokens may have caused it.
 */
export function isEmptyAnswer(contentType: string | undefined, body: Uint8Array): boolean {
  if (isSseContentType(contentType)) return summarizeStreamBody(contentType, body).isEmpty
  if (body.length > MAX_INSPECTED_ANSWER_BYTES) return false
  const content = new AnswerContent()
  try {
    const parsed = asObject(JSON.parse(Buffer.from(body).toString('utf8')))
    if (parsed) content.feed(parsed)
  } catch {
    return false
  }
  return content.recognised && !content.answered && !content.truncated
}

/** Receipt failures that can only be the seller's: the signed response differs from what arrived. */
export function isSellerVerificationFailure(verificationError: string | null | undefined): boolean {
  return verificationError === 'response_hash_mismatch' || verificationError === 'invalid_signature'
}
