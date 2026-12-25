import { parseJsonObject } from '@antseed/api-adapter'
import { asJsonObject } from '@antseed/provider-core'

const MAX_SSE_ID_SCAN_BYTES = 65_536

function extractPreviousResponseId(fields: Record<string, unknown> | null): string | null {
  if (!fields) return null
  const id = fields['previous_response_id']
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null
}

function extractResponsesConversationId(fields: Record<string, unknown> | null): string | null {
  if (!fields) return null
  const conv = fields['conversation']
  if (typeof conv === 'string' && conv.trim().length > 0) return conv.trim()
  const convObj = asJsonObject(conv)
  if (typeof convObj?.['id'] === 'string' && convObj['id'].trim().length > 0) return convObj['id'].trim()
  return null
}

/** Extract stored OpenAI Responses continuation IDs (`previous_response_id` and `conversation`) from parsed body fields. */
export function extractResponsesContinuationIds(fields: Record<string, unknown> | null): {
  previousResponseId: string | null
  conversationId: string | null
} {
  return {
    previousResponseId: extractPreviousResponseId(fields),
    conversationId: extractResponsesConversationId(fields),
  }
}

/** Extract the response `id` from a buffered OpenAI Responses JSON payload. */
export function extractResponsesReplyId(body: Uint8Array): string | null {
  if (body.length === 0) return null
  const parsed = parseJsonObject(body)
  if (!parsed || parsed['error'] !== undefined) return null
  const id = parsed['id']
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null
}

/** Extract the response `id` from a single OpenAI Responses SSE `data:` line. */
export function extractResponsesStreamEventId(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return null
  const payload = trimmed.slice(5).trim()
  if (!payload || payload === '[DONE]') return null
  const parsed = parseJsonObject(payload)
  if (!parsed) return null
  const nested = asJsonObject(parsed['response'])
  const nestedId = nested?.['id']
  if (typeof nestedId === 'string' && nestedId.trim().length > 0) return nestedId.trim()
  if (parsed['object'] === 'response' && typeof parsed['id'] === 'string' && parsed['id'].trim().length > 0) {
    return parsed['id'].trim()
  }
  return null
}

/** Incremental bounded SSE scanner that extracts the first OpenAI Responses `id` from streamed chunks. */
export function createResponsesIdStreamScanner(): {
  feed: (bytes: Uint8Array) => void
  finish: () => string | null
} {
  const decoder = new TextDecoder()
  let capturedId: string | null = null
  let pending = ''
  let scannedBytes = 0

  const scan = (bytes: Uint8Array, flush: boolean): void => {
    if (capturedId !== null) return
    if (!flush) {
      if (scannedBytes >= MAX_SSE_ID_SCAN_BYTES) return
      scannedBytes += bytes.length
    }
    pending += decoder.decode(bytes, { stream: !flush })
    const lines = pending.split('\n')
    pending = flush ? '' : (lines.pop() ?? '')
    for (const line of lines) {
      const id = extractResponsesStreamEventId(line)
      if (id) {
        capturedId = id
        pending = ''
        break
      }
    }
  }

  return {
    feed: (bytes: Uint8Array) => scan(bytes, false),
    finish: () => {
      scan(new Uint8Array(0), true)
      return capturedId
    },
  }
}
