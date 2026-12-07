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
import type { FinishReason } from '../telemetry/buyer.js'

type Json = Record<string, unknown>

/** Non-streamed bodies longer than this are not read: they count as answers. A stream is read whatever its length. */
export const MAX_INSPECTED_ANSWER_BYTES = 4 * 1024 * 1024

/** The most characters one SSE event's data is kept to as it arrives; a longer one is compacted (`OverflowJsonCompactor`). */
const MAX_SSE_EVENT_CHARS = 64 * 1024
/** The most characters of each JSON string a compacted event keeps. */
const MAX_COMPACT_STRING_CHARS = 128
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
    if (type === 'function_call' || type === 'custom_tool_call' || type === 'image_generation_call') this.answered = true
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
        this.choices?.feed(parsed)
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

/** An event that reports a failure: an Anthropic or Responses error event, or a chunk carrying an `error` object. */
function isErrorEvent(event: Json): boolean {
  return event['type'] === 'error' || event['type'] === 'response.failed' || asObject(event['error']) !== null
}

/**
 * The choices of a chat stream: it has ended when each choice in it has its finish reason (`length` included).
 * One with more choices than it tracks is taken as ended: it is not judged on them.
 */
class ChatChoices {
  /** Whether each choice seen has finished; a later chunk never reopens a finished one. */
  private readonly finishedByIndex = new Map<number, boolean>()
  private overflowed = false

  /** One choice of a streamed chunk. */
  feed(choice: Json): void {
    const index = typeof choice['index'] === 'number' ? choice['index'] : 0
    if (!this.finishedByIndex.has(index) && this.finishedByIndex.size >= MAX_TRACKED_CHOICES) {
      this.overflowed = true
      return
    }
    if (typeof choice['finish_reason'] === 'string') this.finishedByIndex.set(index, true)
    else if (!this.finishedByIndex.has(index)) this.finishedByIndex.set(index, false)
  }

  get ended(): boolean {
    return this.finishedByIndex.size > 0 && (this.overflowed || [...this.finishedByIndex.values()].every(Boolean))
  }
}

/** Event types of an Anthropic message stream: one of them makes the stream recognised, even with no content block in it. */
const ANTHROPIC_STREAM_EVENTS = new Set(['message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop'])

/** Maps one provider reason onto the fixed set. */
export function normalizeFinishReason(reason: unknown): FinishReason | null {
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
  const type = asObject(item)?.['type']
  return type === 'function_call' || type === 'custom_tool_call'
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

const STRING_SPECIAL = /["\\]/g
const NON_WHITESPACE = /\S/g

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** The character one JSON escape (`\n`, `\u00e9`, ...) stands for; an invalid one stands for a visible character. */
function decodeJsonEscape(escape: string): string {
  switch (escape[1]) {
    case 'n': return '\n'
    case 'r': return '\r'
    case 't': return '\t'
    case 'f': return '\f'
    case 'b': return '\b'
    case 'u': {
      const code = Number.parseInt(escape.slice(2), 16)
      return Number.isNaN(code) ? 'x' : String.fromCharCode(code)
    }
    default: return escape[1] ?? 'x'
  }
}

/**
 * The data of one SSE event too long to keep whole (a Responses API last
 * event repeats the whole answer), reduced as it arrives to the same JSON with
 * every string cut to its first `MAX_COMPACT_STRING_CHARS` characters and no
 * whitespace between tokens. A string that had text keeps having text, and one
 * of only whitespace stays so. Strings are followed exactly, escapes included,
 * so JSON-looking text inside one stays inside it. Past `MAX_SSE_EVENT_CHARS`
 * of compacted output it stops: `output` is then a cut-off prefix.
 */
class OverflowJsonCompactor {
  output = ''
  overflowed = false
  private inString = false
  /** A backslash escape inside a string, read so far. */
  private escape = ''
  /** Characters (or escapes) kept of the current string. */
  private kept = 0
  private keptHasNonWhitespace = false
  private discardedHasNonWhitespace = false
  private lastKeptHighSurrogate = false

  write(text: string): void {
    let i = 0
    while (i < text.length && !this.overflowed) {
      if (!this.inString) {
        const char = text[i]!
        i += 1
        if (char === ' ' || char === '\n' || char === '\r' || char === '\t') continue
        this.emit(char)
        if (char === '"') this.openString()
        continue
      }
      if (this.escape !== '') {
        this.escape += text[i]!
        i += 1
        if ((this.escape.length === 2 && this.escape[1] !== 'u') || this.escape.length === 6) {
          this.stringUnit(this.escape, decodeJsonEscape(this.escape))
          this.escape = ''
        }
        continue
      }
      // Plain characters up to the next quote or backslash.
      STRING_SPECIAL.lastIndex = i
      const special = STRING_SPECIAL.exec(text)
      const stop = special ? special.index : text.length
      if (stop > i) this.stringRun(text, i, stop)
      if (!special) return
      i = stop + 1
      if (special[0] === '"') this.closeString()
      else this.escape = '\\'
    }
  }

  private emit(text: string): void {
    if (this.overflowed) return
    if (this.output.length + text.length > MAX_SSE_EVENT_CHARS) {
      this.overflowed = true
      return
    }
    this.output += text
  }

  private openString(): void {
    this.inString = true
    this.kept = 0
    this.keptHasNonWhitespace = false
    this.discardedHasNonWhitespace = false
    this.lastKeptHighSurrogate = false
  }

  private closeString(): void {
    // A string whose text all fell past the cut still has text.
    if (!this.keptHasNonWhitespace && this.discardedHasNonWhitespace) this.emit('x')
    this.emit('"')
    this.inString = false
  }

  /** `text[start, stop)`: plain string characters. */
  private stringRun(text: string, start: number, stop: number): void {
    let keepEnd = Math.min(stop, start + Math.max(0, MAX_COMPACT_STRING_CHARS - this.kept))
    // Never split a surrogate pair at the cut.
    const pairOpen = keepEnd > start ? isHighSurrogate(text.charCodeAt(keepEnd - 1)) : this.lastKeptHighSurrogate
    if (keepEnd < stop && pairOpen && isLowSurrogate(text.charCodeAt(keepEnd))) keepEnd += 1
    if (keepEnd > start) {
      const kept = text.slice(start, keepEnd)
      this.emit(kept)
      this.kept += kept.length
      if (!this.keptHasNonWhitespace && /\S/.test(kept)) this.keptHasNonWhitespace = true
      this.lastKeptHighSurrogate = isHighSurrogate(kept.charCodeAt(kept.length - 1))
    }
    if (keepEnd < stop) {
      this.lastKeptHighSurrogate = false
      if (!this.keptHasNonWhitespace && !this.discardedHasNonWhitespace) {
        // The quote or backslash at `stop` is not whitespace, so this never reads past it.
        NON_WHITESPACE.lastIndex = keepEnd
        const found = NON_WHITESPACE.exec(text)
        if (found && found.index < stop) this.discardedHasNonWhitespace = true
      }
    }
  }

  /** One escape in a string, kept whole or not at all. */
  private stringUnit(escape: string, decoded: string): void {
    const code = decoded.charCodeAt(0)
    const visible = !/\s/.test(decoded)
    if (this.kept < MAX_COMPACT_STRING_CHARS || (this.lastKeptHighSurrogate && isLowSurrogate(code))) {
      this.emit(escape)
      this.kept += 1
      if (visible) this.keptHasNonWhitespace = true
      this.lastKeptHighSurrogate = isHighSurrogate(code)
    } else {
      if (visible) this.discardedHasNonWhitespace = true
      this.lastKeptHighSurrogate = false
    }
  }
}

/** The index of the quote that closes the JSON string opening at `start`, or -1 when it is cut off. */
function jsonStringEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i += 1) {
    const char = text[i]
    if (char === '\\') i += 1
    else if (char === '"') return i
  }
  return -1
}

/**
 * What a cut-off compacted event is judged on, read from what of it there is:
 * its top-level `type`, `response.incomplete_details.reason`, and whether it
 * has a top-level `error` object.
 */
function compactedEventFields(prefix: string): { type: string | null; incompleteReason: string | null; hasErrorObject: boolean } {
  let type: string | null = null
  let incompleteReason: string | null = null
  let hasErrorObject = false
  /** Each open container, and the key it is the value of (null at the top and in arrays). */
  const containers: Array<{ object: boolean; key: string | null }> = []
  let key: string | null = null
  let expectKey = false
  let i = 0
  while (i < prefix.length) {
    const char = prefix[i]
    if (char === '{' || char === '[') {
      if (char === '{' && containers.length === 1 && key === 'error') hasErrorObject = true
      containers.push({ object: char === '{', key })
      key = null
      expectKey = char === '{'
    } else if (char === '}' || char === ']') {
      containers.pop()
      key = null
      expectKey = false
    } else if (char === ',') {
      key = null
      expectKey = containers.at(-1)?.object === true
    } else if (char === ':') {
      expectKey = false
    } else if (char === '"') {
      const end = jsonStringEnd(prefix, i)
      if (end === -1) break
      let value: string
      try {
        value = JSON.parse(prefix.slice(i, end + 1)) as string
      } catch {
        break
      }
      if (expectKey) {
        key = value
        expectKey = false
      } else if (key !== null) {
        if (containers.length === 1 && key === 'type') type ??= value
        if (containers.length === 3 && key === 'reason' && containers[1]!.key === 'response' && containers[2]!.key === 'incomplete_details') incompleteReason ??= value
        key = null
      }
      i = end + 1
      continue
    }
    i += 1
  }
  return { type, incompleteReason, hasErrorObject }
}

/** An event name or type that reports a failure. */
function isErrorEventType(type: string | null): boolean {
  return type === 'error' || type === 'response.failed'
}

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
  private events = 0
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
  private hasDataLine = false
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
    if (isErrorEventType(this.eventName.trim())) this.hasError = true
    if (this.hasDataLine && !this.hasError) {
      if (this.compactor?.overflowed) {
        const fields = compactedEventFields(this.compactor.output)
        if (isErrorEventType(fields.type) || fields.hasErrorObject) this.hasError = true
      } else {
        const data = this.compactor ? this.compactor.output : this.data
        try {
          const event = asObject(JSON.parse(data.trim()))
          if (event && isErrorEvent(event)) this.hasError = true
        } catch {
          // Not a whole JSON event.
        }
      }
    }
    const isEmpty = this.content.recognised && !this.content.answered && !this.content.truncated
    return (this.summary = streamSummary(this.hasError, this.streamState(), isEmpty, this.finishReason ?? 'unknown'))
  }

  private streamState(): StreamAnswerState {
    if (this.events === 0) return 'no_events'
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
      this.appendData(text.slice(i, end))
      return
    }
  }

  private startField(): void {
    if (this.fieldName === 'data') {
      this.lineState = 'data'
      this.expectOptionalSpace = true
      if (this.hasDataLine) this.appendData('\n')
      this.hasDataLine = true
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
    else if (this.lineState === 'event' && isErrorEventType(this.eventName.trim())) this.hasError = true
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
    this.compactor = new OverflowJsonCompactor()
    this.compactor.write(this.data)
    this.data = ''
    this.compactor.write(text)
  }

  /** A blank line: the event read so far is complete. */
  private dispatch(): void {
    if (this.hasDataLine) {
      if (!this.compactor) this.dispatchData(this.data)
      else if (!this.compactor.overflowed) this.dispatchData(this.compactor.output)
      else this.dispatchUnreadable(this.compactor.output)
    }
    this.eventName = ''
    this.hasDataLine = false
    this.data = ''
    this.compactor = null
  }

  private dispatchData(data: string): void {
    const payload = data.trim()
    if (payload === '[DONE]') {
      this.ended = true
      return
    }
    let event: Json | null
    try {
      event = asObject(JSON.parse(payload))
    } catch {
      // Not JSON: judge on the rest.
      return
    }
    if (event) this.feedEvent(event)
  }

  private feedEvent(event: Json): void {
    this.events += 1
    if (isErrorEvent(event)) this.hasError = true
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
   * An event too large to read even compacted: judged on its event name,
   * top-level `type` and top-level `error` object. One that ends a Responses
   * stream counts as an answer, as anything too large to read does.
   */
  private dispatchUnreadable(prefix: string): void {
    const fields = compactedEventFields(prefix)
    const name = this.eventName.trim()
    const type = fields.type ?? name
    if (isErrorEventType(type) || isErrorEventType(name) || fields.hasErrorObject) {
      this.events += 1
      this.hasError = true
      this.content.recognised = true
      this.ended = true
      return
    }
    if (type === 'response.completed') {
      this.events += 1
      this.content.recognised = true
      this.content.answered = true
      this.ended = true
      this.finishReason = this.sawResponsesToolCall ? 'tool_call' : 'stop'
      return
    }
    if (type === 'response.incomplete') {
      this.events += 1
      this.content.recognised = true
      this.content.answered = true
      this.content.stopReason(fields.incompleteReason)
      this.ended = true
      this.finishReason = normalizeFinishReason(fields.incompleteReason) ?? 'other'
      return
    }
    if (type === 'message_stop') {
      this.events += 1
      this.anthropicStream = true
      this.ended = true
    }
  }
}

/** One whole body read as a stream. */
function summarizeStreamBody(contentType: string | undefined, body: Uint8Array): SseStreamSummary {
  const tracker = new SseStreamTracker(contentType)
  tracker.feed(body)
  return tracker.finish()
}

/** What a client got from a whole SSE body (`StreamAnswerState`); a body that is not SSE counts as `answered`. */
export function streamAnswerState(contentType: string | undefined, body: Uint8Array): StreamAnswerState {
  return summarizeStreamBody(contentType, body).streamState
}

/** True when a whole SSE body reported a failure partway through (`SseStreamSummary.hasError`). */
export function hasStreamError(contentType: string | undefined, body: Uint8Array): boolean {
  return summarizeStreamBody(contentType, body).hasError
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
