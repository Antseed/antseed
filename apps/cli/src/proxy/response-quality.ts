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
import { isStreamError, isStreamErrorType, parseJsonObject, SseLineScanner } from '@antseed/api-adapter'
import type { FinishReason } from '../telemetry/buyer.js'

type Json = Record<string, unknown>

/** Non-streamed bodies longer than this are not read: they count as answers. A stream is read whatever its length. */
const MAX_INSPECTED_ANSWER_BYTES = 4 * 1024 * 1024

/** The most characters one SSE event's data is buffered to; longer single events fail open (or use their `event:` name). */
const MAX_SSE_EVENT_CHARS = 4 * 1024 * 1024
/** The most chat choices a stream tracks; a stream with more is not judged on its choices. */
const MAX_TRACKED_CHOICES = 64
/** A field name longer than this is no field the tracker reads (`data`, `event`). */
const MAX_FIELD_NAME_CHARS = 16
/** The most characters of an `event:` name kept. */
const MAX_EVENT_NAME_CHARS = 128

/**
 * OpenAI Responses output item types that hand the turn back to the client to
 * run a tool. Built-in/hosted calls the API runs itself (web search, MCP) are not.
 */
const CLIENT_TOOL_CALL_TYPES = new Set([
  'function_call',
  'custom_tool_call',
  'computer_call',
  'local_shell_call',
  'shell_call',
  'apply_patch_call',
])

function asObject(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null
}

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function hasItems(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
}

/**
 * Extracts `text.slice(start, end)`, copying small slices of much larger chunks
 * so V8 `SlicedString` retention cannot pin megabytes of comments or whitespace
 * across chunks while an SSE event stays open.
 */
function detachSlice(text: string, start: number, end: number): string {
  const len = end - start
  if (len === 0) return ''
  const slice = start === 0 && end === text.length ? text : text.slice(start, end)
  return text.length >= 1024 && len * 4 < text.length ? Buffer.from(slice).toString() : slice
}

/** Accumulates what an answer contained, from a full JSON body or from stream events. */
class AnswerContent {
  recognised = false
  answered = false
  /** The answer stopped at the output cap: emptiness may be the request's max_tokens, not the seller. */
  truncated = false

  /** No text, no refusal and no tool call in a shape this reads, and not cut at the output cap. */
  get empty(): boolean {
    return this.recognised && !this.answered && !this.truncated
  }

  /** Adds what another reading found. */
  merge(other: AnswerContent): void {
    this.recognised ||= other.recognised
    this.answered ||= other.answered
    this.truncated ||= other.truncated
  }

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
      // Text, a refusal, a tool call, or output that is no text: audio, images.
      if (hasText(part['content']) || hasText(part['refusal']) || asObject(part['function_call'])
        || hasItems(part['tool_calls']) || asObject(part['audio']) || hasItems(part['images'])) this.answered = true
      if (Array.isArray(part['content']) && part['content'].some((block) => hasText(asObject(block)?.['text']))) this.answered = true
    }
    this.stopReason(choice['finish_reason'])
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
    // A call the model made (a function, a built-in or hosted tool, a generated image), or an approval it asks for.
    if (typeof type === 'string' && (type.endsWith('_call') || type === 'mcp_approval_request')) this.answered = true
    if (type === 'message' && Array.isArray(item['content'])
      && item['content'].some((part) => hasText(asObject(part)?.['text']) || hasText(asObject(part)?.['refusal']))) this.answered = true
  }

  stopReason(reason: unknown): void {
    if (reason === 'max_tokens' || reason === 'model_context_window_exceeded' || reason === 'length' || reason === 'max_output_tokens') this.truncated = true
    // Explicit non-empty stops (refusal, content filter, stop sequence, pause) are the model's own outcome.
    if (reason === 'refusal' || reason === 'content_filter' || reason === 'stop_sequence' || reason === 'pause_turn') this.answered = true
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
    if (hasText(responsesText(event))) {
      this.recognised = true
      this.answered = true
    }
    if (event['type'] === 'response.output_item.added' || event['type'] === 'response.output_item.done') {
      const item = asObject(event['item'])
      if (item) this.responsesItem(item)
    }
  }
}

/** The text or refusal a Responses stream event of a known type carries, a piece of it or all. */
function responsesText(event: Json): unknown {
  switch (event['type']) {
    case 'response.output_text.delta':
    case 'response.refusal.delta': return event['delta']
    case 'response.output_text.done': return event['text']
    case 'response.refusal.done': return event['refusal']
    case 'response.content_part.added':
    case 'response.content_part.done': {
      const part = asObject(event['part'])
      return part?.['type'] === 'output_text' ? part['text'] : part?.['type'] === 'refusal' ? part['refusal'] : null
    }
    default: return null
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

  /** Adds the choices of another reading. */
  merge(other: ChatChoices): void {
    for (const [index, finished] of other.finishedByIndex) this.feed(index, finished ? 'finished' : null)
    this.overflowed ||= other.overflowed
  }

  get ended(): boolean {
    return this.finishedByIndex.size > 0 && (this.overflowed || [...this.finishedByIndex.values()].every(Boolean))
  }
}

/** Nothing, or a text of only spaces. Anything else, in a shape this does not know too, is something. */
function isBlank(value: unknown): boolean {
  return typeof value === 'string' ? !hasText(value) : !value
}

/** A text or a refusal with nothing in it. A block of thinking or a tool call is some of the answer, even when empty. */
function isEmptyText(block: Json | null): boolean {
  const type = block?.['type']
  if (type === 'refusal') return isBlank(block?.['refusal'])
  return (type === 'text' || type === 'text_delta' || type === 'output_text') && isBlank(block?.['text'])
}

/** Events that open a stream, or close a part of one, and never carry any of the answer themselves. */
const FRAMING_EVENTS = new Set(['message_start', 'ping', 'content_block_stop', 'message_delta', 'response.created', 'response.queued', 'response.in_progress'])

/** The fields of a chat choice or its delta that hold text a client shows. */
const CHAT_TEXT_FIELDS = new Set(['content', 'refusal', 'text'])

/** Whether all `fields` of an object, `known` ones aside, are empty. */
function hasOnly(fields: Json, known: string[]): boolean {
  return Object.entries(fields).every(([key, value]) => known.includes(key) || (CHAT_TEXT_FIELDS.has(key) ? isBlank(value) : !value) || (Array.isArray(value) && value.length === 0))
}

/** Whether a streamed chat choice carries nothing of the answer. One without a delta can only say that the choice ended, and not that it was cut or refused. */
function isEmptyChoice(choice: Json | null): boolean {
  const delta = asObject(choice?.['delta'])
  if (delta) return hasOnly(delta, ['role'])
  const reason = normalizeFinishReason(choice?.['finish_reason'])
  return choice !== null && (reason === null || reason === 'stop' || reason === 'tool_call') && hasOnly(choice, ['index', 'finish_reason'])
}

/** Whether an event carries nothing of the answer: it frames the stream, or a text in it that is empty. */
function carriesNoAnswer(event: Json): boolean {
  if (Array.isArray(event['choices'])) return event['choices'].every((choice) => isEmptyChoice(asObject(choice)))
  switch (event['type']) {
    case 'content_block_start': return isEmptyText(asObject(event['content_block']))
    case 'content_block_delta': return isEmptyText(asObject(event['delta']))
    case 'response.content_part.added':
    case 'response.content_part.done': return isEmptyText(asObject(event['part']))
    case 'response.output_text.delta':
    case 'response.refusal.delta':
    case 'response.output_text.done':
    case 'response.refusal.done': return isBlank(responsesText(event))
    case 'response.output_item.added':
    case 'response.output_item.done': {
      const item = asObject(event['item'])
      if (item?.['type'] !== 'message') return isEmptyText(item)
      const content = item['content']
      return !content || (Array.isArray(content) && content.every((part) => isEmptyText(asObject(part))))
    }
    default: return typeof event['type'] === 'string' && FRAMING_EVENTS.has(event['type'])
  }
}

/** What an event does for its stream: more than frame it, and end it. One that does the first and not the second begins the answer. */
function classifyEvent(event: Json): { beyondFraming: boolean; ends: boolean } {
  return { beyondFraming: !carriesNoAnswer(event), ends: endsStream(event) }
}

/** Event types of an Anthropic message stream: one of them makes the stream recognised, even with no content block in it. */
const ANTHROPIC_STREAM_EVENTS = new Set(['message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop'])

function isAnthropicStreamType(type: unknown): boolean {
  return typeof type === 'string' && ANTHROPIC_STREAM_EVENTS.has(type)
}

function isAnthropicStreamEvent(event: Json): boolean {
  return isAnthropicStreamType(event['type'])
}

/**
 * The type an event has from its `event:` line, when its data leaves its own
 * out: only a name that is a stream event of a protocol this reads. `message`,
 * the name every SSE event has by default, says nothing of its data.
 */
function typeFromEventName(name: string): string | null {
  return name === 'ping' || name.startsWith('response.') || isAnthropicStreamType(name) || isStreamErrorType(name) ? name : null
}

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
    case 'model_context_window_exceeded':
      return 'length'
    case 'tool_calls':
    case 'function_call':
    case 'tool_use':
      return 'tool_call'
    case 'content_filter':
    case 'refusal':
      return reason.toLowerCase() as FinishReason
    default:
      return 'other'
  }
}

/** A Responses output item that hands a tool call back to the client. */
function isResponsesToolCall(item: unknown): boolean {
  const type = asObject(item)?.['type']
  return typeof type === 'string' && CLIENT_TOOL_CALL_TYPES.has(type)
}

/** The finish reason one JSON body or stream event carries, if any (telemetry only). */
function finishReasonOfEvent(event: Json): FinishReason | null {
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

function isSseContentType(contentType: string | undefined): boolean {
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
 * `answered`, unless all it sent are events known to carry none of an answer.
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
   * Anthropic stream with no content block at all is not judged, and all that
   * arrived is read: also a `data:` line that is one JSON object on its own,
   * in an event that is not one, or in a last event with no blank line after it.
   */
  readonly isEmpty: boolean
  /** True when the raw stream positively carried answer content (text, refusal, tool call, hosted tool call, audio, images, or an explicit non-empty stop reason). */
  readonly hasAnswer: boolean
  /** `hasAnswer` without what came in a last event with no blank line after it: that event was cut off. */
  readonly hasWholeAnswer: boolean
  /** Why the answer ended, for telemetry, read from all that arrived as `isEmpty` is; `unknown` when nothing said. */
  readonly finishReason: FinishReason
}

/**
 * The seller's verdict, checked in this order: `error`, `unfinished` (never
 * when the client left first, which is not the seller's doing), `empty`,
 * `other`.
 */
export function classifySellerStream(summary: SseStreamSummary, clientAborted: boolean): SellerStreamVerdict {
  if (summary.hasError) return 'error'
  if (!clientAborted && summary.streamState === 'unfinished') return 'unfinished'
  if (summary.isEmpty) return 'empty'
  return 'other'
}

/** The data of the event being read, decoded: none, `[DONE]`, a JSON object, or too large to buffer. */
type PendingData = { kind: 'json'; event: Json } | { kind: 'done' } | { kind: 'overflow' } | null

/** Text of one SSE event or `data:` line, capped at `MAX_SSE_EVENT_CHARS` and freed immediately on overflow. */
class BoundedText {
  text = ''
  overflowed = false

  append(source: string, start = 0, end = source.length): void {
    if (this.overflowed || start >= end) return
    let from = start
    // Skip leading whitespace while empty so whitespace-padded payloads (e.g. `[DONE]`) do not consume the cap.
    if (this.text.length === 0) {
      while (from < end && isAsciiWhitespace(source.charCodeAt(from))) from += 1
      if (from === end) return
    }
    if (this.text.length + (end - from) > MAX_SSE_EVENT_CHARS) {
      this.text = ''
      this.overflowed = true
      return
    }
    this.text += detachSlice(source, from, end)
  }

  reset(): void {
    this.text = ''
    this.overflowed = false
  }
}

/**
 * What the `data:` lines of one event amount to, each read on its own as one
 * JSON object: some sellers send one object per line with no blank line
 * between them, which is not one JSON event joined. It counts only when the
 * lines do not join into one object.
 */
type LineReading = {
  /** How the first `data:` line read on its own: standalone JSON, over the cap, or a non-JSON fragment (such as `{` of a pretty-printed object). */
  firstLineStatus: 'parsed' | 'overflowed' | 'other'
  /** At least one `data:` line parsed as a standalone JSON object. */
  parsedAny: boolean
  /** At least one completed non-empty, non-`[DONE]` line after the first failed to parse as JSON (distinguishes pretty-printed closing lines from line-delimited streams). */
  hasNonJsonLine: boolean
  /** One of them ends the stream: the `[DONE]` marker, or its protocol's end event. */
  ended: boolean
  /** One of them reports a failure. */
  error: boolean
  /** One of them was too large to buffer: unread content counts as present. */
  unread: boolean
  /** One of them does more than frame the stream, or is no JSON object at all. */
  beyondFraming: boolean
  /** One of them is an event that begins the answer, as `feedEvent` judges one sent on its own. */
  answerEvent: boolean
  /** One of them is an event of an Anthropic message stream. */
  anthropicStream: boolean
  choices: ChatChoices
  /** What they contain, `choices` included. */
  content: AnswerContent
  finishReason: FinishReason | null
}

/**
 * Reads one SSE stream as it arrives, a chunk at a time, in memory that does
 * not grow with the stream, for every check of it: whether it reported an
 * error, whether it ended with its protocol's end signal, whether it had any
 * text, and why it ended. Only complete events (ended by a blank line) say
 * whether the stream ended: one cut off before its blank line never finished
 * arriving. An error, text and a finish reason are read from all that
 * arrived. A body that is not SSE is not read, and counts as an answer.
 */
export class SseStreamTracker {
  private readonly sse: boolean
  private readonly decoder = new TextDecoder('utf-8', { fatal: false })
  private readonly lineScanner = new SseLineScanner()
  private readonly choices = new ChatChoices()
  /** What the complete events contained. */
  private readonly content = new AnswerContent(this.choices)
  /** What arrived in a last event with no blank line after it. */
  private readonly loose = new AnswerContent()
  private summary: SseStreamSummary | null = null
  private sawEvent = false
  private sawAnswerEvent = false
  /** A complete event did more than frame the stream, or is one this can't read: with none, nothing in it is of a format this does not know. */
  private beyondFraming = false
  private anthropicStream = false
  private ended = false
  private hasError = false
  private finishReason: FinishReason | null = null
  private sawResponsesToolCall = false
  private lineState: 'start' | 'event' | 'data' | 'ignore' = 'start'
  private fieldName = ''
  private expectOptionalSpace = false
  // The event being read.
  private eventName = ''
  /** The name its first `data:` line has when read on its own: the one before it or, without one, the first after it. An event read whole has the last. */
  private firstName = ''
  /** Its `data:` lines so far. */
  private dataLineCount = 0
  /** Their text, joined. */
  private readonly data = new BoundedText()
  /** The current `data:` line after the first, while it is read on its own. */
  private readonly line = new BoundedText()
  private readingLine = false
  /** Set once the event has a second line. */
  private lines: LineReading | null = null

  constructor(contentType: string | undefined) {
    this.sse = isSseContentType(contentType)
  }

  /** Whether the answer has begun, with no error before it: something arrived that does more than frame the stream. */
  get answerBegan(): boolean {
    return !this.sse || this.sawAnswerEvent || (!this.hasError && this.lines !== null && !this.lines.error && this.lines.content.answered)
  }

  /** Whether an error was read. While its event is still arriving it can turn out to be part of a larger one. */
  get failed(): boolean {
    return this.hasError || this.lines?.error === true
  }

  feed(chunk: Uint8Array): void {
    if (!this.sse || this.summary || chunk.length === 0) return
    const text = this.decoder.decode(chunk, { stream: true })
    if (text.length > 0) this.feedText(text)
  }

  /** Ends the stream and says what it amounted to; later calls return the same summary. */
  finish(): SseStreamSummary {
    if (this.summary) return this.summary
    if (!this.sse) return (this.summary = { hasError: false, streamState: 'answered', isEmpty: false, hasAnswer: false, hasWholeAnswer: false, finishReason: 'unknown' })
    const rest = this.decoder.decode()
    if (rest.length > 0) this.feedText(rest)
    // A last event cut off before its blank line did not arrive whole, but what it carried did.
    if (isStreamErrorType(this.eventName.trim())) this.hasError = true
    if (this.lineState === 'event') this.nameEarlierLines()
    this.finishCurrentDataLine(false)
    this.consumePendingEvent(this.eventName.trim(), false)
    this.data.reset()
    this.line.reset()
    this.lines = null
    const all = new AnswerContent()
    all.merge(this.content)
    all.merge(this.loose)
    return (this.summary = {
      hasError: this.hasError,
      streamState: this.streamState(),
      isEmpty: all.empty,
      hasAnswer: all.answered,
      hasWholeAnswer: this.content.answered,
      finishReason: this.finishReason ?? 'unknown',
    })
  }

  /** Whether what came is of no format this knows: that is taken as an answer. */
  private get unfamiliar(): boolean {
    return !(this.content.recognised || this.anthropicStream) && this.beyondFraming
  }

  private streamState(): StreamAnswerState {
    if (!this.sawEvent) return 'no_events'
    if (this.unfamiliar) return 'answered'
    if (!this.ended && !this.choices.ended) return 'unfinished'
    // A cut at the output cap is not judged empty: the request's own max_tokens may have caused it.
    return this.content.answered || this.content.truncated ? 'answered' : 'empty'
  }

  private feedText(text: string): void {
    this.lineScanner.push(text, (start, end, endsLine) => {
      if (start < end) this.lineText(text, start, end)
      if (endsLine) this.endLine()
    })
  }

  /** `text[start, end)`: part of the current line, with no line break in it. */
  private lineText(text: string, start: number, end: number): void {
    let i = start
    while (i < end) {
      if (this.lineState === 'ignore') return
      if (this.lineState === 'start') {
        let stop = i
        while (stop < end && text.charCodeAt(stop) !== 0x3a /* : */ && this.fieldName.length + (stop - i) <= MAX_FIELD_NAME_CHARS) stop += 1
        this.fieldName += detachSlice(text, i, stop)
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
        if (this.eventName.length === 0) {
          while (i < end && isAsciiWhitespace(text.charCodeAt(i))) i += 1
        }
        const room = MAX_EVENT_NAME_CHARS - this.eventName.length
        if (room > 0 && i < end) this.eventName += detachSlice(text, i, Math.min(end, i + room))
        return
      }
      this.data.append(text, i, end)
      if (this.readingLine) this.line.append(text, i, end)
      return
    }
  }

  private startField(): void {
    if (this.fieldName === 'data') {
      this.lineState = 'data'
      this.expectOptionalSpace = true
      if (this.dataLineCount === 0) this.firstName = this.eventName.trim()
      // The first line is read on its own once a second one shows the event has several.
      if (this.dataLineCount === 1) this.readFirstLine(this.data)
      if (this.dataLineCount > 0) this.data.append('\n')
      this.dataLineCount += 1
      this.readingLine = this.lines !== null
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
    else if (this.lineState === 'event') {
      if (isStreamErrorType(this.eventName.trim())) this.hasError = true
      this.nameEarlierLines()
    } else if (this.lineState === 'data') this.finishCurrentDataLine(true)
    this.lineState = 'start'
    this.fieldName = ''
    this.expectOptionalSpace = false
  }

  /** An `event:` line has ended: with none before it, its name is also that of the lines already read, so they are read again. */
  private nameEarlierLines(): void {
    if (this.firstName !== '') return
    this.firstName = this.eventName.trim()
    if (!this.lines || this.data.overflowed) return
    for (const [i, text] of this.data.text.split('\n').entries()) {
      const line = new BoundedText()
      line.append(text)
      if (i === 0) this.readFirstLine(line)
      else this.readLine(line, true, this.firstName)
    }
  }

  /** The data of the event being read, decoded. */
  private readPendingData(): PendingData {
    if (this.dataLineCount === 0) return null
    if (this.data.overflowed) return { kind: 'overflow' }
    const payload = this.data.text.trim()
    if (payload === '[DONE]') return { kind: 'done' }
    const event = payload.startsWith('{') ? parseJsonObject(payload) : null
    return event ? { kind: 'json', event } : null
  }

  /** A blank line: the event read so far is complete. */
  private dispatch(): void {
    this.consumePendingEvent(this.eventName.trim(), true)
    // What came with the end is judged when the stream is over.
    if (this.unfamiliar && !this.ended && !this.hasError) this.sawAnswerEvent = true
    this.eventName = ''
    this.firstName = ''
    this.dataLineCount = 0
    this.readingLine = false
    this.lines = null
    this.data.reset()
    this.line.reset()
  }

  /**
   * Resolves the event buffered so far: complete when `closed` (ended by a blank
   * line), trailing at EOF otherwise. Complete events drive end-signal and
   * stream-state checks; trailing/line-delimited events still contribute errors,
   * text presence, and finish reasons.
   */
  private consumePendingEvent(name: string, closed: boolean): void {
    const pending = this.readPendingData()
    if (pending?.kind === 'json') {
      if (isStreamError(pending.event)) this.hasError = true
      if (closed) {
        this.feedEvent(pending.event, name)
      } else {
        const event = typedEvent(pending.event, name)
        this.loose.feed(event)
        this.finishReason = finishReasonOfEvent(event) ?? this.finishReason
      }
      return
    }
    if (pending?.kind === 'done') {
      if (closed) this.ended = true
      return
    }
    if (this.linesStandAlone(pending, name)) {
      const lines = this.lines
      if (closed) this.beyondFraming ||= lines ? lines.beyondFraming : !FRAMING_EVENTS.has(name) && this.data.text.trim() !== ''
      if (!lines) return
      if (lines.error) this.hasError = true
      this.finishReason = lines.finishReason ?? this.finishReason
      const content = closed ? this.content : this.loose
      content.merge(lines.content)
      if (lines.unread) content.answered = true
      if (!closed) return
      // Complete lines say as much as complete events: one too large to read ends the stream, as such an event does.
      this.choices.merge(lines.choices)
      this.anthropicStream ||= lines.anthropicStream
      this.ended ||= lines.ended || lines.unread
      // The lines are gone now: an answer that began in them, with no error in them or before, has begun for good.
      if (!this.hasError && (lines.content.answered || lines.unread || lines.answerEvent)) this.sawAnswerEvent = true
      return
    }
    if (pending?.kind === 'overflow') {
      if (closed) this.dispatchOverflow(name)
      else this.loose.answered = true
    }
  }

  /**
   * The event's lines, each read on its own, count when the event did not parse
   * as one whole object. On an overflowed unnamed event, require that line 1
   * itself was standalone JSON or overflowed (with no completed non-JSON closing
   * line like `]}`), so an oversized pretty-printed multiline JSON object never
   * mistakes a nested `{"error":...}` line for a top-level stream error.
   */
  private linesStandAlone(pending: PendingData, eventName: string): boolean {
    if (pending === null) return true
    if (pending.kind !== 'overflow' || typeFromEventName(eventName) !== null) return false
    const lines = this.lines
    if (!lines || !lines.parsedAny) return false
    if (lines.firstLineStatus === 'parsed') return true
    return lines.firstLineStatus === 'overflowed' && !lines.hasNonJsonLine
  }

  /** The current `data:` line has ended: read it on its own and release its buffer. */
  private finishCurrentDataLine(completedLine: boolean): void {
    if (!this.readingLine) return
    this.readingLine = false
    this.readLine(this.line, completedLine, this.eventName.trim())
    this.line.reset()
  }

  /** Starts reading the event's lines on their own, with the first, and records whether it parsed, overflowed, or was a fragment. */
  private readFirstLine(line: BoundedText): void {
    const choices = new ChatChoices()
    const lines: LineReading = {
      firstLineStatus: 'other',
      parsedAny: false,
      hasNonJsonLine: false,
      ended: false,
      error: false,
      unread: false,
      beyondFraming: false,
      answerEvent: false,
      anthropicStream: false,
      choices,
      content: new AnswerContent(choices),
      finishReason: null,
    }
    this.lines = lines
    if (line.overflowed) {
      lines.firstLineStatus = 'overflowed'
      lines.unread = true
      return
    }
    lines.firstLineStatus = this.readLine(line, false, this.firstName) ? 'parsed' : 'other'
  }

  /**
   * One `data:` line of an event with several, read on its own as one JSON
   * object (or `[DONE]`). Lines over `MAX_SSE_EVENT_CHARS` are intentionally
   * left unread (matching the 4 MiB cap on single events and whole JSON bodies)
   * so assistant text inside an oversized line cannot forge a finish reason or error.
   * `name`, from its `event:` line, is the type of one without its own.
   */
  private readLine(line: BoundedText, trackNonJson: boolean, name: string): boolean {
    const lines = this.lines
    if (!lines) return false
    if (line.overflowed) {
      lines.unread = true
      return false
    }
    const text = line.text.trim()
    if (text === '') return false
    if (text === '[DONE]') {
      lines.ended = true
      return false
    }
    // Not a whole JSON object on its own: part of one event spread over lines.
    const data = text.startsWith('{') ? parseJsonObject(text) : null
    if (!data) {
      if (!FRAMING_EVENTS.has(name)) lines.beyondFraming = true
      if (trackNonJson) lines.hasNonJsonLine = true
      return false
    }
    const event = typedEvent(data, name)
    const { beyondFraming, ends } = classifyEvent(event)
    lines.parsedAny = true
    if (beyondFraming) lines.beyondFraming = true
    if (beyondFraming && !ends) lines.answerEvent = true
    if (isStreamError(event)) lines.error = true
    if (isAnthropicStreamEvent(event)) lines.anthropicStream = true
    if (ends) lines.ended = true
    lines.content.feed(event)
    lines.finishReason = finishReasonOfEvent(event) ?? lines.finishReason
    return true
  }

  /** One parsed event of the stream. */
  private feedEvent(data: Json, eventName: string): void {
    const event = typedEvent(data, eventName)
    const { beyondFraming, ends } = classifyEvent(event)
    this.sawEvent = true
    if (beyondFraming) this.beyondFraming = true
    if (beyondFraming && !ends && !this.hasError) this.sawAnswerEvent = true
    if (isAnthropicStreamEvent(event)) this.anthropicStream = true
    this.content.feed(event)
    if (ends) this.ended = true
    const reason = finishReasonOfEvent(event)
    if (reason) this.finishReason = reason
    if (event['type'] === 'response.output_item.added' || event['type'] === 'response.output_item.done') {
      if (isResponsesToolCall(event['item'])) this.sawResponsesToolCall = true
    }
    const output = asObject(event['response'])?.['output']
    if (Array.isArray(output) && output.some(isResponsesToolCall)) this.sawResponsesToolCall = true
  }

  /**
   * A complete single event larger than `MAX_SSE_EVENT_CHARS`: judged by its
   * SSE `event:` name when known, otherwise fails open so an unreadable event
   * never falsely blames its seller.
   */
  private dispatchOverflow(eventName: string): void {
    if (isStreamErrorType(eventName)) {
      this.hasError = true
      this.sawEvent = true
      if (eventName === 'response.failed') {
        this.content.recognised = true
        this.ended = true
      }
      return
    }
    const type = typeFromEventName(eventName)
    this.sawEvent = true
    if (type === 'response.completed') {
      this.content.recognised = true
      this.content.answered = true
      this.ended = true
      this.finishReason = this.sawResponsesToolCall ? 'tool_call' : 'stop'
      return
    }
    if (type === 'response.incomplete') {
      this.content.recognised = true
      this.content.answered = true
      this.ended = true
      this.finishReason = 'other'
      return
    }
    if (type === 'message_stop') {
      this.anthropicStream = true
      this.ended = true
      return
    }
    if (type !== null) {
      if (isAnthropicStreamType(type)) this.anthropicStream = true
      if (type.startsWith('response.')) this.content.recognised = true
      if (type !== 'response.created' && type !== 'response.in_progress' && type !== 'message_start') {
        this.content.answered = true
      }
      return
    }
    this.content.answered = true
    this.ended = true
  }
}

/** One parsed event with its type: its own, or the one its `event:` line gives it (`typeFromEventName`). */
function typedEvent(data: Json, eventName: string): Json {
  if (typeof data['type'] === 'string') return data
  const type = typeFromEventName(eventName)
  return type === null ? data : { ...data, type }
}

/** One whole body read as a stream. */
export function summarizeStreamBody(contentType: string | undefined, body: Uint8Array): SseStreamSummary {
  const tracker = new SseStreamTracker(contentType)
  tracker.feed(body)
  return tracker.finish()
}

/** Whether an answer is empty (`SseStreamSummary.isEmpty`), whether it positively answered, and why it ended. */
type AnswerReading = Pick<SseStreamSummary, 'isEmpty' | 'hasAnswer' | 'finishReason'>

/** One whole JSON body. One that is not a JSON object, or is longer than is read, counts as an answer that does not say why it ended. */
function readJsonBody(body: Uint8Array): AnswerReading {
  const parsed = body.length > MAX_INSPECTED_ANSWER_BYTES ? null : parseJsonObject(body)
  if (!parsed) return { isEmpty: false, hasAnswer: false, finishReason: 'unknown' }
  const content = new AnswerContent()
  content.feed(parsed)
  return { isEmpty: content.empty, hasAnswer: content.answered, finishReason: finishReasonOfEvent(parsed) ?? 'unknown' }
}

/** One whole body: a stream is read as one whatever its length, any other body as JSON. */
export function readAnswerBody(contentType: string | undefined, body: Uint8Array): AnswerReading {
  return isSseContentType(contentType) ? summarizeStreamBody(contentType, body) : readJsonBody(body)
}

/**
 * True when a 2xx inference response carried no text, no refusal and no tool call. A
 * response cut off at the output cap is not judged: the request's own
 * max_tokens may have caused it.
 */
export function isEmptyAnswer(contentType: string | undefined, body: Uint8Array): boolean {
  return readAnswerBody(contentType, body).isEmpty
}

/**
 * The summary of a reply that came over the streaming transport, sent with
 * `contentType`. One that was no SSE stream (sent as another type, or with no
 * content type and no SSE event in it) may be one whole JSON body, which an
 * upstream sends when it does not stream: whether it is empty and why it
 * ended are then read from `body` as from any JSON body.
 */
export function summarizeStreamedReply(
  contentType: string | undefined,
  summary: SseStreamSummary,
  body: { byteLength: number; read: () => Uint8Array },
): SseStreamSummary {
  const stream = contentType ? isSseContentType(contentType) : summary.streamState !== 'no_events'
  if (stream) return summary
  const whole = body.byteLength > MAX_INSPECTED_ANSWER_BYTES
    ? { isEmpty: false, hasAnswer: false, finishReason: 'unknown' as const }
    : readJsonBody(body.read())
  return {
    ...summary,
    isEmpty: summary.isEmpty || whole.isEmpty,
    hasAnswer: summary.hasAnswer || whole.hasAnswer,
    hasWholeAnswer: summary.hasWholeAnswer || whole.hasAnswer,
    finishReason: summary.finishReason === 'unknown' ? whole.finishReason : summary.finishReason,
  }
}

/** Receipt failures that can only be the seller's: the signed response differs from what arrived. */
export function isSellerVerificationFailure(verificationError: string | null | undefined): boolean {
  return verificationError === 'response_hash_mismatch' || verificationError === 'invalid_signature'
}
