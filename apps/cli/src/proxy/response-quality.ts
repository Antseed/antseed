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

  /** OpenAI chat or legacy completion choice, or one streamed chunk of it. */
  chatChoice(choice: Json): void {
    const parts = [asObject(choice['message']), asObject(choice['delta'])].filter((part): part is Json => part !== null)
    // Only judge shapes we know: a chat message/delta or a legacy completion's text.
    if (parts.length === 0 && !('text' in choice)) return
    this.recognised = true
    if (hasText(choice['text'])) this.answered = true
    for (const part of parts) {
      // An audio answer (`message.audio`) is an answer too.
      if (hasText(part['content']) || hasText(part['refusal']) || asObject(part['function_call']) || asObject(part['audio'])
        || (Array.isArray(part['tool_calls']) && part['tool_calls'].length > 0)) this.answered = true
      if (Array.isArray(part['content']) && part['content'].some((block) => hasText(asObject(block)?.['text']) || hasText(asObject(block)?.['refusal']))) this.answered = true
    }
    if (choice['finish_reason'] === 'length') this.truncated = true
  }

  /** Anthropic content block (full message or `content_block_start`/`content_block_delta`). */
  anthropicBlock(block: Json): void {
    this.recognised = true
    const type = block['type']
    if (type === 'tool_use' || type === 'server_tool_use' || type === 'input_json_delta') this.answered = true
    if ((type === 'text' || type === 'text_delta') && hasText(block['text'])) this.answered = true
    // A compaction summary is the answer to a compaction request ("Claude returns a summary in place of a reply"):
    // the whole block, or its one `compaction_delta`. A failed compaction's block holds null, which answers nothing.
    if ((type === 'compaction' || type === 'compaction_delta') && hasText(block['content'])) this.answered = true
  }

  /**
   * OpenAI Responses output item. A message answers with text or a refusal; reasoning alone answers nothing; any
   * other item (a tool call of any kind, an approval request, a computer action) is an answer.
   */
  responsesItem(item: Json): void {
    this.recognised = true
    const type = item['type']
    if (typeof type === 'string' && type !== 'message' && type !== 'reasoning') this.answered = true
    if (type === 'message' && Array.isArray(item['content'])
      && item['content'].some((part) => hasText(asObject(part)?.['text']) || hasText(asObject(part)?.['refusal']))) this.answered = true
  }

  stopReason(reason: unknown): void {
    // A Messages answer that filled the model's context window is cut too ("Treat the response as truncated").
    if (reason === 'max_tokens' || reason === 'length' || reason === 'max_output_tokens' || reason === 'model_context_window_exceeded') this.truncated = true
    // A refusal is the model's answer, even when it carries no text.
    if (reason === 'refusal') this.answered = true
  }

  feed(event: Json): void {
    if (Array.isArray(event['choices'])) {
      for (const choice of event['choices']) {
        const parsed = asObject(choice)
        if (parsed) this.chatChoice(parsed)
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
    // A background job still queued or running has answered for now: its output comes later, from the same
    // job. Judged empty, it would be retried as a second paid job.
    if (response && event['object'] === 'response' && (response['status'] === 'queued' || response['status'] === 'in_progress')) {
      this.recognised = true
      this.answered = true
      return
    }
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

/** True for an event that ends its protocol's stream: a finish or stop reason, Anthropic's `message_stop`, or the Responses API's last event. */
function endsStream(event: Json): boolean {
  if (Array.isArray(event['choices'])) {
    return event['choices'].some((choice) => typeof asObject(choice)?.['finish_reason'] === 'string')
  }
  const type = event['type']
  if (type === 'message_stop') return true
  if (type === 'message_delta') return typeof asObject(event['delta'])?.['stop_reason'] === 'string'
  return type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed'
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
 * Whether a body is an event stream: its content type says so, or it names none and its first line is an SSE
 * field or comment.
 */
function isEventStream(contentType: string | undefined, body: Uint8Array): boolean {
  if (contentType && contentType.trim().length > 0) return contentType.toLowerCase().includes('text/event-stream')
  const start = Buffer.from(body.subarray(0, 64)).toString('utf8').replace(/^\uFEFF/, '').trimStart()
  return /^(?::|data:|event:|id:|retry:)/.test(start)
}

/**
 * What a client got from an SSE stream, to tell a whole answer from one that is
 * not: `empty` (recognised, with no text, refusal or tool call), `no_events` (no
 * complete event with a JSON payload at all), `unfinished` (content, but no
 * complete end event: a finish or stop reason, `[DONE]`, Anthropic's
 * `message_stop` or the Responses API's last event) or `answered`. A stream
 * too long to read, or in a format this does not recognise, counts as
 * `answered`. Routing and seller health read only `unfinished` from it (a seller's
 * stream that stopped before its end); emptiness is theirs to judge with isEmptyAnswer.
 */
export function streamAnswerState(contentType: string | undefined, body: Uint8Array): 'answered' | 'empty' | 'no_events' | 'unfinished' {
  if (body.length > MAX_INSPECTED_ANSWER_BYTES || !isEventStream(contentType, body)) return 'answered'
  const content = new AnswerContent()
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
  if (!(content.recognised || anthropicStream) || content.truncated) return 'answered'
  if (!content.answered) return 'empty'
  return ended ? 'answered' : 'unfinished'
}

/**
 * True when a 2xx inference response carried no text, no refusal and no tool call. A
 * response cut off at the output cap is not judged: the request's own
 * max_tokens may have caused it.
 */
export function isEmptyAnswer(contentType: string | undefined, body: Uint8Array): boolean {
  if (body.length > MAX_INSPECTED_ANSWER_BYTES) return false
  const content = new AnswerContent()
  const text = Buffer.from(body).toString('utf8')
  if (isEventStream(contentType, body)) {
    // The events as streamAnswerState reads them: each whole event's data lines joined.
    for (const data of completeSseEventData(text)) {
      const payload = data.trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const event = asObject(JSON.parse(payload))
        if (!event) continue
        // An Anthropic message stream is recognised by its events, as streamAnswerState recognises it: one that opens
        // its message (with empty content) and ends it with no content block is empty, as the same message sent
        // as one JSON body is.
        if (typeof event['type'] === 'string' && ANTHROPIC_STREAM_EVENTS.has(event['type'])) content.recognised = true
        content.feed(event)
      } catch {
        // A partial or non-JSON event: judge on the rest.
      }
    }
  } else {
    try {
      const parsed = asObject(JSON.parse(text))
      if (parsed) content.feed(parsed)
    } catch {
      return false
    }
  }
  return content.recognised && !content.answered && !content.truncated
}

/**
 * True when the request itself asks for no output, so an answer without any is what it asked for, not an
 * empty one: a Responses cache prewarm (`prompt_cache_options.prewarm`, which "prepares the prompt cache
 * without generating output"), `generate: false`, or an output limit of zero (a Messages prewarm is
 * `max_tokens: 0`).
 */
export function requestAsksForNoOutput(fields: Record<string, unknown> | null): boolean {
  if (!fields) return false
  if (asObject(fields['prompt_cache_options'])?.['prewarm'] === true || fields['generate'] === false) return true
  return requestOutputCap(fields) === 0
}

/**
 * The output limit a request sets, as the APIs and the translation read it: Chat's `max_completion_tokens` over
 * its deprecated `max_tokens`, then Responses' `max_output_tokens`. Null when it sets none.
 */
export function requestOutputCap(fields: Record<string, unknown> | null): number | null {
  if (!fields) return null
  const cap = [fields['max_completion_tokens'], fields['max_tokens'], fields['max_output_tokens']]
    .find((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return cap ?? null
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
  if (!isEventStream(contentType, body)) return false
  // A stream stops at its error, so the error is at the end: a long stream
  // needs only its tail read (from the first whole event in it).
  let text = Buffer.from(body.subarray(Math.max(0, body.length - STREAM_ERROR_TAIL_BYTES))).toString('utf8')
  if (body.length > STREAM_ERROR_TAIL_BYTES) text = text.slice(Math.max(0, text.replace(/\r\n?/g, '\n').indexOf('\n\n') + 2))
  // An `event: error` frame, whatever its data (a relay sends plain text): read before the data is.
  if (/(?:^|\n)event: ?error[ \t]*(?:\r?\n|$)/.test(text)) return true
  // The last event may not have ended with a blank line: an error is still an error.
  for (const data of completeSseEventData(`${text}\n\n`)) {
    const payload = data.trim()
    if (!payload.startsWith('{')) continue
    try {
      const event = asObject(JSON.parse(payload))
      if (!event) continue
      if (event['type'] === 'error' || event['type'] === 'response.failed') return true
      if (asObject(event['error'])) return true
      // Some OpenAI-compatible servers end an answer whose generation failed with finish_reason "error".
      if (Array.isArray(event['choices']) && event['choices'].some((choice) => asObject(choice)?.['finish_reason'] === 'error')) return true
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
