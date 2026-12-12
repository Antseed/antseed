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
import {
  classifyPreContentEvent,
  extractStreamErrorDetails,
  isSseContentType,
  isStreamError,
  isStreamErrorType,
  parseJsonObject,
  SseLineScanner,
  type PreContentEventKind,
  type PreContentState,
  type StreamErrorDetails,
} from '@antseed/api-adapter'
import type { FinishReason } from '../telemetry/buyer.js'

export { isSseContentType, type PreContentState, type StreamErrorDetails }

/**
 * Whether a stream carried an explicit upstream error event: `none`; an
 * `event: error` (or `event: response.failed`) name whose payload has not been
 * read yet, so its cause is not known; or `observed`, its payload read (which
 * may still carry no code, or not be JSON at all). It only keeps held bytes
 * while an error's payload is on its way; who caused a failure is read from
 * `errorDetails`, which only a structured JSON error payload sets.
 */
export type ExplicitStreamError = 'none' | 'awaiting-payload' | 'observed'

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

  get ended(): boolean {
    return this.finishedByIndex.size > 0 && (this.overflowed || [...this.finishedByIndex.values()].every(Boolean))
  }
}

/** Event types of an Anthropic message stream: one of them makes the stream recognised, even with no content block in it. */
const ANTHROPIC_STREAM_EVENTS = new Set(['message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop'])

/**
 * The type an event has from its `event:` line, when its data leaves its own
 * out: only a name that is a stream event of a protocol this reads. `message`,
 * the name every SSE event has by default, says nothing of its data.
 */
function typeFromEventName(name: string): string | null {
  return name.startsWith('response.') || ANTHROPIC_STREAM_EVENTS.has(name) || isStreamErrorType(name) ? name : null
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
   * Anthropic stream with no content block at all is not judged, and all that
   * arrived is read: also a `data:` line that is one JSON object on its own,
   * in an event that is not one, or in a last event with no blank line after it.
   */
  readonly isEmpty: boolean
  /** True when the raw stream positively carried answer content (text, refusal, tool call, hosted tool call, audio, images, or an explicit non-empty stop reason). */
  readonly hasAnswer: boolean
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
  /** One of them was the `[DONE]` marker. */
  sawDone: boolean
  /** One of them reports a failure. */
  error: boolean
  /** One of them was too large to buffer: unread content counts as present. */
  unread: boolean
  /** One of them carried content-bearing model output. */
  sawContent: boolean
  /** One of them was a clean terminal non-error event. */
  sawTerminal: boolean
  /** One of them was an unrecognized JSON object (fail open). */
  sawUnrecognized: boolean
  /** First non-opening transition seen in line order so content before error commits cleanly. */
  firstTransition: 'content' | 'terminal' | 'done' | 'unrecognized' | 'failed' | null
  /** First structured error details seen on any line. */
  errorDetails: StreamErrorDetails | null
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
  /** What arrived outside a complete event: in lines read on their own, and in a last event with no blank line after it. */
  private readonly loose = new AnswerContent()
  private summary: SseStreamSummary | null = null
  private sawEvent = false
  private anthropicStream = false
  private ended = false
  private hasError = false
  private _preContentState: PreContentState
  private _sawContent = false
  private _errorDetails: StreamErrorDetails | null = null
  private _explicitError: ExplicitStreamError = 'none'
  private finishReason: FinishReason | null = null
  private sawResponsesToolCall = false
  private lineState: 'start' | 'event' | 'data' | 'ignore' = 'start'
  private fieldName = ''
  private expectOptionalSpace = false
  // The event being read.
  private eventName = ''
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
    this._preContentState = this.sse ? 'holding' : 'commit'
  }

  get preContentState(): PreContentState {
    return this._preContentState
  }

  get sawContent(): boolean {
    return this._sawContent
  }

  get errorDetails(): StreamErrorDetails | null {
    return this._errorDetails
  }

  /** Whether an explicit upstream error was seen, and whether its payload (and so its cause) was read. */
  get explicitError(): ExplicitStreamError {
    return this._errorDetails !== null ? 'observed' : this._explicitError
  }

  private markPreContentCommit(fromContent: boolean): void {
    if (this._preContentState === 'failed') return
    if (fromContent) this._sawContent = true
    if (this._preContentState === 'holding') this._preContentState = 'commit'
  }

  private markPreContentFailed(): void {
    if (this._preContentState === 'holding') this._preContentState = 'failed'
  }

  private applyPreContentKind(kind: PreContentEventKind): void {
    if (kind === 'failed') {
      this.markPreContentFailed()
      return
    }
    if (kind === 'content') {
      this.markPreContentCommit(true)
      return
    }
    if (kind === 'terminal' || kind === 'unrecognized') {
      this.markPreContentCommit(false)
    }
  }

  feed(chunk: Uint8Array): void {
    if (!this.sse || this.summary || chunk.length === 0) return
    const text = this.decoder.decode(chunk, { stream: true })
    if (text.length > 0) this.feedText(text)
  }

  /** Ends the stream and says what it amounted to; later calls return the same summary. */
  finish(): SseStreamSummary {
    if (this.summary) return this.summary
    if (!this.sse) return (this.summary = { hasError: false, streamState: 'answered', isEmpty: false, hasAnswer: false, finishReason: 'unknown' })
    const rest = this.decoder.decode()
    if (rest.length > 0) this.feedText(rest)
    // A last event cut off before its blank line did not arrive whole, but what it carried did.
    // A truncated trailing field name at EOF after a recognized SSE opening event stays held.
    if (this.lineState === 'start' && this.fieldName !== '' && !this.sawEvent) this.markPreContentCommit(false)
    const name = this.eventName.trim()
    if (isStreamErrorType(name)) {
      this.hasError = true
      this.markPreContentFailed()
    }
    this.finishCurrentDataLine(false)
    this.consumePendingEvent(name, false)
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
      finishReason: this.finishReason ?? 'unknown',
    })
  }

  private streamState(): StreamAnswerState {
    if (!this.sawEvent) return 'no_events'
    if (!(this.content.recognised || this.anthropicStream)) return 'answered'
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
          this.markPreContentCommit(false)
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
      // The first line is read on its own once a second one shows the event has several.
      if (this.dataLineCount === 1) {
        this.lines = {
          firstLineStatus: 'other',
          parsedAny: false,
          hasNonJsonLine: false,
          sawDone: false,
          error: false,
          unread: false,
          sawContent: false,
          sawTerminal: false,
          sawUnrecognized: false,
          firstTransition: null,
          errorDetails: null,
          content: new AnswerContent(),
          finishReason: null,
        }
        this.readFirstLine(this.data)
      }
      if (this.dataLineCount > 0) this.data.append('\n')
      this.dataLineCount += 1
      this.readingLine = this.lines !== null
    } else if (this.fieldName === 'event') {
      this.lineState = 'event'
      this.expectOptionalSpace = true
      this.eventName = ''
    } else if (this.fieldName === '' || this.fieldName === 'id' || this.fieldName === 'retry') {
      // A comment (`:` first), or a standard SSE metadata field this does not read.
      this.lineState = 'ignore'
    } else {
      // Unknown field name: fail open so non-SSE or custom bodies are not held.
      this.lineState = 'ignore'
      this.markPreContentCommit(false)
    }
  }

  private endLine(): void {
    if (this.lineState === 'start' && this.fieldName === '') this.dispatch()
    else if (this.lineState === 'start') this.markPreContentCommit(false)
    else if (this.lineState === 'event' && isStreamErrorType(this.eventName.trim())) {
      this.hasError = true
      // The event's `data:` lines, which say what the error was, may arrive in a later chunk.
      if (this._explicitError === 'none') this._explicitError = 'awaiting-payload'
      this.markPreContentFailed()
    } else if (this.lineState === 'data') this.finishCurrentDataLine(true)
    this.lineState = 'start'
    this.fieldName = ''
    this.expectOptionalSpace = false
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
    this.eventName = ''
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
    this.readPendingEvent(name, closed)
    // The event is complete (or the stream ended): an error it reported has been read whole.
    if (this.hasError) this._explicitError = 'observed'
  }

  private readPendingEvent(name: string, closed: boolean): void {
    const isNamedError = isStreamErrorType(name)
    if (isNamedError) {
      this.hasError = true
      this.markPreContentFailed()
    }
    const pending = this.readPendingData()
    if (pending?.kind === 'json') {
      const event = typedEvent(pending.event, name)
      if (isStreamError(event) || isNamedError) {
        this.hasError = true
        this._errorDetails ??= extractStreamErrorDetails(event, name)
        this.markPreContentFailed()
      } else if (this._preContentState === 'holding' || !this._sawContent) {
        // The event as sent, with its `event:` name beside it, exactly as the seller's
        // billing inspector reads it: both must agree on every frame.
        this.applyPreContentKind(classifyPreContentEvent(pending.event, name))
      }
      if (closed) {
        this.feedTypedEvent(event)
      } else {
        this.loose.feed(event)
        this.finishReason = finishReasonOfEvent(event) ?? this.finishReason
      }
      return
    }
    if (pending?.kind === 'done') {
      if (closed) {
        this.ended = true
        this.markPreContentCommit(false)
      }
      return
    }
    if (this.linesStandAlone(pending, name)) {
      const lines = this.lines
      if (!lines) {
        // Single non-JSON data line (e.g. `data: partial\n\n`): fail open unless this is a named error event
        // or a truncated trailing line at EOF after a recognized SSE opening event.
        if (this.dataLineCount > 0 && !this.hasError && !isNamedError && this.data.text.trim().length > 0 && (closed || !this.sawEvent)) {
          this.markPreContentCommit(false)
        }
        return
      }
      if (lines.sawContent && this._preContentState !== 'failed') this._sawContent = true
      if (lines.error) {
        this.hasError = true
        this._errorDetails ??= lines.errorDetails
      }
      if (closed && lines.sawDone) this.ended = true
      this.loose.merge(lines.content)
      if (lines.unread) this.loose.answered = true
      this.finishReason = lines.finishReason ?? this.finishReason
      // Apply pre-content state in arrival order: content/terminal/fail-open (or closed [DONE])
      // before a later error line commits cleanly (mid-stream error, not pre-content failure).
      if (lines.firstTransition === 'content') {
        this.markPreContentCommit(true)
      } else if (lines.firstTransition === 'terminal' || lines.firstTransition === 'unrecognized') {
        this.markPreContentCommit(false)
      } else if (lines.firstTransition === 'done' && closed) {
        this.markPreContentCommit(false)
      } else if (lines.firstTransition === 'failed' || lines.error || isNamedError) {
        this.markPreContentFailed()
      } else if (lines.sawContent || lines.unread) {
        this.markPreContentCommit(lines.sawContent)
      } else if (!this.hasError && ((closed && lines.sawDone) || lines.sawTerminal || lines.finishReason !== null || lines.sawUnrecognized || ((closed || !this.sawEvent) && !lines.parsedAny && !lines.sawDone))) {
        this.markPreContentCommit(false)
      }
      return
    }
    if (pending?.kind === 'overflow') {
      if (!isNamedError) this.markPreContentCommit(false)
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
    this.readLine(this.line, completedLine)
    this.line.reset()
  }

  /** Reads the event's first `data:` line on its own and records whether it parsed, overflowed, or was a fragment. */
  private readFirstLine(line: BoundedText): void {
    const lines = this.lines
    if (!lines) return
    if (line.overflowed) {
      lines.firstLineStatus = 'overflowed'
      lines.unread = true
      return
    }
    const parsed = this.readLine(line, false)
    lines.firstLineStatus = parsed ? 'parsed' : 'other'
    // A second `data:` line started after a complete standalone JSON first line
    // on an unnamed event: this is a line-delimited SSE stream, so apply its
    // pre-content transition eagerly instead of waiting for a blank line.
    if (parsed && typeFromEventName(this.eventName.trim()) === null && lines.firstTransition && lines.firstTransition !== 'done') {
      if (lines.errorDetails) this._errorDetails ??= lines.errorDetails
      this.applyPreContentKind(lines.firstTransition)
    }
  }

  /**
   * One `data:` line of an event with several, read on its own as one JSON
   * object (or `[DONE]`). Lines over `MAX_SSE_EVENT_CHARS` are intentionally
   * left unread (matching the 4 MiB cap on single events and whole JSON bodies)
   * so assistant text inside an oversized line cannot forge a finish reason or error.
   */
  private readLine(line: BoundedText, trackNonJson: boolean): boolean {
    const lines = this.lines
    if (!lines) return false
    if (line.overflowed) {
      lines.unread = true
      return false
    }
    const text = line.text.trim()
    if (text === '') return false
    if (text === '[DONE]') {
      lines.sawDone = true
      lines.firstTransition ??= 'done'
      return false
    }
    // Not a whole JSON object on its own: part of one event spread over lines.
    const event = text.startsWith('{') ? parseJsonObject(text) : null
    if (!event) {
      if (trackNonJson) lines.hasNonJsonLine = true
      return false
    }
    lines.parsedAny = true
    const eventName = this.eventName.trim()
    // With the event's `event:` name beside it, as the seller's billing inspector reads each line.
    const kind = classifyPreContentEvent(event, eventName)
    if (kind === 'failed') {
      lines.error = true
      lines.errorDetails ??= extractStreamErrorDetails(event, eventName)
      lines.firstTransition ??= 'failed'
    } else if (kind === 'content') {
      lines.sawContent = true
      lines.firstTransition ??= 'content'
    } else if (kind === 'terminal') {
      lines.sawTerminal = true
      lines.firstTransition ??= 'terminal'
    } else if (kind === 'unrecognized') {
      lines.sawUnrecognized = true
      lines.firstTransition ??= 'unrecognized'
    }
    if (lines.firstLineStatus === 'parsed' && typeFromEventName(eventName) === null && lines.firstTransition !== 'done') {
      if (kind === 'failed' && lines.errorDetails) this._errorDetails ??= lines.errorDetails
      if (kind !== 'opening') this.applyPreContentKind(kind)
    }
    lines.content.feed(event)
    lines.finishReason = finishReasonOfEvent(event) ?? lines.finishReason
    return true
  }

  /** One parsed event of the stream, already typed with its `event:` name if needed. */
  private feedTypedEvent(event: Json): void {
    this.sawEvent = true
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
      if (ANTHROPIC_STREAM_EVENTS.has(type)) this.anthropicStream = true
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
    finishReason: summary.finishReason === 'unknown' ? whole.finishReason : summary.finishReason,
  }
}

/** Receipt failures that can only be the seller's: the signed response differs from what arrived. */
export function isSellerVerificationFailure(verificationError: string | null | undefined): boolean {
  return verificationError === 'response_hash_mismatch' || verificationError === 'invalid_signature'
}
