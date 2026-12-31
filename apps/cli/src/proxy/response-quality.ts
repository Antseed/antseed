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
import { hasErrorDetail, isStreamError, isStreamErrorType, parseJsonObject, SseLineScanner, type ParsedSseEvent, type ServiceApiProtocol } from '@antseed/api-adapter'
import { isSseContentType } from '../http/stream-interruption.js'
import type { FinishReason } from '../telemetry/buyer.js'

export type Json = Record<string, unknown>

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
/** The most characters read of a name that may be written in escapes, of six each. */
const MAX_ESCAPED_NAME_CHARS = 6 * MAX_EVENT_NAME_CHARS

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

export function asObject(value: unknown): Json | null {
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

/** Accumulates what an answer contained, from a full JSON body or from stream events (`readEvent`). */
class AnswerContent {
  recognised = false
  /** Text, a refusal, a tool call or other output. */
  output = false
  /** It stopped for a reason that is an outcome of its own, with or without output. */
  private excused = false
  /** The answer stopped at the output cap: emptiness may be the request's max_tokens, not the seller. */
  truncated = false

  get answered(): boolean {
    return this.output || this.excused
  }

  /** No text, no refusal and no tool call in a shape this reads, and not cut at the output cap. */
  get empty(): boolean {
    return this.recognised && !this.answered && !this.truncated
  }

  /** Adds what another reading found. */
  merge(other: AnswerContent): void {
    this.recognised ||= other.recognised
    this.output ||= other.output
    this.excused ||= other.excused
    this.truncated ||= other.truncated
  }

  /** `choices`: where a stream check tracks which chat choices have finished. */
  constructor(private readonly choices: ChatChoices | null = null) {}

  /** OpenAI chat or legacy completion choice, or one streamed chunk of it. Whether it carried any of the answer. */
  private chatChoice(choice: Json): boolean {
    const parts = [asObject(choice['message']), asObject(choice['delta'])].filter((part): part is Json => part !== null)
    // Only judge shapes we know: a chat message/delta or a legacy completion's text.
    if (parts.length === 0 && !('text' in choice)) return false
    this.recognised = true
    let output = hasText(choice['text'])
    for (const part of parts) {
      // Text, a refusal, a tool call, or output that is no text: audio, images.
      if (hasText(part['content']) || hasText(part['refusal']) || asObject(part['function_call'])
        || hasItems(part['tool_calls']) || asObject(part['audio']) || hasItems(part['images'])) output = true
      if (Array.isArray(part['content']) && part['content'].some((block) => hasText(asObject(block)?.['text']))) output = true
    }
    this.output ||= output
    this.stopReason(choice['finish_reason'])
    return output
  }

  /** Anthropic content block (full message or `content_block_start`/`content_block_delta`). */
  anthropicBlock(block: Json): void {
    this.recognised = true
    const type = block['type']
    if (type === 'tool_use' || type === 'server_tool_use' || type === 'input_json_delta') this.output = true
    if ((type === 'text' || type === 'text_delta') && hasText(block['text'])) this.output = true
  }

  /** OpenAI Responses output item. */
  responsesItem(item: Json): void {
    this.recognised = true
    const type = item['type']
    // A call the model made (a function, a built-in or hosted tool, a generated image), or an approval it asks for.
    if (typeof type === 'string' && (type.endsWith('_call') || type === 'mcp_approval_request')) this.output = true
    if (type === 'message' && Array.isArray(item['content'])
      && item['content'].some((part) => hasText(asObject(part)?.['text']) || hasText(asObject(part)?.['refusal']))) this.output = true
  }

  stopReason(reason: unknown): void {
    if (reason === 'max_tokens' || reason === 'model_context_window_exceeded' || reason === 'length' || reason === 'max_output_tokens') this.truncated = true
    // Explicit non-empty stops (refusal, content filter, stop sequence, pause) are the model's own outcome.
    if (reason === 'refusal' || reason === 'content_filter' || reason === 'stop_sequence' || reason === 'pause_turn') this.excused = true
  }

  /** `protocol`: the event's own (`protocolOf`), as for `endsStream` and `finishReasonOfEvent`. */
  feed(event: Json, protocol: StreamProtocol | null): void {
    if (protocol === 'chat') {
      for (const choice of event['choices'] as unknown[]) {
        const parsed = asObject(choice)
        if (!parsed) continue
        const output = this.chatChoice(parsed)
        this.choices?.feed(parsed['index'], parsed['finish_reason'], output)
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
    // Text, a refusal, or the arguments of a tool call; not the model's reasoning.
    const type = event['type']
    if (typeof type === 'string' && type.startsWith('response.') && type.endsWith('.delta') && !type.startsWith('response.reasoning') && hasText(event['delta'])) {
      this.recognised = true
      this.output = true
    }
    if (event['type'] === 'response.output_item.added' || event['type'] === 'response.output_item.done') {
      const item = asObject(event['item'])
      if (item) this.responsesItem(item)
    }
  }
}

/** True for a reason an answer stopped; some sellers send an empty one with every chunk, which says nothing. */
export function isStopReason(reason: unknown): boolean {
  return typeof reason === 'string' && reason.length > 0
}

/**
 * True for an event that ends its protocol's stream: Anthropic's `message_stop` or stop reason, or the
 * Responses API's last event (`response.failed` is an error, not an end). A chat stream ends choice by
 * choice (`ChatChoices`).
 */
export function endsStream(event: Json, protocol: StreamProtocol | null): boolean {
  if (protocol === 'chat') return false
  const type = event['type']
  if (type === 'message_stop') return true
  if (type === 'message_delta') return isStopReason(asObject(event['delta'])?.['stop_reason'])
  return type === 'response.completed' || type === 'response.incomplete'
}

/** The choice an `index` names: SDKs read `1` and `"1"` as the same one. One without an index is the first. */
export function choiceKey(index: unknown): string {
  return typeof index === 'number' || typeof index === 'string' ? String(index) : '0'
}

/**
 * The choices of a chat stream: it has ended when each choice in it has its finish reason (`length` included).
 * One with more choices than it tracks is taken as ended: it is not judged on them.
 */
class ChatChoices {
  /** Whether each choice seen has finished; only more of its answer reopens a finished one, not a usage or empty chunk. */
  private readonly finishedByIndex = new Map<string, boolean>()
  overflowed = false

  /** One choice of a streamed chunk: its `index`, its `finish_reason` and whether it carried any of the answer. */
  feed(rawIndex: unknown, finishReason: unknown, hasAnswer: boolean): void {
    const index = choiceKey(rawIndex)
    if (!this.finishedByIndex.has(index) && this.finishedByIndex.size >= MAX_TRACKED_CHOICES) {
      this.overflowed = true
      return
    }
    if (isStopReason(finishReason)) this.finishedByIndex.set(index, true)
    else if (hasAnswer || !this.finishedByIndex.has(index)) this.finishedByIndex.set(index, false)
  }

  /** A choice was seen that has not finished. */
  get open(): boolean {
    return this.finishedByIndex.size > 0 && !this.ended
  }

  get ended(): boolean {
    return this.finishedByIndex.size > 0 && (this.overflowed || [...this.finishedByIndex.values()].every(Boolean))
  }
}

/** Event types of an Anthropic message stream. */
const ANTHROPIC_STREAM_EVENTS = new Set(['message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop'])

/** The events whose data the Messages SDK reads as JSON. It throws on an `error`, and skips every other name, and an event without one. */
const MESSAGES_SDK_EVENTS = new Set([...ANTHROPIC_STREAM_EVENTS, 'completion'])

type StreamProtocol = 'chat' | 'messages' | 'responses'

/** The protocol an event belongs to, if it is one of those this reads. A chat chunk with no choice in it (only usage) does not say. */
function protocolOf(event: Json): StreamProtocol | null {
  const type = typeof event['type'] === 'string' ? event['type'] : ''
  if (type.startsWith('response.')) return 'responses'
  if (ANTHROPIC_STREAM_EVENTS.has(type) || (type === 'message' && Array.isArray(event['content']))) return 'messages'
  if (Array.isArray(event['choices']) && event['choices'].some(asObject)) return 'chat'
  const response = event['object'] === 'response' ? event : asObject(event['response'])
  return Array.isArray(response?.['output']) ? 'responses' : null
}

/** One JSON body or stream event: its protocol, what it carried of the answer, whether it ends the stream, and why the answer stopped. */
function readEvent(event: Json, choices: ChatChoices | null = null): { protocol: StreamProtocol | null; content: AnswerContent; ends: boolean; finishReason: FinishReason | null } {
  const protocol = protocolOf(event)
  const content = new AnswerContent(choices)
  content.feed(event, protocol)
  return { protocol, content, ends: endsStream(event, protocol), finishReason: finishReasonOfEvent(event, protocol) }
}

/** Events that carry none of the answer, or only repeat it. */
const EVENTS_WITHOUT_ANSWER = new Set(['message_start', 'message_delta', 'message_stop', 'content_block_stop', 'response.created', 'response.in_progress', 'response.completed', 'response.incomplete'])

/** What can still be told of an event that is no JSON to a client: its type, and whether it has chat choices. Only fields of its own count, none further in. */
function readBrokenEvent(text: string, eventName: string): Json {
  const named = typeFromEventName(eventName)
  // Only a blank before it made it unreadable.
  const parsed = parseJsonObject(text.trim())
  if (parsed) return named === null ? parsed : { ...parsed, type: named }
  const event: Json = {}
  let depth = 0
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]
    if (char === '{' || char === '[') depth += 1
    else if (char === '}' || char === ']') depth -= 1
    else if (char === '"') {
      const start = at + 1
      for (at += 1; at < text.length && text[at] !== '"'; at += 1) if (text[at] === '\\') at += 1
      const key = depth === 1 ? unescaped(text.slice(start, at)) : ''
      const value = key === 'type' ? /\s*:\s*"([^"]+)"/y : key === 'choices' ? /\s*:\s*(\[\s*\])?/y : null
      if (!value) continue
      value.lastIndex = at + 1
      const found = value.exec(text)
      if (found) event[key] ??= key === 'type' ? unescaped(found[1]!) : found[1] ? [] : [{}]
    }
  }
  return named === null ? event : { ...event, type: named }
}

/** A short JSON string's text, from what stands between its quotes. */
function unescaped(text: string): string {
  if (text.length > MAX_ESCAPED_NAME_CHARS || !text.includes('\\')) return text
  try {
    return JSON.parse(`"${text}"`) as string
  } catch {
    return text
  }
}

/**
 * What an event that is no JSON takes from a client of `protocol`: part of the answer (`loses`), or all that comes
 * after it, because its SDK throws there (`stops`). One that the SDK skips stops nothing, whatever it looks like.
 */
function readUnreadable(protocol: ServiceApiProtocol | null, name: string, text: string): { protocol: StreamProtocol | null; noAnswer: boolean; loses: boolean; stops: boolean } {
  const reads = clientReadsName(protocol, name)
  const event = readBrokenEvent(text, reads ? name : '')
  const own = protocolOf(event)
  const type = event['type']
  const noAnswer = Array.isArray(event['choices']) ? event['choices'].length === 0 : typeof type === 'string' && EVENTS_WITHOUT_ANSWER.has(type)
  return {
    protocol: own,
    noAnswer,
    loses: !noAnswer && own !== null && (reads || own === 'messages'),
    stops: reads && (noAnswer || protocol === 'anthropic-messages'),
  }
}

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
function finishReasonOfEvent(event: Json, protocol: StreamProtocol | null): FinishReason | null {
  // OpenAI chat and legacy completions: the last choice that says.
  if (protocol === 'chat') {
    let found: FinishReason | null = null
    for (const choice of event['choices'] as unknown[]) {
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
 * end event: a finish reason on each of a chat stream's choices, a chat
 * stream's `[DONE]`, Anthropic's stop reason or `message_stop`, or the
 * Responses API's last event, with no more of the answer after it; also one
 * with nothing but blank lines, comments, `ping` events and lines that carry no data, or with some of the
 * answer in an event clients cannot read), `empty` (ended with
 * no text, refusal or tool call, and not cut at the output cap), `no_events`
 * (no complete event with a JSON payload at all) or `answered`. A stream in a
 * format this does not recognise counts as `answered`.
 */
export type StreamAnswerState = 'answered' | 'empty' | 'no_events' | 'unfinished'

/**
 * How an SSE stream ended for the client that reads it:
 * - `finished`: its protocol's last frame came (`[DONE]`, `message_stop`, `response.completed` or
 *   `response.incomplete`), and no more of the answer after it.
 * - `stopped`: every part of the answer has its stop reason, but the last frame is missing.
 * - `failed`: it carried an error in a complete event its client can read (`clientReadsFailure`), not after a `[DONE]` at which it stopped, so the client was told.
 * - `cut_off`: none of these, or some of the answer came in an event clients cannot read. An error in an event with no blank line after it, or on one of several
 *   lines of an event, in plain text, or with nothing in it (`{"error":null}`), counts here: clients drop it or cannot read it.
 * - `unknown`: nothing this can judge: no SSE, another format, or parts too large or too many to read.
 */
export type StreamEnding = 'finished' | 'stopped' | 'failed' | 'cut_off' | 'unknown'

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
   * an Anthropic or Responses error event, or a chunk whose `error` field
   * reports one (`isStreamError`). Such a stream ends normally on the wire,
   * but it is not a completed answer.
   */
  readonly hasError: boolean
  /** What a client got from it (`StreamAnswerState`). For answer attribution; only `unfinished`, read on the seller's own stream, also counts against the seller. */
  readonly streamState: StreamAnswerState
  /** How it ended for the client: an error anywhere in it wins over an end, since a client that gets the seller's own bytes saw both. */
  readonly ending: StreamEnding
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

/** The fields of an SSE stream. */
const SSE_FIELDS = ['data', 'event', 'id', 'retry']

const DONE_MARKER = '[DONE]'

/** Text of one SSE event or `data:` line, capped at `MAX_SSE_EVENT_CHARS` and freed immediately on overflow. */
class BoundedText {
  text = ''
  overflowed = false
  /** Its first characters after any blanks, as many as a `[DONE]` has: also those that come once it is too long to keep. */
  private first = ''

  /** It is too long to keep, and begins with `[DONE]`, after any blanks. */
  get longDone(): boolean {
    return this.overflowed && this.first === DONE_MARKER
  }

  append(source: string, start = 0, end = source.length): void {
    for (let at = start; at < end && this.first.length < DONE_MARKER.length; at += 1) {
      if (this.first !== '' || !/\s/.test(source[at]!)) this.first += source[at]
    }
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
    this.first = ''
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
  /** One of them reports a failure. */
  error: boolean
  /** One of them was too large to buffer: unread content counts as present. */
  unread: boolean
  /** The answer in them goes on: no line ended it, or more came after that. */
  open: boolean
  /** One of them was a `[DONE]`. */
  done: boolean
  /** More of the answer came after that. */
  outputAfterDone: boolean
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
  /** It is read as an event stream. */
  readonly sse: boolean
  private readonly decoder = new TextDecoder('utf-8', { fatal: false })
  private readonly lineScanner = new SseLineScanner()
  private readonly choices = new ChatChoices()
  /** What the complete events contained. */
  private readonly content = new AnswerContent(this.choices)
  /** What arrived in lines read on their own. */
  private readonly loose = new AnswerContent()
  /** The choices in those lines. */
  private readonly looseChoices = new ChatChoices()
  /** One of them has not finished. */
  private looseChoiceOpen = false
  /** What a last event with no blank line after it carried: clients drop it, so it says nothing of what they got. */
  private readonly trailing = new AnswerContent()
  private summary: SseStreamSummary | null = null
  private restRead = false
  private sawEvent = false
  /** The protocol of its first event that has one: only that protocol's end ends it. */
  private protocol: StreamProtocol | null = null
  /** Whether it has come to its end, which more of the answer takes back: at a stop reason, or with its protocol's last frame. */
  private end: 'open' | 'stopped' | 'last_frame' = 'open'
  /** It came to an end at least once: an adapter that translates it ends the client's stream there. */
  private endedOnce = false
  /** More of the answer came after that. */
  private continued = false
  /** More of the answer came after its protocol's last frame, or a `[DONE]` line: clients stopped reading there, whatever ends the stream later. */
  private outputAfterLastFrame = false
  /** It had a `[DONE]`, also one before its protocol was known: the OpenAI SDKs read nothing after it. */
  private sawDone = false
  /** It had a `[DONE]` before anything told its protocol, or before the last frame of a Responses stream. */
  private doneEarly = false
  /** Some of the answer came before that, in events that do not tell its protocol. */
  private answeredBeforeDone = false
  /** An event had a `[DONE]` among its lines: clients that read each line on its own stopped there. */
  private doneInLines = false
  /** A complete event was too large to read, and its name does not say what it was. */
  private unread = false
  /** It had a blank line, a comment or a field that brings no data (`event`, `id`, `retry`, an empty `data`). */
  private sawMetadata = false
  /** It had any other line, but for those of a heartbeat. */
  private sawOther = false
  /** The event being read has such a line. */
  private otherInEvent = false
  /** Some of the answer came in an event with broken JSON, with no blank line after it, or named `ping`: clients drop it. */
  private lostEvent = false
  /** An event before the end that has nothing of the answer cannot be read: apps stop there with an error, an adapter skips it. */
  private brokenBeforeEnd = false
  /** `LineReading.open` of the last event read by its lines. */
  private linesOpen = false
  private hasError = false
  /** The error came in a complete event that clients can read as one. */
  private errorDelivered = false
  private finishReason: FinishReason | null = null
  private sawResponsesToolCall = false
  private lineState: 'start' | 'event' | 'data' | 'ignore' = 'start'
  /** The current line has nothing but whitespace so far. */
  private blankLine = true
  private fieldName = ''
  private expectOptionalSpace = false
  // The event being read.
  private eventName = ''
  /** Its name has more space before it than the one that is no part of it. */
  private paddedName = false
  /** Its `data:` lines so far. */
  private dataLineCount = 0
  /** Their text, joined. */
  private readonly data = new BoundedText()
  /** The current `data:` line after the first, while it is read on its own. */
  private readonly line = new BoundedText()
  private readingLine = false
  /** Set once the event has a second line. */
  private lines: LineReading | null = null

  /** `client`: the protocol its client reads it by. Without one, that of the stream itself. */
  constructor(contentType: string | undefined, private readonly client: ServiceApiProtocol | null = null) {
    this.sse = isSseContentType(contentType)
  }

  feed(chunk: Uint8Array): void {
    if (!this.sse || this.restRead || chunk.length === 0) return
    const text = this.decoder.decode(chunk, { stream: true })
    if (text.length > 0) this.feedText(text)
  }

  /**
   * Ends the stream and says whether some of the answer is missing from a translation that ended: an adapter
   * stops at the first end, and skips events it cannot read.
   */
  droppedInTranslation(): boolean {
    this.readRest()
    return this.droppedSoFar()
  }

  /** The same while the stream still goes on, from the events that are complete: once true, it stays true. */
  droppedSoFar(): boolean {
    return (this.endedOnce && (this.continued || this.lostAnswer)) || this.answerAfterEarlyDone
  }

  /** Clients cannot read all of the answer. One sent wholly in lines read on their own is for clients that read those. */
  private get lostAnswer(): boolean {
    if (this.lostEvent || this.protocol !== null) return this.lostEvent || this.loose.output
    // After a `[DONE]` a choice may be left open, as in a stream of single events.
    return this.linesOpen || (this.looseChoiceOpen && !this.sawDone && !this.doneInLines)
  }

  /** The answer, or its end, came after a `[DONE]` at which its client stopped: an adapter does in a chat stream, the OpenAI SDKs in any. */
  private get answerAfterEarlyDone(): boolean {
    if (!this.doneEarly) return false
    if (this.protocol === 'chat') return true
    if (this.protocol === 'responses') return this.client === 'openai-responses'
    // A stream too large to read, or sent in lines, does not say what it is.
    return this.protocol === null && (this.client === 'openai-chat-completions' || this.client === 'openai-responses')
      && !this.answeredBeforeDone && (this.content.output || this.loose.output)
  }

  /** An event before all that it was fed was too large to be looked at: it may have been of the answer. */
  noteUnreadEvent(): void {
    this.sawEvent = true
    this.content.output = true
    this.unread = true
  }

  /** Ends the stream and says what it amounted to; later calls return the same summary. */
  finish(): SseStreamSummary {
    if (this.summary) return this.summary
    if (!this.sse) return (this.summary = { hasError: false, streamState: 'answered', ending: 'unknown', isEmpty: false, hasAnswer: false, finishReason: 'unknown' })
    this.readRest()
    const all = new AnswerContent()
    all.merge(this.content)
    all.merge(this.loose)
    all.merge(this.trailing)
    const streamState = this.streamState()
    return (this.summary = {
      hasError: this.hasError,
      streamState,
      ending: this.ending(streamState),
      isEmpty: all.empty,
      hasAnswer: all.answered,
      finishReason: this.finishReason ?? 'unknown',
    })
  }

  /** The stream has ended: reads what is left of it, once. */
  private readRest(): void {
    if (!this.sse || this.restRead) return
    this.restRead = true
    const rest = this.decoder.decode()
    if (rest.length > 0) this.feedText(rest)
    // A last event cut off before its blank line did not arrive whole, but what it carried did.
    const name = this.eventName.trim()
    if (isStreamErrorType(name)) this.hasError = true
    this.noteField()
    this.finishCurrentDataLine(false)
    this.consumePendingEvent(name, false)
    this.sawOther ||= this.otherInEvent
    this.data.reset()
    this.line.reset()
    this.lines = null
  }

  /** The answer goes on: not all of it has ended. */
  private get isOpen(): boolean {
    return this.end === 'open' && !(this.protocol === 'chat' && this.choices.ended)
  }

  private streamState(): StreamAnswerState {
    if (this.lostAnswer || this.brokenBeforeEnd || this.outputAfterLastFrame || this.answerAfterEarlyDone) return 'unfinished'
    if (!this.sawEvent && this.protocol === null) return this.sawMetadata && !this.sawOther ? 'unfinished' : 'no_events'
    if (this.protocol === null) return 'answered'
    if (this.isOpen && !this.unread) return 'unfinished'
    // A cut at the output cap is not judged empty: the request's own max_tokens may have caused it.
    // Nor is a Responses stream that never said what its output was.
    if (this.content.answered || this.content.truncated) return 'answered'
    return this.content.recognised || this.protocol === 'messages' ? 'empty' : 'answered'
  }

  private ending(state: StreamAnswerState): StreamEnding {
    if (this.hasError) return this.errorDelivered ? 'failed' : 'cut_off'
    if (state === 'unfinished') return 'cut_off'
    if (this.protocol === null || this.unread || this.choices.overflowed) return 'unknown'
    return this.end === 'last_frame' ? 'finished' : 'stopped'
  }

  /** The event just read ended the stream (`last`: with its protocol's last frame). */
  private noteEnd(last: boolean): void {
    if (last || this.end === 'open') this.end = last ? 'last_frame' : 'stopped'
    this.endedOnce = true
  }

  /** The event just read carried more of the answer: the stream goes on. */
  private noteAnswer(): void {
    if (this.endedOnce) this.continued = true
    // An adapter reads on after a `[DONE]` in a seller's Messages or Responses stream.
    if (this.end === 'last_frame' || (this.doneInLines && (this.client !== null || this.protocol === 'chat'))) this.outputAfterLastFrame = true
    this.end = 'open'
  }

  /** An event before all that it was fed cannot be read: apps stop there with an error. */
  noteBrokenOpener(): void {
    this.brokenBeforeEnd = true
  }

  /** The event just read is no whole JSON: cut, never closed, or after a blank that is not ASCII. */
  private noteBroken(eventName: string, closed: boolean): void {
    this.noteUnreadableError(this.data.text, eventName)
    const { protocol, noAnswer, loses, stops } = readUnreadable(this.client, eventName, this.data.text)
    if (!closed || loses || stops) this.protocol ??= protocol
    // Cut at the end of the stream, it may be too short to tell what it was; a complete one may be of another format.
    if (loses || (!noAnswer && !closed)) this.lostEvent = true
    if (stops && closed) this.noteStop()
  }

  /** Apps stop with an error at the event just read. It takes nothing from an answer that has ended, also one in lines read on their own. */
  private noteStop(): void {
    if (this.isOpen && !this.looseChoices.ended) this.brokenBeforeEnd = true
  }

  /** An error after a blank that is not ASCII is the seller's, though no client can read it. */
  private noteUnreadableError(text: string, eventName: string): void {
    const event = parseJsonObject(text.trim())
    if (event && isStreamError(typedEvent(event, eventName))) this.hasError = true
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
    for (let at = start; this.blankLine && at < end; at += 1) this.blankLine = isAsciiWhitespace(text.charCodeAt(at))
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
          while (i < end && isAsciiWhitespace(text.charCodeAt(i))) {
            i += 1
            this.paddedName = true
          }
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
          error: false,
          unread: false,
          open: true,
          done: false,
          outputAfterDone: false,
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
      this.paddedName = false
    } else {
      // A comment (`:` first), or a field this does not read.
      if (this.fieldName === '') this.sawMetadata = true
      this.lineState = 'ignore'
    }
  }

  private endLine(): void {
    if (this.lineState === 'start' && this.fieldName === '') {
      this.sawMetadata = true
      this.dispatch()
    }
    else if (this.lineState === 'event' && isStreamErrorType(this.eventName.trim())) this.hasError = true
    else if (this.lineState === 'data') this.finishCurrentDataLine(true)
    this.noteField()
    this.lineState = 'start'
    this.blankLine = true
    this.fieldName = ''
    this.expectOptionalSpace = false
  }

  /** Notes the current line's field: whitespace alone, `data` with nothing in it, or a name cut at the end of the stream, brings nothing either. */
  private noteField(): void {
    const name = this.fieldName
    if (name === '') return
    const noData = this.data.text === '' && !this.data.overflowed
    const bringsNothing = this.blankLine || (this.lineState === 'start'
      ? SSE_FIELDS.some((field) => field.startsWith(name))
      : name === 'data' ? noData : SSE_FIELDS.includes(name))
    if (bringsNothing) this.sawMetadata = true
    else this.otherInEvent = true
  }

  /** The data of the event being read, decoded. */
  private readPendingData(): PendingData {
    if (this.dataLineCount === 0) return null
    if (this.data.overflowed) return { kind: this.data.longDone && clientStopsAtDone(this.client) ? 'done' : 'overflow' }
    const payload = this.data.text.trim()
    if (payload === '[DONE]' || isDoneMarker(this.client, payload)) return { kind: 'done' }
    // Clients cannot read JSON after a blank that is not ASCII, which `trim` removes.
    const event = this.data.text.startsWith('{') ? parseJsonObject(this.data.text) : null
    return event ? { kind: 'json', event } : null
  }

  /** A blank line: the event read so far is complete. */
  private dispatch(): void {
    const name = this.eventName.trim()
    this.consumePendingEvent(name, true)
    this.sawOther ||= this.otherInEvent
    this.otherInEvent = false
    this.eventName = ''
    this.paddedName = false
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
    if (clientSkipsEvent(this.client, name)) {
      this.consumeSkippedPing(pending)
      return
    }
    if (pending?.kind === 'json') {
      if (isHeartbeat(pending.event, name)) {
        // As a comment: it says that the stream is open, and nothing of the answer.
        this.sawMetadata = true
        this.otherInEvent = false
        return
      }
      if (isStreamError(pending.event)) this.hasError = true
      if (closed) {
        this.feedEvent(pending.event, name)
        // An error event of another protocol, or with nothing to read in it, tells its client nothing.
        const client = this.client ?? (this.protocol && CLIENT_PROTOCOLS[this.protocol])
        const reads = !this.sawDone || !clientStopsAtDone(client)
        if (this.hasError && reads && clientReadsFailure(client, this.paddedName ? ` ${this.eventName}` : this.eventName, pending.event)) this.errorDelivered = true
      } else {
        const { protocol, content, ends, finishReason } = readEvent(typedEvent(pending.event, name))
        this.protocol ??= protocol
        // After a stream's end, a last event with only its usage, or one that ends it again, is no loss.
        if (content.output && !(protocol === this.protocol && ends)) this.lostEvent = true
        this.trailing.merge(content)
        this.finishReason = finishReason ?? this.finishReason
      }
      return
    }
    if (pending?.kind === 'done') {
      // What it has beside the `[DONE]`.
      if (this.lines) this.consumeLines(pending, name, closed)
      if (!closed) return
      this.sawDone = true
      // Only a chat stream ends with it.
      if (this.protocol === 'chat') this.noteEnd(true)
      // An event too large to read may have been the last frame.
      else if (!this.doneEarly && (this.protocol === null || (this.protocol === 'responses' && this.end !== 'last_frame' && !this.unread))) {
        this.doneEarly = true
        this.answeredBeforeDone = this.content.output || this.loose.output
      }
      return
    }
    if (this.linesStandAlone(pending, name)) {
      this.consumeLines(pending, name, closed)
      return
    }
    if (pending?.kind === 'overflow') {
      if (closed) {
        this.dispatchOverflow(name)
        this.doneInLines ||= this.lines?.done === true
      } else this.lostEvent = this.trailing.output = true
    }
  }

  /** An event that is not one JSON object: what its lines carry, each read on its own. */
  private consumeLines(pending: PendingData, name: string, closed: boolean): void {
    const { lines } = this
    const whole = pending?.kind !== 'overflow'
    const event = closed && pending === null
    // SDKs read an event that only has a name as one with empty data.
    if (event && this.dataLineCount === 0 && isBrokenCompletionEvent(this.client, { event: name, data: '' })) this.noteStop()
    if (event && clientSkipsName(this.client, name) && protocolOf(readBrokenEvent(this.data.text, '')) !== 'messages') {
      // Nothing in it is of the answer, but an error in it is the seller's.
      this.noteUnreadableError(this.data.text, '')
      if (lines?.error) this.hasError = true
      return
    }
    // One object per line can be read by clients that read those, unless its name says that it is one event.
    const perLine = lines?.firstLineStatus === 'parsed' && lines.content.recognised
      && (this.client === 'anthropic-messages' ? !clientReadsName(this.client, name) : typeFromEventName(name) === null)
    // Its first line says whether it is one object that never closed, or one object per line. A complete event is broken whatever it starts with.
    if (closed ? event && this.dataLineCount > 0 && !perLine
      : whole && lines?.firstLineStatus !== 'parsed' && this.data.text.trimStart().startsWith('{')) this.noteBroken(name, closed)
    if (!lines) return
    if (whole && lines.content.recognised) {
      this.linesOpen = lines.open
      this.looseChoiceOpen = this.looseChoices.open
    }
    if (lines.error) this.hasError = true
    if (lines.outputAfterDone || (this.doneInLines && lines.content.output)) this.lostEvent = true
    this.doneInLines ||= lines.done
    this.loose.merge(lines.content)
    // After a `[DONE]` it may be anything.
    if (lines.unread && pending?.kind !== 'done') this.loose.output = true
    this.finishReason = lines.finishReason ?? this.finishReason
  }

  /**
   * An event that the Messages SDK skips by its name, whatever its data: it is a heartbeat, and nothing in it is
   * answer or end. An error in it still counts, and an event of an answer in it is lost, as is one too large to read.
   */
  private consumeSkippedPing(pending: PendingData): void {
    this.sawMetadata = true
    this.otherInEvent = false
    if (pending?.kind === 'done') return
    if (pending?.kind === 'json') {
      if (isStreamError(pending.event)) this.hasError = true
      if (protocolOf(pending.event) !== null) this.lostEvent = true
      return
    }
    if (this.lines?.error) this.hasError = true
    this.noteUnreadableError(this.data.text, '')
    if (pending?.kind === 'overflow' || this.lines?.content.recognised || protocolOf(readBrokenEvent(this.data.text, '')) !== null) this.lostEvent = true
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
    if (line.overflowed && !line.longDone) {
      lines.firstLineStatus = 'overflowed'
      lines.unread = true
      return
    }
    lines.firstLineStatus = this.readLine(line, false) ? 'parsed' : 'other'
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
      if (line.longDone && clientStopsAtDone(this.client)) lines.done = true
      else lines.unread = true
      return false
    }
    const text = line.text.trim()
    if (text === '') return false
    // Among other lines it ends nothing for clients that read the lines joined, only for those that read each on its own.
    if (text === '[DONE]' || isDoneMarker(this.client, text)) {
      lines.done ||= isDoneMarker(this.client, text)
      return false
    }
    // Not a whole JSON object on its own: part of one event spread over lines.
    const event = line.text.startsWith('{') ? parseJsonObject(line.text) : null
    if (!event) {
      if (trackNonJson) lines.hasNonJsonLine = true
      if (text.startsWith('{')) {
        lines.open = true
        const unreadable = parseJsonObject(text)
        if (unreadable && isStreamError(unreadable)) lines.error = true
      }
      return false
    }
    lines.parsedAny = true
    if (isStreamError(event)) lines.error = true
    const { content, ends, finishReason } = readEvent(event, this.looseChoices)
    lines.content.merge(content)
    if (lines.done && content.output) lines.outputAfterDone = true
    if (finishReason !== null || ends) lines.open = false
    else if (content.output) lines.open = true
    lines.finishReason = finishReason ?? lines.finishReason
    return true
  }

  /** One parsed event of the stream. */
  private feedEvent(data: Json, eventName: string): void {
    const event = typedEvent(data, eventName)
    this.sawEvent = true
    const { protocol, content, ends, finishReason } = readEvent(event, this.choices)
    this.protocol ??= protocol
    // What came before in events that its client skips does not say what the stream is.
    if (this.client === 'anthropic-messages' && protocol === 'messages') this.protocol = protocol
    this.content.merge(content)
    if (protocol === this.protocol && ends) this.noteEnd(event['type'] !== 'message_delta')
    else if (content.output) this.noteAnswer()
    // An adapter reads one choice, the first of each chunk, and ends at its first finish reason.
    if (protocol === 'chat' && isStopReason(asObject((event['choices'] as unknown[])[0])?.['finish_reason'])) this.endedOnce = true
    if (finishReason) this.finishReason = finishReason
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
    const type = typeFromEventName(eventName)
    const protocol = protocolOf({ type })
    this.protocol ??= protocol
    if (isStreamErrorType(eventName)) {
      // Too large to tell whether its client can read it as one.
      this.hasError = true
      this.sawEvent = true
      if (eventName === 'response.failed') {
        this.content.recognised = true
      }
      return
    }
    this.sawEvent = true
    if (type !== null && protocol !== this.protocol && endsStream({ type }, protocol)) return
    if (type === 'response.completed') {
      this.content.recognised = true
      this.content.output = true
      this.noteEnd(true)
      this.finishReason = this.sawResponsesToolCall ? 'tool_call' : 'stop'
      return
    }
    if (type === 'response.incomplete') {
      this.content.recognised = true
      this.content.output = true
      this.noteEnd(true)
      this.finishReason = 'other'
      return
    }
    if (type === 'message_stop') {
      this.noteEnd(true)
      return
    }
    if (type !== null) {
      if (type.startsWith('response.')) this.content.recognised = true
      if (type !== 'response.created' && type !== 'response.in_progress' && type !== 'message_start') {
        this.content.output = true
        this.noteAnswer()
      }
      return
    }
    this.content.output = true
    this.unread = true
    this.noteAnswer()
  }
}

const CLIENT_PROTOCOLS = { chat: 'openai-chat-completions', messages: 'anthropic-messages', responses: 'openai-responses' } as const

/**
 * Whether a client of `protocol` (null: of any) reads the event `name` with the JSON object `event` as a failure, and
 * one that says something: it has an `error`, or over Responses is also a failure by its `type`, and its fields are not
 * all empty. Over Messages the event has to be named exactly `error`. A seller whose upstream broke off sends plain
 * text instead, which is no error of any protocol.
 */
export function clientReadsFailure(protocol: ServiceApiProtocol | null, name: string | null, event: Json): boolean {
  if (protocol === 'anthropic-messages') return name === 'error' && hasErrorDetail(event['error'])
  if (hasErrorDetail(event['error'])) return true
  return (protocol === 'openai-responses' || protocol === null) && isStreamErrorType(event['type'])
    && [event['message'], event['code'], event['response']].some((part) => hasErrorDetail(part))
}

/** Whether a client of `protocol` skips an event for its `event:` name, and never reads its data: the Messages SDK does a `ping`. */
export function clientSkipsEvent(protocol: ServiceApiProtocol | null, name: string | null | undefined): boolean {
  return protocol === 'anthropic-messages' && name?.trim() === 'ping'
}

/** Whether a client of `protocol` reads the data of an event with this name: the Messages SDK only that of its own events, the OpenAI SDKs any. */
function clientReadsName(protocol: ServiceApiProtocol | null, name: string): boolean {
  return protocol !== 'anthropic-messages' || MESSAGES_SDK_EVENTS.has(name)
}

/** Whether a client of `protocol` skips an event for the name that it has. */
function clientSkipsName(protocol: ServiceApiProtocol | null, name: string): boolean {
  return name !== '' && name !== 'message' && !isStreamErrorType(name) && !clientReadsName(protocol, name)
}

/** Whether a client of `protocol` reads nothing after a `[DONE]`. The Messages API has none, and its SDK goes on reading. */
function clientStopsAtDone(protocol: ServiceApiProtocol | null): boolean {
  return protocol !== 'anthropic-messages'
}

/**
 * Whether `text`, an event's data or one line of it, is the stream's end to a client of `protocol`: the OpenAI SDKs
 * stop at data that begins with `[DONE]`, whatever follows it, and clients that read line by line at such a line.
 */
export function isDoneMarker(protocol: ServiceApiProtocol | null, text: string): boolean {
  return clientStopsAtDone(protocol) && text.trimStart().startsWith(DONE_MARKER)
}

/** The Messages API's `ping`, named by its type or, without one, by its `event:` line, with no part of an answer and no error in it. */
function isHeartbeat(event: Json, eventName: string): boolean {
  return (event['type'] ?? eventName) === 'ping' && protocolOf(event) === null && !isStreamError(event)
}

/** One parsed event with its type: its own, or the one its `event:` line gives it (`typeFromEventName`). */
function typedEvent(data: Json, eventName: string): Json {
  if (typeof data['type'] === 'string') return data
  const type = typeFromEventName(eventName)
  return type === null ? data : { ...data, type }
}

/** Whether an event can only be one of a completion stream, in any protocol: `[DONE]`, or JSON with a part of an answer, an error or a ping, or any data under the name of an error, such as a relay's plain text. JSON after a blank that is not ASCII counts, though no client can read it. */
export function isCompletionEvent({ event, data }: ParsedSseEvent): boolean {
  const name = event?.trim() ?? ''
  if (isDoneMarker(null, data) || isStreamErrorType(name)) return true
  const parsed = parseJsonObject(data.trim())
  if (!parsed) return false
  const typed = typedEvent(parsed, name)
  return protocolOf(typed) !== null || Array.isArray(typed['choices']) || isStreamError(typed) || isHeartbeat(parsed, name)
}

/** Whether an event is one of a completion by its name, or by what is left of its JSON, but no client of `protocol` can read it. */
export function isBrokenCompletionEvent(protocol: ServiceApiProtocol | null, { event, data }: ParsedSseEvent): boolean {
  const name = event?.trim() ?? ''
  if (parseJsonObject(data)) return false
  const { loses, stops } = readUnreadable(protocol, name, data)
  return loses || stops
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
  const { content, finishReason } = readEvent(parsed)
  return { isEmpty: content.empty, hasAnswer: content.answered, finishReason: finishReason ?? 'unknown' }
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
