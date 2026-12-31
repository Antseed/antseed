import type { SerializedHttpResponse, ServiceApiProtocol } from './types.js';
import {
  normalizeAnthropicMessagesResponseBody,
  normalizeOpenAIChatResponseBody,
  normalizeOpenAIResponsesResponseBody,
  renderCanonicalResponseToAnthropicMessagesBody,
  renderCanonicalResponseToOpenAIChatBody,
  renderCanonicalResponseToOpenAIResponsesBody,
  type CanonicalLlmResponse,
  type NamespacedTool,
} from './canonical.js';
import {
  encodeJson,
  encodeText,
  endedWithoutAnswer,
  extractErrorMessage,
  headerValue,
  isNonEmptyString,
  isStreamError,
  NO_ANSWER_ERROR,
  openAIChatFinishReason,
  parseJsonObject,
  parseSseBlock,
  reasoningUsageFields,
  TOOL_NOT_ALLOWED_MESSAGE,
  type ReportedUsage,
} from './utils.js';

const decoder = new TextDecoder();

export interface ServiceApiResponseTransformOptions {
  from: ServiceApiProtocol;
  to: ServiceApiProtocol;
  streamRequested?: boolean;
  fallbackModel?: string | null;
  /** The client takes the model's reasoning (see `includeReasoning` on transformRequest). */
  includeReasoning?: boolean;
  /** See `namespacedTools` on transformRequest. */
  namespacedTools?: ReadonlyMap<string, NamespacedTool>;
  /** See `unnamedToolName` on transformRequest. */
  unnamedToolName?: string;
  /** See `allowedToolNames` on transformRequest. */
  allowedToolNames?: ReadonlySet<string>;
}

export interface ServiceApiResponseTransformResult {
  response: SerializedHttpResponse;
  /**
   * Present for any translated 2xx JSON answer: true when the model stopped with no text
   * and no tool call under a normal finish reason (`endedWithoutAnswer`). With an error response, it
   * says this of the 2xx the seller sent, which it may have charged for.
   */
  noAnswer?: boolean;
}

type ResponseNormalizer = (
  body: Record<string, unknown>,
  fallbacks: { id: string; model: string; requestedModel?: string | null },
) => CanonicalLlmResponse;
type ResponseRenderer = (response: CanonicalLlmResponse, options: ServiceApiResponseTransformOptions) => Record<string, unknown>;

const RESPONSE_NORMALIZERS: Partial<Record<ServiceApiProtocol, ResponseNormalizer>> = {
  'anthropic-messages': normalizeAnthropicMessagesResponseBody,
  'openai-chat-completions': normalizeOpenAIChatResponseBody,
  'openai-responses': normalizeOpenAIResponsesResponseBody,
};

const RESPONSE_RENDERERS: Partial<Record<ServiceApiProtocol, ResponseRenderer>> = {
  'anthropic-messages': (response, { unnamedToolName }) => renderCanonicalResponseToAnthropicMessagesBody(response, unnamedToolName),
  'openai-chat-completions': (response) => renderCanonicalResponseToOpenAIChatBody(response),
  'openai-responses': (response, { namespacedTools }) => renderCanonicalResponseToOpenAIResponsesBody(response, namespacedTools),
};

export function transformResponse(
  response: SerializedHttpResponse,
  options: ServiceApiResponseTransformOptions,
): SerializedHttpResponse | null {
  return transformResponseWithOutcome(response, options)?.response ?? null;
}

export function transformResponseWithOutcome(
  response: SerializedHttpResponse,
  options: ServiceApiResponseTransformOptions,
): ServiceApiResponseTransformResult | null {
  if (options.from === options.to) return { response };

  const normalize = RESPONSE_NORMALIZERS[options.from];
  const render = RESPONSE_RENDERERS[options.to];
  if (!normalize || !render) return null;

  // An error sent as an event stream is read as the JSON error it stands for, in the seller's protocol.
  const source = errorEventStreamAsJson(response, options.from);
  const parsed = parseJsonObject(source.body);
  if (!parsed) return { response };

  if (source.statusCode >= 400) {
    return { response: transformErrorResponse(source, parsed, options) };
  }

  const normalized = normalize(parsed, {
    id: fallbackResponseId(response.requestId, options.to),
    model: options.fallbackModel ?? 'unknown',
    requestedModel: options.fallbackModel ?? null,
  });
  const { reasoning: _reasoning, reasoningModel: _reasoningModel, ...withoutReasoning } = normalized;
  const canonical: CanonicalLlmResponse = options.includeReasoning === true ? normalized : withoutReasoning;
  const noAnswer = response.statusCode < 300
    ? canonicalEndedWithoutAnswer(canonical)
    : undefined;
  if (noAnswer !== undefined && saysItFailed(parsed, options.from)) {
    return { response: transformErrorResponse({ ...response, statusCode: 424 }, FAILED_ANSWER_ERROR, options), noAnswer };
  }
  const { allowedToolNames } = options;
  if (noAnswer !== undefined && allowedToolNames && canonical.output.some((item) => item.type === 'function_call' && !allowedToolNames.has(item.name))) {
    return { response: transformErrorResponse({ ...response, statusCode: 424 }, { error: { type: 'api_error', message: TOOL_NOT_ALLOWED_MESSAGE } }, options), noAnswer };
  }

  const body = render(canonical, options);
  const rendered = options.streamRequested
    ? {
        headers: streamHeaders(response.headers),
        body: renderCanonicalResponseStream(options.to, body, canonical, options.to === 'openai-responses' && noAnswer === true),
      }
    : {
        headers: jsonHeaders(response.headers),
        body: encodeJson(body),
      };

  return {
    response: { ...response, ...rendered },
    ...(noAnswer !== undefined ? { noAnswer } : {}),
  };
}

/**
 * What a client is told, with status 424, when a seller's 2xx says it failed. Nothing of the seller's is in it:
 * that could hold its key or name its account. Clients repeat a 5xx, 408, 409 or 429 by themselves, some also on
 * words such as "rate limit", and the seller may charge for each 2xx.
 */
const FAILED_ANSWER_ERROR = { error: { type: 'api_error', message: 'The seller could not complete this request' } };

function saysItFailed(parsed: Record<string, unknown>, from: ServiceApiProtocol): boolean {
  if (from === 'openai-responses' && (parsed.status === 'failed' || parsed.status === 'cancelled')) return true;
  return responseError(parsed) !== null;
}

export type ChatFailure = { code?: string; type?: string; message?: string };

function responseError(parsed: Record<string, unknown>, eventName: string | null = null): ChatFailure | null {
  // A bare `{"code":...,"message":...}` sent in place of an answer.
  const flat = isNonEmptyString(parsed.code) && isNonEmptyString(parsed.message)
    && !['choices', 'output', 'content'].some((field) => field in parsed);
  const error = frameErrorOf(parsed, eventName) ?? (flat ? parsed : null);
  if (!error) return null;
  // A numeric code inside an error identifies a provider failure, not the HTTP status.
  const code = isNonEmptyString(error.code) ? error.code
    : isRecord(parsed.error) && Number.isFinite(error.code) ? String(error.code) : undefined;
  const type = isNonEmptyString(error.type) ? error.type : undefined;
  const message = isNonEmptyString(error.message) ? error.message : undefined;
  return code || type || message ? { code, type, message } : null;
}

/**
 * Reads a parsed chat reply or one JSON frame from a chat stream.
 * Probes check the first choice. A buyer request can ask for several and fails if any reports an error.
 * Returns null when no failure is recognized, or {} for a failure without details
 * such as an error finish reason. The fields are raw upstream errors for
 * classification only. Never log them or include them in health diagnostics.
 */
export function chatResponseFailure(
  parsed: Record<string, unknown>,
  eventName: string | null = null,
  choices: 'first' | 'all' = 'first',
): ChatFailure | null {
  const error = responseError(parsed, eventName);
  if (error) return error;

  // Keep looking for details even if an earlier error had none.
  let failed = isStreamError(parsed);
  if (!Array.isArray(parsed.choices)) return failed ? {} : null;
  for (const choice of parsed.choices) {
    if (isRecord(choice)) {
      const details = choice.error ? responseError(choice) : null;
      if (details) return details;
      if (isRecord(choice.error) || choice.finish_reason === 'error') failed = true;
    }
    if (choices === 'first') break;
  }
  return failed ? {} : null;
}

function canonicalEndedWithoutAnswer(canonical: CanonicalLlmResponse): boolean {
  if (canonical.incomplete) return false;
  const hasText = canonical.output.some((item) => item.type === 'text' && item.text.trim().length > 0);
  const hasToolCalls = canonical.output.some((item) => item.type === 'function_call');
  return endedWithoutAnswer(hasText, hasToolCalls, canonical.stopReason);
}

/**
 * A seller's error before any answer, in the client's protocol. Always JSON, even for a streamed
 * request: OpenAI and Anthropic answer every HTTP error as `application/json`, and their clients
 * parse it as such (an SSE error body reaches the user as raw frames, unclassified).
 */
function transformErrorResponse(
  response: SerializedHttpResponse,
  parsed: Record<string, unknown>,
  options: ServiceApiResponseTransformOptions,
): SerializedHttpResponse {
  const body = options.to === 'anthropic-messages'
    ? { type: 'error', error: { type: anthropicErrorType(response.statusCode), message: extractErrorMessage(parsed) } }
    : { error: normalizeOpenAIError(parsed) };
  return {
    ...response,
    headers: errorJsonHeaders(response.headers),
    body: encodeJson(body),
  };
}

/**
 * The Messages API's error type for an HTTP status, as it answers one itself. It may give
 * `invalid_request_error` for a 4xx status it names no type for.
 */
function anthropicErrorType(statusCode: number): string {
  switch (statusCode) {
    case 400: return 'invalid_request_error';
    case 401: return 'authentication_error';
    case 402: return 'billing_error';
    case 403: return 'permission_error';
    case 404: return 'not_found_error';
    case 409: return 'conflict_error';
    case 413: return 'request_too_large';
    case 424: return 'api_error';
    case 429: return 'rate_limit_error';
    case 504: return 'timeout_error';
    case 529: return 'overloaded_error';
    default: return statusCode >= 400 && statusCode < 500 ? 'invalid_request_error' : 'api_error';
  }
}

/** Error text with no structured error is cut to this many characters. */
const MAX_ERROR_TEXT_CHARS = 1_000;

/**
 * An error stream is read for at most this many frames. Past them, its error is its text so far: a
 * stream of frames that are not errors (each one a failed parse) must not hold the event loop for
 * the whole of what the buyer buffered.
 */
export const MAX_SSE_ERROR_FRAMES = 1_000;

/**
 * Fields a seller's free-tier refusal carries beside its error, flat (as the seller writes them) or
 * under `free_tier` (as the buyer rewrites them). The buyer reads them from the outer body to tell
 * the client its limit, so an error read out of an event stream keeps them beside the error.
 */
const FREE_TIER_REFUSAL_FIELDS = [
  'free_tier', 'peerId', 'limitedBy', 'limit', 'windowMs', 'retryAfterSeconds', 'baseLimit', 'stakersOnly', 'stakeTiers', 'stakePower',
] as const;

/**
 * An HTTP error (status 400 or above) sent as `text/event-stream`, as the JSON error body of
 * `protocol`, the form every standard answers an error in. Any other response is returned as it is.
 * A JSON body under the stream label keeps its bytes; an SSE body gives its first error frame, or
 * its text when it has none.
 *
 * Size: a structured error is kept whole, as the JSON error body it stands for would have been; its
 * size is bounded by what the caller buffered of the response. Only text with no structured error
 * is cut, to `MAX_ERROR_TEXT_CHARS`.
 */
export function errorEventStreamAsJson(
  response: SerializedHttpResponse,
  protocol: ServiceApiProtocol,
): SerializedHttpResponse {
  if (response.statusCode < 400) return response;
  if (!headerValue(response.headers, 'content-type').toLowerCase().includes('text/event-stream')) return response;

  const headers = errorJsonHeaders(response.headers);
  const text = decoder.decode(response.body).trim();
  if (text.startsWith('{') && parseJsonObject(text)) return { ...response, headers };

  const { error, envelope } = readSseError(text);
  const refusal: Record<string, unknown> = {};
  for (const field of FREE_TIER_REFUSAL_FIELDS) {
    if (envelope?.[field] !== undefined) refusal[field] = envelope[field];
  }
  const body = protocol === 'anthropic-messages'
    ? {
        ...refusal,
        type: 'error',
        error: {
          ...error,
          // Not the type the status would give: this runs before the buyer's peer-fault check, which
          // passes `invalid_request_error` on as the client's to fix. Translation (transformErrorResponse)
          // gives the status's type after that check.
          type: typeof error.type === 'string' && error.type.length > 0 ? error.type : 'api_error',
          message: extractErrorMessage({ error }),
        },
      }
    : { ...refusal, error: normalizeOpenAIError({ error }) };
  return { ...response, headers, body: encodeJson(body) };
}

/**
 * The error of an SSE body, read in one pass over its events (LF, CRLF or lone-CR lines): the
 * first frame with a structured error, with the frame it came in; else the events' data as text
 * (never `[DONE]`), or the body itself when it has no events. Only the first
 * `MAX_SSE_ERROR_FRAMES` frames are read, and only data that opens a JSON object is parsed.
 */
function readSseError(text: string): { error: Record<string, unknown>; envelope: Record<string, unknown> | null } {
  const lines = text.replace(/\r\n?/g, '\n');
  let fallback = '';
  let sawEvent = false;
  for (let start = 0, frames = 0; start < lines.length && frames < MAX_SSE_ERROR_FRAMES; frames++) {
    const end = lines.indexOf('\n\n', start);
    const block = lines.slice(start, end === -1 ? lines.length : end);
    start = end === -1 ? lines.length : end + 2;
    const event = parseSseBlock(block);
    if (!event) continue;
    sawEvent = true;
    const data = event.data.trim();
    if (data.length === 0 || data === '[DONE]') continue;
    const parsed = data.startsWith('{') ? parseJsonObject(data) : null;
    const error = parsed ? errorObjectOf(parsed, event.event) : null;
    if (error) return { error, envelope: parsed };
    // Only as much text as the message can hold is kept.
    const room = MAX_ERROR_TEXT_CHARS - fallback.length;
    if (room > 0) fallback += `${fallback ? '\n' : ''}${data.slice(0, room)}`.slice(0, room);
  }
  const message = (sawEvent ? fallback : text).slice(0, MAX_ERROR_TEXT_CHARS).trim();
  return { error: { message: message || 'Upstream error' }, envelope: null };
}

/**
 * The error in one frame, in every shape the buyer reads from a JSON error body (`parsePeerError`).
 * `eventName` is the frame's `event:`; an outer `details` joins an error that has none.
 */
function errorObjectOf(parsed: Record<string, unknown>, eventName: string | null): Record<string, unknown> | null {
  const error = frameErrorOf(parsed, eventName);
  return error && parsed.details !== undefined && error.details === undefined
    ? { ...error, details: parsed.details }
    : error;
}

function frameErrorOf(parsed: Record<string, unknown>, eventName: string | null): Record<string, unknown> | null {
  // Chat `{"error":{...}}`, Responses `event: error` and Anthropic `{"type":"error","error":{...}}`.
  if (isRecord(parsed.error)) return parsed.error;
  // A flat error: `{"error":"<code>","message":"..."}`, or the code alone.
  if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
    return { message: typeof parsed.message === 'string' ? parsed.message : parsed.error, code: parsed.error };
  }
  // Responses `response.failed`.
  if (isRecord(parsed.response) && isRecord(parsed.response.error)) return parsed.response.error;
  // Responses' top-level error event `{"type":"error","code":...,"message":...}`, or a flat
  // `{"code":...,"message":...}` in an `event: error` frame. A `type` of `error` names the event,
  // not the error.
  if ((parsed.type === 'error' || eventName === 'error') && typeof parsed.message === 'string') {
    const { sequence_number: _sequence, ...fields } = parsed;
    if (fields.type === 'error') delete fields.type;
    return fields;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function renderCanonicalResponseStream(
  targetProtocol: ServiceApiProtocol,
  body: Record<string, unknown>,
  canonical: CanonicalLlmResponse,
  responsesNoAnswer: boolean,
): Uint8Array {
  if (targetProtocol === 'anthropic-messages') {
    return buildAnthropicMessagesStream(body, canonical.usage);
  }
  if (targetProtocol === 'openai-chat-completions') {
    return buildOpenAIChatStream(canonical);
  }
  // The same rule as a streamed answer: no answer ends a Responses stream as failed, so an agent retries.
  if (responsesNoAnswer) {
    return buildOpenAIResponsesStream({ ...body, status: 'failed', error: NO_ANSWER_ERROR, output: [], output_text: '' });
  }
  return buildOpenAIResponsesStream(body);
}

function buildAnthropicMessagesStream(
  body: Record<string, unknown>,
  usage: ReportedUsage,
): Uint8Array {
  const content = Array.isArray(body.content) ? body.content as Record<string, unknown>[] : [];
  const chunks: string[] = [];
  const pushEvent = (event: string, data: unknown): void => {
    chunks.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  pushEvent('message_start', {
    type: 'message_start',
    message: {
      ...body,
      content: [],
      stop_reason: null,
      usage: { input_tokens: usage.inputTokens, output_tokens: 0 },
    },
  });

  for (const [index, block] of content.entries()) {
    let contentBlock: Record<string, unknown>;
    const deltas: Record<string, unknown>[] = [];
    if (block.type === 'thinking') {
      contentBlock = { type: 'thinking', thinking: '', signature: '' };
      deltas.push({ type: 'thinking_delta', thinking: block.thinking }, { type: 'signature_delta', signature: block.signature });
    } else if (block.type === 'text') {
      contentBlock = { type: 'text', text: '' };
      deltas.push({ type: 'text_delta', text: block.text });
    } else {
      contentBlock = { type: 'tool_use', id: block.id, name: block.name, input: {} };
      deltas.push({ type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) });
    }
    pushEvent('content_block_start', { type: 'content_block_start', index, content_block: contentBlock });
    for (const delta of deltas) pushEvent('content_block_delta', { type: 'content_block_delta', index, delta });
    pushEvent('content_block_stop', { type: 'content_block_stop', index });
  }

  pushEvent('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: body.stop_reason ?? null, stop_sequence: null },
    // As the Messages API does: the reasoning breakdown comes with the final message_delta.
    usage: { output_tokens: usage.outputTokens, ...reasoningUsageFields(usage, 'anthropic-messages') },
  });
  pushEvent('message_stop', { type: 'message_stop' });
  return encodeText(chunks.join(''));
}

function buildOpenAIChatStream(response: CanonicalLlmResponse): Uint8Array {
  const chunks: string[] = [];
  const created = Math.floor(Date.now() / 1000);
  const pushChunk = (
    delta: Record<string, unknown>,
    finishReason?: string | null,
    usage?: Record<string, unknown>,
  ): void => {
    const chunk: Record<string, unknown> = {
      id: response.id,
      object: 'chat.completion.chunk',
      model: response.model,
      created,
      choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
    };
    if (usage) chunk.usage = usage;
    chunks.push(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  pushChunk({ role: 'assistant', content: '' });

  if (response.reasoning) pushChunk({ reasoning_content: response.reasoning });
  let toolCallIndex = 0;
  for (const item of response.output) {
    if (item.type === 'text') {
      if (item.text.length > 0) pushChunk({ content: item.text });
      continue;
    }
    pushChunk({
      tool_calls: [{
        index: toolCallIndex++,
        id: item.id,
        type: 'function',
        function: {
          name: item.name,
          arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments),
        },
      }],
    });
  }

  pushChunk({}, openAIChatFinishReason(response.stopReason, response.incomplete === true, response.output.some((item) => item.type === 'function_call')), {
    prompt_tokens: response.usage.inputTokens,
    completion_tokens: response.usage.outputTokens,
    total_tokens: response.usage.inputTokens + response.usage.outputTokens,
    ...reasoningUsageFields(response.usage, 'openai-chat-completions'),
  });
  chunks.push('data: [DONE]\n\n');
  return encodeText(chunks.join(''));
}

function buildOpenAIResponsesStream(body: Record<string, unknown>): Uint8Array {
  const sseEvents: string[] = [];
  let sequenceNumber = 0;
  const pushEvent = (event: string, data: Record<string, unknown>): void => {
    sseEvents.push(
      `event: ${event}\ndata: ${JSON.stringify({ type: event, sequence_number: sequenceNumber++, ...data })}\n\n`,
    );
  };

  // The answer's ending is the final event's to tell.
  const { incomplete_details: _ending, error: _error, ...started } = body;
  pushEvent('response.created', {
    response: { ...started, status: 'in_progress', output: [], output_text: '' },
  });

  const output = Array.isArray(body.output) ? body.output as Record<string, unknown>[] : [];
  for (const [outputIndex, outputItem] of output.entries()) {
    if (outputItem.type === 'message') {
      const content = Array.isArray(outputItem.content)
        ? outputItem.content as Record<string, unknown>[]
        : [];
      pushEvent('response.output_item.added', {
        output_index: outputIndex,
        item: { ...outputItem, status: 'in_progress', content: [] },
      });
      for (const [contentIndex, part] of content.entries()) {
        pushEvent('response.content_part.added', {
          output_index: outputIndex,
          item_id: outputItem.id,
          content_index: contentIndex,
          part: { ...part, text: '' },
        });
        pushEvent('response.output_text.delta', {
          output_index: outputIndex,
          item_id: outputItem.id,
          content_index: contentIndex,
          delta: typeof part.text === 'string' ? part.text : '',
          logprobs: [],
        });
        pushEvent('response.output_text.done', {
          output_index: outputIndex,
          item_id: outputItem.id,
          content_index: contentIndex,
          text: typeof part.text === 'string' ? part.text : '',
          logprobs: [],
        });
        pushEvent('response.content_part.done', {
          output_index: outputIndex,
          item_id: outputItem.id,
          content_index: contentIndex,
          part,
        });
      }
      pushEvent('response.output_item.done', { output_index: outputIndex, item: outputItem });
      continue;
    }

    if (outputItem.type === 'function_call') {
      const argumentsText = typeof outputItem.arguments === 'string' ? outputItem.arguments : '';
      pushEvent('response.output_item.added', {
        output_index: outputIndex,
        item: { ...outputItem, status: 'in_progress', arguments: '' },
      });
      pushEvent('response.function_call_arguments.delta', {
        output_index: outputIndex,
        item_id: outputItem.id,
        call_id: outputItem.call_id,
        delta: argumentsText,
      });
      pushEvent('response.function_call_arguments.done', {
        output_index: outputIndex,
        item_id: outputItem.id,
        call_id: outputItem.call_id,
        name: outputItem.name,
        arguments: argumentsText,
      });
      pushEvent('response.output_item.done', { output_index: outputIndex, item: outputItem });
      continue;
    }

    if (outputItem.type === 'reasoning') {
      pushEvent('response.output_item.added', { output_index: outputIndex, item: { ...outputItem, content: [] } });
      pushEvent('response.output_item.done', { output_index: outputIndex, item: outputItem });
    }
  }

  pushEvent(`response.${body.status}`, { response: body });
  // A failed stream ends at its failure, as a streamed one does.
  if (body.status === 'failed') return encodeText(sseEvents.join(''));
  sseEvents.push('data: [DONE]\n\n');

  return encodeText(sseEvents.join(''));
}

function fallbackResponseId(requestId: string, targetProtocol: ServiceApiProtocol): string {
  if (targetProtocol === 'anthropic-messages') return `msg_${requestId}`;
  if (targetProtocol === 'openai-responses') return `resp_${requestId}`;
  return `chatcmpl-${requestId}`;
}

function normalizeOpenAIError(parsed: Record<string, unknown>): Record<string, unknown> {
  const error = parsed.error;
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const errorPayload = error as Record<string, unknown>;
    return {
      ...errorPayload,
      message: typeof errorPayload.message === 'string' ? errorPayload.message : extractErrorMessage(parsed),
      type: typeof errorPayload.type === 'string' ? errorPayload.type : 'api_error',
    };
  }

  let type = 'api_error';
  if (typeof error === 'string' && error.length > 0) {
    type = error;
  } else if (typeof parsed.type === 'string' && parsed.type.length > 0) {
    type = parsed.type;
  }

  return {
    ...parsed,
    type,
    message: extractErrorMessage(parsed),
  };
}

const BODY_HEADERS = ['content-type', 'content-length'];
const ERROR_BODY_HEADERS = [...BODY_HEADERS, 'cache-control'];

function withoutHeaders(headers: Record<string, string>, names: readonly string[]): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !names.includes(name.toLowerCase())));
}

/** The headers of an answer rewritten as JSON: no other casing of its type and no stale length. Its caching policy stays. */
function jsonHeaders(headers: Record<string, string>): Record<string, string> {
  return { ...withoutHeaders(headers, BODY_HEADERS), 'content-type': 'application/json' };
}

/** The headers of an error rewritten as JSON: as `jsonHeaders`, and no caching left from a stream (`no-cache`). */
function errorJsonHeaders(headers: Record<string, string>): Record<string, string> {
  return { ...withoutHeaders(headers, ERROR_BODY_HEADERS), 'content-type': 'application/json' };
}

function streamHeaders(headers: Record<string, string>): Record<string, string> {
  return { ...headers, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' };
}
