/**
 * What a seller's successful answer held, for telemetry only (never used to
 * route or change a response): how many tool calls, whether it had text, and
 * the reasoning tokens its usage itemised. Read from the seller's own body, a
 * whole JSON answer or its event stream, in the seller's protocol. Only the
 * counts leave this module; the text is never kept.
 */

import { isReasoningUsageProtocol, parseJsonObject, parseSseBlock, reportedReasoningTokens, SseBlockScanner, type ReasoningUsageProtocol } from '@antseed/api-adapter'

type Json = Record<string, unknown>

/** Longer bodies are not read. */
const MAX_BODY_BYTES = 4 * 1024 * 1024

/** `value` as a JSON object, or null for anything else (an array included). */
function asObject(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null
}

/** Calls `visit` with each JSON object of the body, in order: an event stream's events, or one whole JSON answer. */
function visitBodyEvents(contentType: string | undefined, body: Uint8Array, visit: (event: Json) => void): void {
  if (body.length === 0 || body.length > MAX_BODY_BYTES) return
  if (!(contentType ?? '').toLowerCase().includes('text/event-stream')) {
    const answer = parseJsonObject(body)
    if (answer) visit(answer)
    return
  }
  // Lines may end in a lone CR, as SSE allows; the scanner reads LF and CRLF.
  const scanner = new SseBlockScanner()
  const blocks = scanner.push(Buffer.from(body).toString('utf8').replace(/\r\n?/g, '\n'))
  const rest = scanner.flush()
  if (rest !== null) blocks.push(rest)
  for (const block of blocks) {
    const data = parseSseBlock(block)?.data
    if (!data) continue
    const event = parseJsonObject(data)
    if (event) {
      visit(event)
      continue
    }
    // Some sellers send one object per line with no blank line between them.
    for (const line of data.split('\n')) {
      const single = parseJsonObject(line)
      if (single) visit(single)
    }
  }
}

export type ReplyFacts = {
  toolCalls: number
  hasText: boolean
  /** Null when the answer's usage itemises no reasoning; a reported 0 is kept. */
  reasoningTokens: number | null
}

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

class ReplyReader {
  /** Tool calls by a key unique within the answer (chat index, block index, item id). */
  private readonly calls = new Set<string>()
  text = false
  reasoningTokens: number | null = null

  constructor(private readonly protocol: ReasoningUsageProtocol) {}

  get toolCalls(): number {
    return this.calls.size
  }

  private usage(usage: unknown): void {
    const count = reportedReasoningTokens(usage, this.protocol)
    if (count !== undefined) this.reasoningTokens = count
  }

  private chatChoice(choice: Json, choiceIndex: number): void {
    for (const part of [asObject(choice['message']), asObject(choice['delta'])]) {
      if (!part) continue
      if (hasText(part['content'])) this.text = true
      if (Array.isArray(part['content']) && part['content'].some((block) => hasText(asObject(block)?.['text']))) this.text = true
      if (asObject(part['function_call'])) this.calls.add(`chat:${choiceIndex}:function_call`)
      if (!Array.isArray(part['tool_calls'])) continue
      part['tool_calls'].forEach((call, position) => {
        const index = asObject(call)?.['index']
        this.calls.add(`chat:${choiceIndex}:${typeof index === 'number' ? index : position}`)
      })
    }
  }

  private anthropicBlock(block: Json, index: unknown): void {
    const type = block['type']
    // Client tools only: a `server_tool_use` (web search and the like) is the seller's own.
    if (type === 'tool_use') this.calls.add(`block:${typeof index === 'number' ? index : this.calls.size}`)
    if ((type === 'text' || type === 'text_delta') && hasText(block['text'])) this.text = true
  }

  /** `key` names the item's place in the answer, so its added, done and final copies count once. */
  private responsesItem(item: Json, key: string): void {
    const type = item['type']
    // Calls of the client's own tools; built-in tools (web search and the like) are the seller's.
    if (type === 'function_call' || type === 'custom_tool_call') this.calls.add(key)
    if (type === 'message' && Array.isArray(item['content'])
      && item['content'].some((part) => hasText(asObject(part)?.['text']))) this.text = true
  }

  feed(event: Json): void {
    if (Array.isArray(event['choices'])) {
      event['choices'].forEach((choice, position) => {
        const parsed = asObject(choice)
        if (parsed) this.chatChoice(parsed, typeof parsed['index'] === 'number' ? parsed['index'] : position)
      })
      this.usage(event['usage'])
      return
    }
    // Anthropic: a whole message, or the stream's events.
    if (event['type'] === 'message' && Array.isArray(event['content'])) {
      event['content'].forEach((block, index) => {
        const parsed = asObject(block)
        if (parsed) this.anthropicBlock(parsed, index)
      })
      this.usage(event['usage'])
      return
    }
    if (event['type'] === 'message_start') {
      this.usage(asObject(event['message'])?.['usage'])
      return
    }
    if (event['type'] === 'content_block_start' || event['type'] === 'content_block_delta') {
      const block = asObject(event['content_block']) ?? asObject(event['delta'])
      if (block) this.anthropicBlock(block, event['index'])
      return
    }
    if (event['type'] === 'message_delta') {
      this.usage(event['usage'])
      return
    }
    // OpenAI Responses: a whole response, or the stream's events.
    const response = event['object'] === 'response' ? event : asObject(event['response'])
    if (response) {
      if (Array.isArray(response['output'])) {
        response['output'].forEach((item, index) => {
          const parsed = asObject(item)
          if (parsed) this.responsesItem(parsed, `output:${index}`)
        })
      }
      this.usage(response['usage'])
      return
    }
    if (event['type'] === 'response.output_text.delta' && hasText(event['delta'])) this.text = true
    if (event['type'] === 'response.output_item.added' || event['type'] === 'response.output_item.done') {
      const item = asObject(event['item'])
      if (!item) return
      const index = event['output_index']
      const id = [item['call_id'], item['id']].find((value) => typeof value === 'string' && value.length > 0)
      this.responsesItem(item, typeof index === 'number' ? `output:${index}` : `item:${String(id ?? this.calls.size)}`)
    }
  }
}

/**
 * The facts of one successful answer, or null when the body is too large or
 * holds nothing this reader recognises. `protocol` is the seller's: it picks
 * where the usage itemises reasoning, so another API's field is never read.
 */
export function replyFacts(contentType: string | undefined, body: Uint8Array, protocol: string | null): ReplyFacts | null {
  // Only a chat answer is a reply: an image, speech or decision answer has no text or tool calls to count.
  if (!isReasoningUsageProtocol(protocol)) return null
  const reader = new ReplyReader(protocol)
  let recognised = false
  visitBodyEvents(contentType, body, (event) => {
    recognised = true
    reader.feed(event)
  })
  return recognised ? { toolCalls: reader.toolCalls, hasText: reader.text, reasoningTokens: reader.reasoningTokens } : null
}

/** How many `reasoning` items a Responses request body holds; null when it is not read (too large, or not JSON). */
export function reasoningItemCount(body: Uint8Array): number | null {
  const parsed = body.length > MAX_BODY_BYTES ? null : parseJsonObject(body)
  if (!parsed) return null
  const input = Array.isArray(parsed['input']) ? parsed['input'] : []
  return input.filter((item) => asObject(item)?.['type'] === 'reasoning').length
}
