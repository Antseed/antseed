import { createHash } from 'node:crypto'
import { MAX_INSPECTED_ANSWER_BYTES } from './response-quality.js'

type Json = Record<string, unknown>

/** What a tool call or an item counts besides its text, so many empty ones reach the limit too. */
const ITEM_BYTES = 128

export function asObject(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null
}

export const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : []
export const asText = (value: unknown): string => typeof value === 'string' ? value : ''

/** JSON that is the same whatever the order of the keys. Throws when nested too deep. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, part: unknown) => {
    const object = asObject(part)
    return object ? Object.fromEntries(Object.entries(object).sort(([a], [b]) => a < b ? -1 : 1)) : part
  })
}

/** A tool call's input by value: clients may send its JSON back with other spacing or key order. */
function inputJson(input: unknown): string {
  let value = input
  if (typeof input === 'string') {
    try { value = JSON.parse(input || '{}') } catch { /* a custom tool's plain text */ }
  }
  return canonicalJson(value)
}

/** How much may still be read, in UTF-8 bytes: as much as the quality check reads of a body. Answers that share one share the limit. */
export class ReadLimit {
  /** Something was left out, so what was read is not the whole answer. */
  exceeded = false
  private left = MAX_INSPECTED_ANSWER_BYTES

  /** Counts `bytes` more; false once they no longer fit. */
  take(bytes: number): boolean {
    this.left -= bytes
    if (this.left < 0) this.exceeded = true
    return !this.exceeded
  }
}

/** What of a model's answer a client sends back in any protocol: its text and its tool calls. Reasoning is often left out. */
export class Answer {
  private text = ''
  private readonly calls = new Map<unknown, { id: unknown; name: unknown; input: unknown }>()
  /** Ids of items that are neither. */
  private readonly otherIds: string[] = []

  constructor(private readonly limit = new ReadLimit()) {}

  addText(text: unknown): void {
    const added = asText(text)
    if (this.reads(Buffer.byteLength(added))) this.text += added
  }

  /** Adds to the tool call under `key`; a streamed one comes in parts. */
  addCall(key: unknown, { id, name, input }: { id?: unknown; name?: unknown; input?: unknown }): void {
    const call = this.calls.get(key)
    if (!this.reads((call ? 0 : ITEM_BYTES) + Buffer.byteLength(asText(id)) + Buffer.byteLength(asText(name)) + inputBytes(input))) return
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
      if (this.reads(ITEM_BYTES + Buffer.byteLength(id))) this.otherIds.push(id)
    }
  }

  /** Null when there is nothing to tell the answer by, or it was too long to read whole. */
  digest(): string | null {
    if (this.limit.exceeded) return null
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

  /** Whether `bytes` more still fit. When they don't, what was read is of no use and is let go. */
  private reads(bytes: number): boolean {
    if (this.limit.take(bytes)) return true
    this.text = ''
    this.calls.clear()
    this.otherIds.length = 0
    return false
  }
}

function inputBytes(input: unknown): number {
  if (typeof input === 'string') return Buffer.byteLength(input)
  if (!input) return 0
  try {
    return Buffer.byteLength(JSON.stringify(input))
  } catch {
    // Nested too deep to serialize.
    return Infinity
  }
}
