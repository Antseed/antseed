/**
 * Anthropic clients size a conversation against the context window by calling
 * `POST /v1/messages/count_tokens` before a turn. It looks like a completion
 * path but is not one: it must not reach a seller. Routed as a completion it
 * bills a full inference, spends seconds of model time, and answers with a
 * message body where the client expects `{ "input_tokens": n }` — so the tool
 * stalls on every turn that has context to measure.
 *
 * The buyer answers it locally instead, from the same tokenx estimate the
 * pricing layer uses (~95-98% of the real count).
 */

import { estimateTokensFromText } from '@antseed/node'
import { parseJsonObject } from '@antseed/api-adapter'

/** Anthropic's token-count endpoint, on any API version prefix. */
export function isCountTokensPath(path: string): boolean {
  const clean = (path.split('?')[0] ?? '').replace(/\/+$/, '')
  return clean.endsWith('/messages/count_tokens')
}

/**
 * The tokens one image costs in the prompt, when its size is not read: Anthropic's vision guide puts an image at
 * about (width x height) / 750 tokens, and resizes the largest to about 1.15 megapixels, some 1,600 tokens.
 */
const IMAGE_TOKENS = 1_600
/** The tokens one PDF page costs: Anthropic's PDF guide gives 1,500 to 3,000 a page, its text and its image. */
const PDF_PAGE_TOKENS = 2_250

/**
 * Estimate the prompt tokens an Anthropic `count_tokens` request would bill:
 * system prompt, tool definitions and the full message history, its images and
 * documents included. Structural JSON is skipped — only what a model actually
 * reads is counted. Null when the body is not a JSON object: there is nothing
 * to count, and the client is told so.
 */
export function estimateAnthropicPromptTokens(body: Uint8Array): number | null {
  const parsed = parseJsonObject(body)
  if (!parsed) return null

  const parts: string[] = []
  const media = { tokens: 0 }
  collectText(parsed['system'], parts)
  collectText(parsed['messages'], parts, media)
  for (const tool of asArray(parsed['tools'])) {
    const record = asRecord(tool)
    if (!record) continue
    collectText(record['name'], parts)
    collectText(record['description'], parts)
    // Schemas are read by the model verbatim, punctuation included.
    if (record['input_schema'] !== undefined) parts.push(JSON.stringify(record['input_schema']))
  }

  const text = parts.join('\n')
  return (text.length > 0 ? estimateTokensFromText(text) : 0) + media.tokens
}

/** The pages of a base64 PDF, as its page objects count them; one when none can be read. */
function pdfPages(data: string): number {
  const decoded = Buffer.from(data, 'base64').toString('latin1')
  const pages = decoded.match(/\/Type\s*\/Page(?![a-z])/g)?.length ?? 0
  return Math.max(1, pages)
}

/** Walk any Anthropic content shape (string, block, array of blocks) for text, and add up what its images and documents cost. */
function collectText(value: unknown, out: string[], media: { tokens: number } = { tokens: 0 }): void {
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value)
    return
  }
  for (const item of asArray(value)) {
    collectText(item, out, media)
  }
  const record = asRecord(value)
  if (!record) return
  const source = asRecord(record['source'])
  if (record['type'] === 'image') media.tokens += IMAGE_TOKENS
  if (record['type'] === 'document' && source) {
    // A text document is its text; a content document its blocks; a PDF its pages.
    if (typeof source['data'] === 'string' && source['type'] === 'text') out.push(source['data'])
    else if (source['type'] === 'content') collectText(source['content'], out, media)
    else if (typeof source['data'] === 'string') media.tokens += pdfPages(source['data']) * PDF_PAGE_TOKENS
    else media.tokens += PDF_PAGE_TOKENS
  }
  for (const key of ['text', 'content', 'thinking'] as const) {
    if (record[key] !== undefined) collectText(record[key], out, media)
  }
  // tool_use arguments and tool_result payloads are prompt text too.
  if (record['input'] !== undefined) out.push(JSON.stringify(record['input']))
  if (typeof record['name'] === 'string' && record['type'] === 'tool_use') out.push(record['name'])
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}
