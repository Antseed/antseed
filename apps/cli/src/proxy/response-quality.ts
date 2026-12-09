/**
 * Whether a seller's successful-looking answer actually answered.
 *
 * A seller can return 200 with nothing in it: no text, no tool call. For the
 * buyer that is a failed request, and routing must treat it like one. Only
 * shapes this module parses are judged; anything it does not recognise counts
 * as an answer, so an unfamiliar protocol never makes a seller look broken.
 */

type Json = Record<string, unknown>

/** Bodies longer than this are not read: they count as answers. */
export const MAX_INSPECTED_ANSWER_BYTES = 4 * 1024 * 1024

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
    if (reason === 'max_tokens' || reason === 'model_context_window_exceeded' || reason === 'length' || reason === 'max_output_tokens') this.truncated = true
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

/** The choices of a chat stream: it has ended when each choice in it has its finish reason (`length` included). */
class ChatChoices {
  /** Whether each choice seen has finished; a later chunk never reopens a finished one. */
  private readonly finishedByIndex = new Map<number, boolean>()

  /** One choice of a streamed chunk. */
  feed(choice: Json): void {
    const index = typeof choice['index'] === 'number' ? choice['index'] : 0
    if (typeof choice['finish_reason'] === 'string') this.finishedByIndex.set(index, true)
    else if (!this.finishedByIndex.has(index)) this.finishedByIndex.set(index, false)
  }

  get ended(): boolean {
    return this.finishedByIndex.size > 0 && [...this.finishedByIndex.values()].every(Boolean)
  }
}

/** Event types of an Anthropic message stream: one of them makes the stream recognised, even with no content block in it. */
const ANTHROPIC_STREAM_EVENTS = new Set(['message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop'])

/**
 * The data of each complete event in an SSE body: its `data:` fields joined
 * with newlines, as the SSE spec reads them. A last event with no blank line
 * after it never finished arriving, so it is left out.
 */
function completeSseEventData(text: string): string[] {
  const blocks = text.replace(/\r\n?/g, '\n').split('\n\n')
  blocks.pop()
  const events: string[] = []
  for (const block of blocks) {
    const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, ''))
    if (data.length > 0) events.push(data.join('\n'))
  }
  return events
}

/**
 * What a client got from an SSE stream, to tell a whole answer from one that is
 * not. For answer attribution; only `unfinished`, read on the seller's own
 * stream, also counts against the seller (the buyer proxy's streamed branch):
 * `unfinished` (recognised, with or without content, but no complete end
 * event: a finish reason on each of a chat stream's choices, `[DONE]`,
 * Anthropic's stop reason or `message_stop`, or the Responses API's last
 * event), `empty` (ended with no text, refusal or tool call, and not cut at
 * the output cap), `no_events` (no complete event with a JSON payload at
 * all) or `answered`. A stream too long to read, or in a format this does not
 * recognise, counts as `answered`.
 */
export function streamAnswerState(contentType: string | undefined, body: Uint8Array): 'answered' | 'empty' | 'no_events' | 'unfinished' {
  if (body.length > MAX_INSPECTED_ANSWER_BYTES || !(contentType ?? '').toLowerCase().includes('text/event-stream')) return 'answered'
  const choices = new ChatChoices()
  const content = new AnswerContent(choices)
  let events = 0
  let anthropicStream = false
  let ended = false
  for (const data of completeSseEventData(Buffer.from(body).toString('utf8'))) {
    const payload = data.trim()
    if (payload === '[DONE]') {
      ended = true
      continue
    }
    try {
      const event = asObject(JSON.parse(payload))
      if (!event) continue
      events += 1
      if (typeof event['type'] === 'string' && ANTHROPIC_STREAM_EVENTS.has(event['type'])) anthropicStream = true
      content.feed(event)
      if (endsStream(event)) ended = true
    } catch {
      // Not JSON: judge on the rest.
    }
  }
  if (events === 0) return 'no_events'
  if (!(content.recognised || anthropicStream)) return 'answered'
  if (!ended && !choices.ended) return 'unfinished'
  // A cut at the output cap is not judged empty: the request's own max_tokens may have caused it.
  return content.answered || content.truncated ? 'answered' : 'empty'
}

/**
 * Classifies a 2xx inference response body for empty-answer checks: `'empty'` when it is a
 * recognised shape with no text, refusal or tool call and not cut at the output cap, `'answered'`
 * when it positively carries an answer or a legitimate output-cap/refusal stop, or `'unrecognised'`
 * when the shape is unknown (e.g. `{ choices: [] }`) or exceeds the inspection cap.
 */
export function inspectAnswerContent(contentType: string | undefined, body: Uint8Array): 'answered' | 'empty' | 'unrecognised' {
  if (body.length > MAX_INSPECTED_ANSWER_BYTES) return 'unrecognised'
  const content = new AnswerContent()
  const text = Buffer.from(body).toString('utf8')
  if ((contentType ?? '').toLowerCase().includes('text/event-stream')) {
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const event = asObject(JSON.parse(payload))
        if (event) content.feed(event)
      } catch {
        // A partial or non-JSON event: judge on the rest.
      }
    }
  } else {
    try {
      const parsed = asObject(JSON.parse(text))
      if (parsed) content.feed(parsed)
    } catch {
      return 'unrecognised'
    }
  }
  if (!content.recognised) return 'unrecognised'
  return content.answered || content.truncated ? 'answered' : 'empty'
}

/**
 * True when a 2xx inference response carried no text, no refusal and no tool call. A
 * response cut off at the output cap is not judged: the request's own
 * max_tokens may have caused it.
 */
export function isEmptyAnswer(contentType: string | undefined, body: Uint8Array): boolean {
  return inspectAnswerContent(contentType, body) === 'empty'
}

const STREAM_ERROR_TAIL_BYTES = 256 * 1024

/**
 * True when a stream reported a failure partway through: an `event: error`
 * frame (what a seller sends when its provider throws after the stream
 * started), an Anthropic or Responses error event, or a chunk carrying an
 * `error` object. Such a stream ends normally on the wire, but it is not a
 * completed answer.
 */
export function hasStreamError(contentType: string | undefined, body: Uint8Array): boolean {
  if (!(contentType ?? '').toLowerCase().includes('text/event-stream')) return false
  // A stream stops at its error, so the error is at the end: a long stream
  // needs only its tail read (from the first whole line in it).
  let lines = Buffer.from(body.subarray(Math.max(0, body.length - STREAM_ERROR_TAIL_BYTES))).toString('utf8').split('\n')
  if (body.length > STREAM_ERROR_TAIL_BYTES) lines = lines.slice(1)
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === 'event: error' || trimmed === 'event:error') return true
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (!payload.startsWith('{')) continue
    try {
      const event = asObject(JSON.parse(payload))
      if (!event) continue
      if (event['type'] === 'error' || event['type'] === 'response.failed') return true
      if (asObject(event['error'])) return true
    } catch {
      // A partial or non-JSON event: judge on the rest.
    }
  }
  return false
}

/** Receipt failures that can only be the seller's: the signed response differs from what arrived. */
export function isSellerVerificationFailure(verificationError: string | null | undefined): boolean {
  return verificationError === 'response_hash_mismatch' || verificationError === 'invalid_signature'
}

/**
 * What a seller's stream, started with a success status, amounts to, checked in
 * this order: `error` (its provider failed after the stream started: the wire
 * ends normally, but the answer never completed), `unfinished` (it ended
 * without its protocol's end signal and without an error, so the answer was
 * cut off, before or after any text; `isUnfinished` says so, and says no when
 * the client left first, which is not the seller's doing), `empty` (no text
 * or tool call) or `other`.
 */
export function classifySellerStream(
  contentType: string | undefined,
  body: Uint8Array,
  isUnfinished: () => boolean,
): 'error' | 'unfinished' | 'empty' | 'other' {
  if (hasStreamError(contentType, body)) return 'error'
  if (isUnfinished()) return 'unfinished'
  if (isEmptyAnswer(contentType, body)) return 'empty'
  return 'other'
}
