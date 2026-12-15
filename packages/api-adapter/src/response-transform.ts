import type { SerializedHttpResponse, ServiceApiProtocol } from './types.js';
import {
  isUnfinishedCall,
  normalizeAnthropicMessagesResponseBody,
  normalizeOpenAIChatResponseBody,
  normalizeOpenAIResponsesResponseBody,
  renderCanonicalResponseToAnthropicMessagesBody,
  renderCanonicalResponseToOpenAIChatBody,
  renderCanonicalResponseToOpenAIResponsesBody,
  toolArgumentsObject,
  type CanonicalLlmResponse,
} from './canonical.js';
import { bufferedSseAnswer } from './buffered-sse.js';
import { isTruncatedJsonObjectPrefix } from './json-object-prefix.js';
import {
  anthropicMessageDeltaUsage,
  anthropicUsage,
  encodeJson,
  encodeText,
  endedWithoutAnswer,
  extractErrorMessage,
  isCutStopReason,
  isNonEmptyString,
  isPendingResponsesBody,
  isRecord,
  NO_ANSWER_ERROR,
  openAIChatFinishReason,
  openAIChatUsage,
  parseJsonObject,
  stringifyToolArguments,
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
}

export interface ServiceApiResponseTransformResult {
  response: SerializedHttpResponse;
  /**
   * Present for any translated 2xx answer, JSON or a buffered SSE stream: true when the model stopped
   * with no text and no tool call under a normal finish reason (`endedWithoutAnswer`).
   */
  noAnswer?: boolean;
  /** A synchronous translation cannot deliver a pending Responses job. Retrying would start another job. */
  acceptedJob?: true;
}

type ResponseNormalizer = (
  body: Record<string, unknown>,
  fallbacks: { id: string; model: string; requestedModel?: string | null },
) => CanonicalLlmResponse;
type ResponseRenderer = (response: CanonicalLlmResponse) => Record<string, unknown>;

const RESPONSE_NORMALIZERS: Partial<Record<ServiceApiProtocol, ResponseNormalizer>> = {
  'anthropic-messages': normalizeAnthropicMessagesResponseBody,
  'openai-chat-completions': normalizeOpenAIChatResponseBody,
  'openai-responses': normalizeOpenAIResponsesResponseBody,
};

const RESPONSE_RENDERERS: Partial<Record<ServiceApiProtocol, ResponseRenderer>> = {
  'anthropic-messages': renderCanonicalResponseToAnthropicMessagesBody,
  'openai-chat-completions': renderCanonicalResponseToOpenAIChatBody,
  'openai-responses': renderCanonicalResponseToOpenAIResponsesBody,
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

  const text = decoder.decode(response.body);
  const success = response.statusCode >= 200 && response.statusCode < 300;
  const parsed = parseJsonObject(text) ?? (success ? bufferedSseAnswer(options.from, text) : null);
  if (response.statusCode >= 400) {
    // The status rule for an overloaded upstream needs no body; the others read its error.
    const statusCode = mapRelayedErrorStatus(response.statusCode, parsed?.error, options);
    const mapped = statusCode === response.statusCode ? response : { ...response, statusCode };
    return { response: parsed ? transformErrorResponse(mapped, parsed, options) : mapped };
  }
  if (!parsed) {
    return success
      ? failedAnswer(response, options, { message: 'The upstream returned an unreadable or unfinished answer' })
      : { response };
  }
  if (success) {
    const failure = bufferedFailure(parsed, options.from);
    if (failure) return failedAnswer(response, options, failure);
  }

  const normalized = normalize(parsed, {
    id: fallbackResponseId(response.requestId, options.to),
    model: options.fallbackModel ?? 'unknown',
    requestedModel: options.fallbackModel ?? null,
  });
  const toolFailure = success ? validateBufferedToolCalls(normalized) : null;
  if (toolFailure) return failedAnswer(response, options, toolFailure);
  const { reasoning: _reasoning, reasoningModel: _reasoningModel, ...withoutReasoning } = normalized;
  const canonical: CanonicalLlmResponse = options.includeReasoning === true ? normalized : withoutReasoning;
  const body = render(canonical);
  const noAnswer = success
    ? canonicalEndedWithoutAnswer(canonical)
    : undefined;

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

interface BufferedFailure {
  message: string;
  status?: number;
  error?: Record<string, unknown>;
  acceptedJob?: true;
}

const REQUEST_ERRORS = new Set([
  'invalid_request_error', 'invalid_prompt', 'context_length_exceeded', 'data_residency_mismatch',
  'bio_policy', 'misalignment_policy_violation', 'invalid_image', 'invalid_image_format', 'invalid_base64_image',
  'invalid_image_url', 'image_too_large', 'image_too_small', 'image_parse_error', 'image_content_policy_violation',
  'invalid_image_mode', 'image_file_too_large', 'unsupported_image_media_type', 'empty_image_file',
  'failed_to_download_image', 'image_file_not_found',
]);

/**
 * A seller's out-of-credit upstream account is the seller's failure, so `billing_error` is a 502:
 * 402 is the buyer's own payment flow, which neither moves on to another seller nor counts against
 * this one. An overloaded upstream is the standard 503, never Anthropic's own 529.
 */
const MESSAGES_ERROR_STATUS = new Map<unknown, number>([
  ['invalid_request_error', 400], ['authentication_error', 401], ['billing_error', 502], ['permission_error', 403],
  ['not_found_error', 404], ['request_too_large', 413], ['rate_limit_error', 429], ['api_error', 500],
  ['timeout_error', 504], ['overloaded_error', 503],
]);

/** The HTTP status of an OpenAI error object: a request error is the buyer's 400, a rate limit 429, any other 502. */
export function openAIErrorStatus(error: Record<string, unknown>): number {
  const type = typeof error.type === 'string' ? error.type : '';
  const code = typeof error.code === 'string' && error.code.trim() ? error.code : type;
  if (code === 'rate_limit_exceeded') return 429;
  if (REQUEST_ERRORS.has(code) || type === 'invalid_request_error') return 400;
  return 502;
}

/** The status a relayed HTTP error keeps once translated. */
function mapRelayedErrorStatus(statusCode: number, error: unknown, options: ServiceApiResponseTransformOptions): number {
  // Anthropic's 529 (overloaded) is no HTTP status an OpenAI client knows; 503 is the standard one.
  if (statusCode === 529 && options.to !== 'anthropic-messages') return 503;
  if (!isRecord(error)) return statusCode;
  // A relayed `billing_error` is the seller's upstream account out of credit, as on a 2xx (see MESSAGES_ERROR_STATUS).
  if (statusCode === 402 && options.from === 'anthropic-messages' && error.type === 'billing_error') return 502;
  // A seller that collapses a failed Responses stream into JSON sends every failure as a 502, a bad request included.
  if (statusCode === 502 && options.from === 'openai-responses') return openAIErrorStatus(error);
  return statusCode;
}

/**
 * The first broken tool call of a 2xx answer, or null. A call a cut answer was still writing, its
 * arguments a valid prefix of an object, is marked incomplete instead.
 */
function validateBufferedToolCalls(response: CanonicalLlmResponse): BufferedFailure | null {
  const cut = response.incomplete || isCutStopReason(response.stopReason);
  for (const item of response.output) {
    if (item.type !== 'function_call') continue;
    if (toolArgumentsObject(item.arguments)) {
      // Chat and Messages leave out an unfinished call and Responses marks it incomplete, so only
      // a call to execute needs its name.
      if (isUnfinishedCall(response, item) || isNonEmptyString(item.name)) continue;
      return { message: 'The upstream sent a tool call without a name' };
    }
    // A cut answer may stop mid-object in any call still being written (parallel calls can
    // interleave): that call is unfinished. A whole JSON value that is no object, other text,
    // or a call the upstream marked completed is broken.
    if (!cut || item.status === 'completed' || !isTruncatedJsonObjectPrefix(item.arguments)) {
      return { message: 'The upstream returned invalid tool arguments' };
    }
    item.status = 'incomplete';
  }
  return null;
}

/** Validate the source envelope before normalization defaults missing lists to empty answers. */
function bufferedFailure(body: Record<string, unknown>, from: ServiceApiProtocol): BufferedFailure | null {
  const responses = from === 'openai-responses';
  const cancelled = responses && body.status === 'cancelled';
  if (body.error || body.type === 'error' || cancelled || (responses && body.status === 'failed')) {
    const error = isRecord(body.error) ? body.error : {};
    const status = from === 'anthropic-messages' ? MESSAGES_ERROR_STATUS.get(error.type) : openAIErrorStatus(error);
    const message = cancelled && !error.message && !body.message && typeof body.error !== 'string'
      ? 'The response was cancelled' : extractErrorMessage(body);
    return { message, status, error };
  }
  const invalid = { message: 'The upstream returned a body that does not contain an answer' };
  if (responses) {
    if (body.status === 'queued' || body.status === 'in_progress') {
      // Only a job with an ID is one the client can still collect; without one it is a broken answer.
      // A response in progress that says it runs in the foreground is no job to collect.
      const message = `The upstream response is still ${body.status}`;
      return isPendingResponsesBody(body) ? { message, acceptedJob: true } : { message };
    }
    return Array.isArray(body.output) ? null : invalid;
  }
  if (from === 'anthropic-messages') return Array.isArray(body.content) ? null : invalid;
  if (!Array.isArray(body.choices)) return invalid;
  // Empty choices already have a distinct noAnswer outcome used by the buyer proxy.
  if (!body.choices.length) return null;
  const choice = body.choices[0];
  if (!isRecord(choice)) return invalid;
  if (choice.finish_reason === 'error') return { message: 'The upstream failed to generate an answer' };
  return isRecord(choice.message) ? null : invalid;
}

function failedAnswer(
  response: SerializedHttpResponse,
  options: ServiceApiResponseTransformOptions,
  { status = 502, message, error, acceptedJob }: BufferedFailure,
): ServiceApiResponseTransformResult {
  return {
    response: transformErrorResponse({ ...response, statusCode: status }, { error: { ...error, message } }, options),
    ...(acceptedJob ? { acceptedJob } : {}),
  };
}

function canonicalEndedWithoutAnswer(canonical: CanonicalLlmResponse): boolean {
  if (canonical.incomplete) return false;
  const hasText = canonical.output.some((item) => item.type === 'text' && item.text.trim().length > 0);
  const hasToolCalls = canonical.output.some((item) => item.type === 'function_call');
  return endedWithoutAnswer(hasText, hasToolCalls, canonical.stopReason);
}

function transformErrorResponse(
  response: SerializedHttpResponse,
  parsed: Record<string, unknown>,
  options: ServiceApiResponseTransformOptions,
): SerializedHttpResponse {
  if (options.to === 'anthropic-messages') {
    return transformAnthropicErrorResponse(response, parsed, options.streamRequested === true);
  }

  return transformOpenAICompatibleErrorResponse(response, parsed, options);
}

function transformAnthropicErrorResponse(
  response: SerializedHttpResponse,
  parsed: Record<string, unknown>,
  streamRequested: boolean,
): SerializedHttpResponse {
  const body = { type: 'error', error: { type: 'api_error', message: extractErrorMessage(parsed) } };
  if (streamRequested) {
    return {
      ...response,
      headers: streamHeaders(response.headers),
      body: encodeText(`event: error\ndata: ${JSON.stringify(body)}\n\n`),
    };
  }

  return {
    ...response,
    headers: jsonHeaders(response.headers),
    body: encodeJson(body),
  };
}

function transformOpenAICompatibleErrorResponse(
  response: SerializedHttpResponse,
  parsed: Record<string, unknown>,
  options: ServiceApiResponseTransformOptions,
): SerializedHttpResponse {
  const body = { error: normalizeOpenAIError(parsed) };
  if (options.streamRequested) {
    return {
      ...response,
      headers: streamHeaders(response.headers),
      body: encodeText(formatOpenAICompatibleErrorStream(options.to, body)),
    };
  }

  return {
    ...response,
    headers: jsonHeaders(response.headers),
    body: encodeJson(body),
  };
}

function formatOpenAICompatibleErrorStream(
  targetProtocol: ServiceApiProtocol,
  body: Record<string, unknown>,
): string {
  if (targetProtocol === 'openai-chat-completions') {
    return `data: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n`;
  }
  return `event: error\ndata: ${JSON.stringify(body)}\n\n`;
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
      usage: anthropicUsage({ ...usage, outputTokens: 0, reasoningTokens: undefined }),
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
    // Cumulative, as a translated live stream ends.
    usage: anthropicMessageDeltaUsage(usage),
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
    if (isUnfinishedCall(response, item)) continue;
    pushChunk({
      tool_calls: [{
        index: toolCallIndex++,
        id: item.id,
        type: 'function',
        function: {
          name: item.name,
          arguments: stringifyToolArguments(item.arguments),
        },
      }],
    });
  }

  pushChunk(
    {},
    openAIChatFinishReason(response.stopReason, response.incomplete === true, toolCallIndex > 0),
    openAIChatUsage(response.usage),
  );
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

function jsonHeaders(headers: Record<string, string>): Record<string, string> {
  return { ...headers, 'content-type': 'application/json' };
}

function streamHeaders(headers: Record<string, string>): Record<string, string> {
  return { ...headers, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' };
}
