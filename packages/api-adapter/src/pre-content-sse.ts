import type { SerializedHttpResponse } from './types.js';
import {
  headerValue,
  isStreamError,
  isStreamErrorType,
  parseJsonObject,
} from './utils.js';

type Json = Record<string, unknown>;

/**
 * Whether an SSE stream should keep holding headers before failover, commit to
 * the client, or treat the stream as failed before any content arrived.
 */
export type PreContentState = 'holding' | 'commit' | 'failed';

/** Classification of one parsed SSE JSON event for pre-content failover and billing. */
export type PreContentEventKind = 'opening' | 'content' | 'terminal' | 'failed' | 'unrecognized';

/** Structured details extracted from an in-stream SSE error event. */
export interface StreamErrorDetails {
  code: string | null;
  type: string | null;
  message: string | null;
  /** True when the error code/type indicates a client/request problem rather than a broken seller. */
  requestCaused: boolean;
}

/**
 * Distinct abort reason name used when the buyer proxy aborts a held SSE stream
 * that already emitted a pre-content error event and failed to close within the
 * grace window. Unlike `AbortError`, buyer-core finalizes the observed pre-content
 * bytes through the exact capped `cutOff` path instead of max-output partial pricing.
 */
export const PRE_CONTENT_FAILED_ABORT_ERROR_NAME = 'AntseedPreContentFailedAbortError';

export function createPreContentFailedAbortError(
  message = 'stream failed before content and did not close in time',
): Error {
  const err = new Error(message);
  err.name = PRE_CONTENT_FAILED_ABORT_ERROR_NAME;
  return err;
}

/** Optional transport context for `isEarlyFailedSseResponse` / `createPreContentSseInspector`. */
export interface EarlyFailedSseOptions {
  /** True when the response arrived over the streaming transport (`streamingStart` / `onResponseStart`). */
  isStreaming?: boolean;
}

/** Incremental pre-content SSE inspector (shared by seller streaming path and `isEarlyFailedSseResponse`). */
export interface PreContentSseInspector {
  readonly isDecided: boolean;
  feed(chunk: Uint8Array): void;
  finish(): boolean;
}

const SSE_DECODE_CHUNK_BYTES = 16_384;
/** Maximum aggregate UTF-8 bytes retained for a single pending SSE event (completed data lines + partial line). */
const MAX_INSPECTOR_EVENT_BYTES = 4 * 1024 * 1024;

/** Exact UTF-8 byte length of a JS string without allocating a Uint8Array (environment-free). */
function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

const ANTHROPIC_STREAM_EVENT_TYPES = new Set([
  'message_start',
  'message_delta',
  'message_stop',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'ping',
]);

/**
 * Keys recognized on OpenAI Chat `delta` / `message` objects. Any other key
 * carrying a non-empty value fails open so unfamiliar streaming fields (such as
 * provider-specific reasoning fields) are never held or killed.
 */
const KNOWN_CHAT_DELTA_KEYS = new Set([
  'role',
  'content',
  'refusal',
  'reasoning_content',
  'reasoning',
  'reasoning_encrypted',
  'reasoning_details',
  'tool_calls',
  'function_call',
  'audio',
  'images',
]);

const REQUEST_CAUSED_ERROR_CODES = new Set([
  'context_length_exceeded',
  'invalid_request',
  'invalid_request_error',
  'max_tokens_exceeded',
  'request_too_large',
  'content_policy_violation',
  'invalid_prompt',
  'string_above_max_length',
  'model_context_window_exceeded',
  'bad_request',
  'unsupported_parameter',
  'invalid_value',
  'missing_required_parameter',
  'invalid_image',
  'invalid_image_format',
  'image_parse_error',
  'validation_error',
  'cyber_policy',
  'bio_policy',
  'misalignment_policy_violation',
  'audio_too_large',
  'audio_too_short',
  'invalid_audio',
  'invalid_audio_data',
  'invalid_audio_format',
  'missing_audio_sample_rate',
  'invalid_access_program',
  'unsupported_access_program',
]);

const OPENING_METADATA_EVENT_TYPES = new Set([
  'response.metadata',
  'codex.response.metadata',
  'responsesapi.websocket_timing',
]);

const REQUEST_CAUSED_ERROR_TYPES = new Set([
  'invalid_request',
  'invalid_request_error',
  'max_tokens_exceeded',
  'request_too_large',
  'content_policy_violation',
  'validation_error',
]);

function asObject(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

function hasNonEmptyValue(value: unknown): boolean {
  if (typeof value === 'string') return value.length > 0;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value as Json).length > 0;
  return false;
}

function hasItems(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/** True when a `content-type` header value denotes Server-Sent Events (`text/event-stream`). */
export function isSseContentType(contentType: string | undefined): boolean {
  return (contentType ?? '').toLowerCase().includes('text/event-stream');
}

function responsesPartHasPreContent(part: Json): boolean {
  return hasNonEmptyString(part['text'])
    || hasNonEmptyString(part['refusal'])
    || hasNonEmptyString(part['transcript'])
    || hasNonEmptyString(part['audio']);
}

function responsesItemHasPreContent(item: Json): boolean {
  const type = item['type'];
  if (typeof type === 'string' && (type.endsWith('_call') || type === 'mcp_approval_request')) return true;
  if (type === 'message') {
    return Array.isArray(item['content']) && item['content'].some((part) => {
      const obj = asObject(part);
      return obj !== null && responsesPartHasPreContent(obj);
    });
  }
  if (type === 'reasoning') {
    if (hasNonEmptyString(item['encrypted_content'])) return true;
    if (Array.isArray(item['summary']) && item['summary'].some((part) => hasNonEmptyString(asObject(part)?.['text']))) return true;
    if (Array.isArray(item['content']) && item['content'].some((part) => hasNonEmptyString(asObject(part)?.['text']))) return true;
    return false;
  }
  // Fail open on unfamiliar output item types rather than holding forever.
  return typeof type === 'string' && type.length > 0;
}

function responsesOutputHasPreContent(output: unknown): boolean {
  if (!Array.isArray(output)) return false;
  return output.some((item) => {
    const obj = asObject(item);
    return obj !== null && responsesItemHasPreContent(obj);
  });
}

function anthropicBlockHasPreContent(block: Json): boolean {
  const type = block['type'];
  if (
    type === 'tool_use'
    || type === 'server_tool_use'
    || type === 'mcp_tool_use'
    || type === 'redacted_thinking'
    || (typeof type === 'string' && type.endsWith('_tool_result'))
  ) return true;
  if (type === 'text') return hasNonEmptyString(block['text']);
  if (type === 'thinking') return hasNonEmptyString(block['thinking']) || hasNonEmptyString(block['signature']);
  if (type === 'compaction') return hasNonEmptyValue(block['content']) || hasNonEmptyValue(block['encrypted_content']);
  // Fail open on unfamiliar content block types.
  return typeof type === 'string' && type.length > 0;
}

function anthropicDeltaHasPreContent(delta: Json): boolean {
  const type = delta['type'];
  if (type === 'text_delta') return hasNonEmptyString(delta['text']);
  if (type === 'thinking_delta') return hasNonEmptyString(delta['thinking']);
  if (type === 'input_json_delta') return hasNonEmptyString(delta['partial_json']);
  if (type === 'signature_delta') return hasNonEmptyString(delta['signature']);
  if (type === 'citations_delta') return asObject(delta['citation']) !== null;
  if (type === 'compaction_delta') return hasNonEmptyValue(delta['content']) || hasNonEmptyValue(delta['encrypted_content']);
  // Fail open on unfamiliar delta types that carry data.
  return hasNonEmptyValue(delta);
}

/**
 * Classifies one parsed SSE JSON event across OpenAI Responses, Anthropic Messages,
 * and OpenAI Chat/Completions for pre-content failover and billing agreement.
 */
export function classifyPreContentEvent(event: Json, eventName = ''): PreContentEventKind {
  if (isStreamError(event) || isStreamErrorType(eventName)) return 'failed';

  // OpenAI Chat / Legacy Completions
  if (Array.isArray(event['choices'])) {
    let sawTerminal = false;
    let sawUnfamiliar = false;
    for (const rawChoice of event['choices']) {
      const choice = asObject(rawChoice);
      if (!choice) continue;
      if (hasNonEmptyString(choice['text'])) return 'content';
      for (const part of [asObject(choice['delta']), asObject(choice['message'])]) {
        if (!part) continue;
        if (
          hasNonEmptyString(part['content'])
          || (Array.isArray(part['content']) && part['content'].length > 0)
          || hasNonEmptyString(part['refusal'])
          || hasNonEmptyString(part['reasoning_content'])
          || hasNonEmptyString(part['reasoning'])
          || part['reasoning_encrypted'] === true
          || hasItems(part['reasoning_details'])
          || hasItems(part['tool_calls'])
          || asObject(part['function_call']) !== null
          || asObject(part['audio']) !== null
          || hasItems(part['images'])
        ) {
          return 'content';
        }
        // Fail open on unfamiliar non-empty delta/message fields (e.g. provider-specific reasoning keys).
        for (const [key, value] of Object.entries(part)) {
          if (!KNOWN_CHAT_DELTA_KEYS.has(key) && hasNonEmptyValue(value)) {
            sawUnfamiliar = true;
          }
        }
      }
      if (hasNonEmptyString(choice['finish_reason'])) sawTerminal = true;
    }
    if (sawUnfamiliar) return 'unrecognized';
    return sawTerminal ? 'terminal' : 'opening';
  }

  const rawType = event['type'];
  const type = typeof rawType === 'string'
    ? rawType
    : (eventName.startsWith('response.') || ANTHROPIC_STREAM_EVENT_TYPES.has(eventName) || OPENING_METADATA_EVENT_TYPES.has(eventName) ? eventName : undefined);

  if (typeof type === 'string' && OPENING_METADATA_EVENT_TYPES.has(type)) {
    return 'opening';
  }

  // OpenAI Responses
  if (typeof type === 'string' && type.startsWith('response.')) {
    if (type === 'response.completed' || type === 'response.incomplete') {
      return responsesOutputHasPreContent(asObject(event['response'])?.['output']) ? 'content' : 'terminal';
    }
    if (type === 'response.created' || type === 'response.in_progress' || type === 'response.queued') {
      return responsesOutputHasPreContent(asObject(event['response'])?.['output']) ? 'content' : 'opening';
    }
    if (type.endsWith('.delta')) {
      return hasNonEmptyValue(event['delta']) ? 'content' : 'opening';
    }
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const item = asObject(event['item']);
      return item && responsesItemHasPreContent(item) ? 'content' : 'opening';
    }
    if (
      type === 'response.content_part.added'
      || type === 'response.content_part.done'
      || type === 'response.reasoning_summary_part.added'
      || type === 'response.reasoning_summary_part.done'
    ) {
      const part = asObject(event['part']);
      return part && responsesPartHasPreContent(part) ? 'content' : 'opening';
    }
    if (
      type === 'response.output_text.done'
      || type === 'response.refusal.done'
      || type === 'response.reasoning_text.done'
      || type === 'response.reasoning_summary_text.done'
      || type === 'response.function_call_arguments.done'
      || type === 'response.custom_tool_call_input.done'
      || type === 'response.mcp_call_arguments.done'
      || type === 'response.code_interpreter_call_code.done'
    ) {
      return hasNonEmptyString(event['text'])
        || hasNonEmptyString(event['refusal'])
        || hasNonEmptyString(event['arguments'])
        || hasNonEmptyString(event['input'])
        || hasNonEmptyString(event['code'])
        ? 'content'
        : 'opening';
    }
    if (type.endsWith('.partial_image')) {
      return hasNonEmptyString(event['partial_image_b64']) || hasNonEmptyValue(event['result']) ? 'content' : 'opening';
    }
    return 'unrecognized';
  }

  // Anthropic Messages
  if (type === 'ping' || type === 'content_block_stop') return 'opening';
  if (type === 'message_start') {
    const message = asObject(event['message']);
    if (Array.isArray(message?.['content']) && message['content'].some((raw) => {
      const block = asObject(raw);
      return block !== null && anthropicBlockHasPreContent(block);
    })) {
      return 'content';
    }
    return 'opening';
  }
  if (type === 'content_block_start') {
    const block = asObject(event['content_block']);
    return block && anthropicBlockHasPreContent(block) ? 'content' : 'opening';
  }
  if (type === 'content_block_delta') {
    const delta = asObject(event['delta']);
    return delta && anthropicDeltaHasPreContent(delta) ? 'content' : 'opening';
  }
  if (type === 'message_delta') {
    return hasNonEmptyString(asObject(event['delta'])?.['stop_reason']) ? 'terminal' : 'opening';
  }
  if (type === 'message_stop') return 'terminal';

  return 'unrecognized';
}

/**
 * Extracts structured error details from an in-stream error event (OpenAI Responses
 * `response.failed`, Anthropic `error`, or inline `{ error }` chunk) and classifies
 * whether the error is request-caused (e.g. `context_length_exceeded`).
 */
export function extractStreamErrorDetails(event: Json, eventName = ''): StreamErrorDetails | null {
  if (!isStreamError(event) && !isStreamErrorType(eventName)) return null;
  const responseErr = asObject(asObject(event['response'])?.['error']);
  const directErr = asObject(event['error']);
  const errObj = responseErr ?? directErr;
  const code = typeof errObj?.['code'] === 'string' && errObj['code'].length > 0
    ? errObj['code']
    : typeof event['code'] === 'string' && event['code'].length > 0
      ? event['code']
      : null;
  const type = typeof errObj?.['type'] === 'string' && errObj['type'].length > 0
    ? errObj['type']
    : null;
  const message = typeof errObj?.['message'] === 'string' && errObj['message'].length > 0
    ? errObj['message']
    : typeof event['message'] === 'string' && event['message'].length > 0
      ? event['message']
      : null;
  const normCode = code?.toLowerCase() ?? '';
  const normType = type?.toLowerCase() ?? '';
  const requestCaused = REQUEST_CAUSED_ERROR_CODES.has(normCode) || REQUEST_CAUSED_ERROR_TYPES.has(normType);
  return { code, type, message, requestCaused };
}

/**
 * Creates an incremental pre-content SSE inspector that stops processing as soon
 * as content, a closed clean terminal event, or a fail-open unrecognized frame arrives.
 * Used directly on the seller's streaming path (so mid-stream provider exceptions
 * after content are never misclassified as pre-content failures) and by
 * `isEarlyFailedSseResponse`.
 */
export function createPreContentSseInspector(
  statusCode: number,
  headers: Record<string, string>,
  options?: EarlyFailedSseOptions,
): PreContentSseInspector {
  const contentType = headerValue(headers, 'content-type').trim();
  const isSseHeader = isSseContentType(contentType);
  const isSseTransport = isSseHeader || (options?.isStreaming === true && !contentType);
  if (statusCode < 200 || statusCode >= 300 || (contentType && !isSseHeader)) {
    return {
      isDecided: true,
      feed: () => {},
      finish: () => false,
    };
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });
  let sawAnyBytes = false;
  let currentLine = '';
  let currentLineBytes = 0;
  let pendingCr = false;
  let eventName = '';
  let dataLines: string[] = [];
  let completedDataBytes = 0;
  let sawAnyEvent = false;
  let sawOpening = false;
  let sawSseMeta = false;
  let sawError = false;
  let decided: boolean | null = null;
  let finished = false;
  let finishedResult = false;

  const clearPendingBuffers = (): void => {
    currentLine = '';
    currentLineBytes = 0;
    dataLines = [];
    completedDataBytes = 0;
  };

  const markIrreversibleError = (): void => {
    sawError = true;
    if (decided === null) decided = true;
    clearPendingBuffers();
  };

  const failOpenOverflow = (): void => {
    clearPendingBuffers();
    if (!sawError) decided = false;
  };

  const resolveEvent = (closed: boolean): void => {
    if (decided !== null) return;
    const name = eventName.trim();
    const lines = dataLines;
    eventName = '';
    dataLines = [];
    completedDataBytes = 0;
    if (name === '' && lines.length === 0) return;

    const namedError = isStreamErrorType(name);
    if (namedError) {
      markIrreversibleError();
      return;
    }

    if (lines.length === 0) {
      if (name !== '') sawSseMeta = true;
      return;
    }

    const joined = lines.join('\n').trim();
    if (joined === '') return;
    if (joined === '[DONE]') {
      if (closed) {
        sawAnyEvent = true;
        if (!sawError) decided = false;
      } else {
        sawSseMeta = true;
      }
      return;
    }

    const parsedWhole = joined.startsWith('{') ? parseJsonObject(joined) : null;
    if (parsedWhole) {
      sawAnyEvent = true;
      const kind = classifyPreContentEvent(parsedWhole, name);
      if (kind === 'content') {
        if (!sawError) decided = false;
        return;
      }
      if (kind === 'failed') {
        markIrreversibleError();
        return;
      }
      if (kind === 'terminal' || kind === 'unrecognized') {
        if (!sawError) decided = false;
        return;
      }
      sawOpening = true;
      return;
    }

    // Multiple data: lines that did not join into one JSON object (line-delimited SSE).
    if (lines.length > 1) {
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (trimmed === '') continue;
        if (trimmed === '[DONE]') {
          if (closed) {
            sawAnyEvent = true;
            if (!sawError) {
              decided = false;
              return;
            }
          } else {
            sawSseMeta = true;
          }
          continue;
        }
        const parsedLine = trimmed.startsWith('{') ? parseJsonObject(trimmed) : null;
        if (!parsedLine) {
          sawAnyEvent = true;
          // After a recognized SSE opening event, an unclosed truncated non-JSON line
          // at EOF is a cut-off stream (early-failed), not a fail-open custom payload.
          if (!sawError && (closed || !sawOpening)) {
            decided = false;
            return;
          }
          continue;
        }
        sawAnyEvent = true;
        const kind = classifyPreContentEvent(parsedLine, name);
        if (kind === 'content') {
          if (!sawError) {
            decided = false;
            return;
          }
          continue;
        }
        if (kind === 'failed') {
          markIrreversibleError();
          return;
        }
        if (kind === 'terminal' || kind === 'unrecognized') {
          if (!sawError) {
            decided = false;
            return;
          }
          continue;
        }
        sawOpening = true;
      }
      return;
    }

    // Single non-JSON, non-[DONE] data line (e.g. `data: partial\n\n` vs truncated
    // JSON at EOF after a recognized opening frame vs `event: error\ndata: Upstream timed out`).
    sawAnyEvent = true;
    if (!sawError && (closed || !sawOpening)) decided = false;
  };

  const processLine = (line: string, endsLine: boolean): void => {
    if (decided !== null) return;
    if (line === '') {
      resolveEvent(true);
      return;
    }
    const colon = line.indexOf(':');
    if (colon === -1) {
      // Non-empty line with no colon: non-SSE text fails open, except a truncated
      // trailing line at EOF after a recognized SSE opening event.
      if (!sawError && !(sawOpening && !endsLine)) decided = false;
      return;
    }
    const field = line.slice(0, colon);
    let value = line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === '' || field === 'id' || field === 'retry') {
      sawSseMeta = true;
      return;
    }
    if (field === 'event') {
      sawSseMeta = true;
      eventName = value;
      if (isStreamErrorType(value.trim())) markIrreversibleError();
      return;
    }
    if (field === 'data') {
      completedDataBytes += utf8ByteLength(value) + 1;
      if (completedDataBytes > MAX_INSPECTOR_EVENT_BYTES) {
        failOpenOverflow();
        return;
      }
      dataLines.push(value);
      return;
    }
    // Unknown field name: non-SSE body, fail open unless already errored.
    if (!sawError) decided = false;
  };

  const feedChunkText = (chunk: string): void => {
    let start = 0;
    const len = chunk.length;
    if (pendingCr && len > 0) {
      pendingCr = false;
      if (chunk.charCodeAt(0) === 0x0a /* \n */) start = 1;
    }
    for (let i = start; i < len && decided === null; i += 1) {
      const ch = chunk.charCodeAt(i);
      if (ch === 0x0a /* \n */ || ch === 0x0d /* \r */) {
        const segment = chunk.slice(start, i);
        const segBytes = utf8ByteLength(segment);
        if (completedDataBytes + currentLineBytes + segBytes > MAX_INSPECTOR_EVENT_BYTES) {
          failOpenOverflow();
          return;
        }
        const line = currentLine.length === 0 ? segment : currentLine + segment;
        currentLine = '';
        currentLineBytes = 0;
        processLine(line, true);
        if (decided !== null) return;
        if (ch === 0x0d) {
          if (i + 1 < len) {
            if (chunk.charCodeAt(i + 1) === 0x0a) i += 1;
          } else {
            pendingCr = true;
          }
        }
        start = i + 1;
      }
    }
    if (decided === null && start < len) {
      const rem = chunk.slice(start);
      const remBytes = utf8ByteLength(rem);
      if (completedDataBytes + currentLineBytes + remBytes > MAX_INSPECTOR_EVENT_BYTES) {
        failOpenOverflow();
        return;
      }
      currentLine += rem;
      currentLineBytes += remBytes;
    }
  };

  return {
    get isDecided(): boolean {
      return decided !== null || finished;
    },
    feed(chunk: Uint8Array): void {
      if (decided !== null || finished || chunk.length === 0) return;
      sawAnyBytes = true;
      for (let offset = 0; offset < chunk.length && decided === null; offset += SSE_DECODE_CHUNK_BYTES) {
        const slice = chunk.subarray(offset, Math.min(chunk.length, offset + SSE_DECODE_CHUNK_BYTES));
        const text = decoder.decode(slice, { stream: true });
        if (text.length > 0) feedChunkText(text);
      }
    },
    finish(): boolean {
      if (finished) return finishedResult;
      finished = true;
      if (!sawAnyBytes) {
        finishedResult = isSseTransport;
        return finishedResult;
      }
      if (decided === null) {
        const rest = decoder.decode();
        if (rest.length > 0) feedChunkText(rest);
      }
      if (decided === null && currentLine.length > 0) {
        processLine(currentLine, false);
      }
      if (decided === null) {
        resolveEvent(false);
      }
      if (decided !== null) {
        finishedResult = decided;
      } else if (sawError || sawOpening) {
        finishedResult = true;
      } else {
        finishedResult = (isSseTransport || sawSseMeta) && !sawAnyEvent;
      }
      return finishedResult;
    },
  };
}

/**
 * Canonical buyer + seller check: true when a 2xx SSE response failed or hit EOF
 * before delivering any content-bearing output, clean terminal event, or fail-open
 * unrecognized frame.
 *
 * - Guards explicit non-SSE `content-type` (e.g. `text/plain`, `application/json`),
 *   while still scanning omitted `content-type` (e.g. Codex/Responses upstreams).
 * - When `options.isStreaming` is true and `content-type` is omitted, an empty
 *   2xx streaming body is treated as an early-failed SSE stream (matching proxy
 *   failover), while empty non-streaming responses remain false.
 * - Handles LF, bare CR, and CRLF line endings identically to `SseStreamTracker`.
 * - Decodes incrementally in 16 KiB slices and returns immediately (`false`) on
 *   the first content event, closed clean terminal event (including closed
 *   `data: [DONE]`), or fail-open unrecognized frame.
 */
export function isEarlyFailedSseResponse(
  response: Pick<SerializedHttpResponse, 'statusCode' | 'headers' | 'body'>,
  options?: EarlyFailedSseOptions,
): boolean {
  const inspector = createPreContentSseInspector(response.statusCode, response.headers, options);
  if (!inspector.isDecided && response.body.length > 0) {
    inspector.feed(response.body);
  }
  return inspector.finish();
}
