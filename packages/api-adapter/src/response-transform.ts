import type { SerializedHttpResponse, ServiceApiProtocol } from './types.js';
import {
  normalizeAnthropicMessagesResponseBody,
  normalizeOpenAIChatResponseBody,
  normalizeOpenAIResponsesResponseBody,
  renderCanonicalResponseToAnthropicMessagesBody,
  renderCanonicalResponseToOpenAIChatBody,
  renderCanonicalResponseToOpenAIResponsesBody,
  namespacedToolFor,
  type CanonicalLlmResponse,
  type NamespacedToolNames,
} from './canonical.js';
import { createLeadingThinkMarkupFilter, type ThinkMarkupPiece } from './think-markup.js';
import { answerFailure, CHAT_FAILED_FINISH_MESSAGE, CHAT_FAILED_FINISH_REASON, encodeJson, encodeText, extractErrorMessage, finishReasonWithCutToolCall, hasReasoningText, parseJsonObject, responsesAnswerFromSse, responsesEndTurn, responsesFailure } from './utils.js';

export interface ServiceApiResponseTransformOptions {
  from: ServiceApiProtocol;
  to: ServiceApiProtocol;
  streamRequested?: boolean;
  fallbackModel?: string | null;
  /** The client takes the model's reasoning (see `includeReasoning` on transformRequest). */
  includeReasoning?: boolean;
  /** The request's flattened namespace functions (see `namespacedTools` on transformRequest). */
  namespacedTools?: NamespacedToolNames;
  /** The request's output cap (see `maxOutputTokens` on transformRequest). */
  maxOutputTokens?: number | null;
}

type ResponseNormalizer = (
  body: Record<string, unknown>,
  fallbacks: { id: string; model: string; requestedModel?: string | null },
) => CanonicalLlmResponse;
type ResponseRenderer = (response: CanonicalLlmResponse) => Record<string, unknown>;

/** The status a client gets for a seller's answer that failed: the seller, a gateway to the model, gave no valid answer. */
const FAILED_ANSWER_STATUS = 502;

/**
 * The Responses error codes (a failed Response's `error.code`) that blame the request, not the model: a client
 * that sends it again gets the same failure, so it gets a 400, which no client retries.
 */
const REQUEST_FAILURE_CODES: ReadonlySet<string> = new Set([
  'invalid_prompt', 'data_residency_mismatch', 'bio_policy', 'misalignment_policy_violation',
  'invalid_image', 'invalid_image_format', 'invalid_base64_image', 'invalid_image_url', 'image_too_large',
  'image_too_small', 'image_parse_error', 'image_content_policy_violation', 'invalid_image_mode',
  'image_file_too_large', 'unsupported_image_media_type', 'empty_image_file', 'failed_to_download_image',
  'image_file_not_found',
]);

/** The status a client gets for a failed Responses answer: a rate limit is a 429, a bad request a 400, any other failure a 502. */
function failedAnswerStatus(code: string | null): number {
  if (code === 'rate_limit_exceeded') return 429;
  return code !== null && REQUEST_FAILURE_CODES.has(code) ? 400 : FAILED_ANSWER_STATUS;
}

/** The longest message a client gets from an error body that is not JSON (a proxy's HTML page): the rest is cut. */
const MAX_PLAIN_ERROR_CHARS = 1_000;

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
  if (options.from === options.to) return response;

  const normalize = RESPONSE_NORMALIZERS[options.from];
  const render = RESPONSE_RENDERERS[options.to];
  if (!normalize || !render) return null;

  const json = parseJsonObject(response.body);
  // A seller's error reaches the client as its own API reports one, as JSON, whether it asked to stream or not:
  // no stream started, and the error status says so.
  if (response.statusCode >= 400) {
    return transformErrorResponse(response, json ?? plainTextError(response.body), options);
  }
  // A request translated to Responses always streams (see transformRequest). A seller that streamed the answer
  // to a client that did not ask to stream gives its final Response, which then reads as its JSON answer would.
  const parsed = json ?? (options.from === 'openai-responses' ? responsesAnswerFromSse(new TextDecoder().decode(response.body)) : null);
  if (!parsed) return response;

  // A Responses answer that failed or was cancelled is no answer, whatever its status: the client gets the
  // failure as an error, as the stream's `response.failed` gives it one.
  const failure = options.from === 'openai-responses' ? responsesFailure(parsed)
    : options.from === 'openai-chat-completions' ? chatAnswerFailure(parsed)
      : null;
  if (failure) {
    return transformErrorResponse(
      { ...response, statusCode: failedAnswerStatus(failure.code) },
      { error: { message: failure.message, type: failure.code ?? 'api_error', code: failure.code } },
      options,
    );
  }

  const read = normalize(parsed, {
    id: fallbackResponseId(response.requestId, options.to),
    model: options.fallbackModel ?? 'unknown',
    requestedModel: options.fallbackModel ?? null,
  });
  // Only a Chat Completions server leaks think markup into the answer; other sellers' text is the answer.
  const normalized = withCutToolCall(
    options.from === 'openai-chat-completions' ? withoutLeadingThinkMarkup(read, options.fallbackModel ?? null) : read,
    options.maxOutputTokens,
  );
  const { reasoning: _reasoning, reasoningModel: _reasoningModel, ...withoutReasoning } = normalized;
  const canonical: CanonicalLlmResponse = withNamespacedCalls(
    options.includeReasoning === true ? normalized : withoutReasoning,
    options.namespacedTools,
  );
  const body = render(canonical);

  if (options.streamRequested) {
    return {
      ...response,
      headers: streamHeaders(response.headers),
      body: renderResponseStream(options.to, body),
    };
  }

  return {
    ...response,
    headers: jsonHeaders(response.headers),
    body: encodeJson(body),
  };
}

/**
 * The answer without think markup a seller leaked at the start of its text (see `think-markup.ts`), read the way
 * a stream reads it: one filter over the answer's items in order, so markup split across text blocks (as a
 * Messages answer can have it) is found too, and held text settles before a tool call. A leading block's text
 * joins the reasoning; text left empty is dropped. A block that never closed is thinking only when the answer
 * was cut off or went on to call a tool: when the turn ended there, it is the answer.
 */
function withoutLeadingThinkMarkup(response: CanonicalLlmResponse, requestedModel: string | null): CanonicalLlmResponse {
  type OutputItem = CanonicalLlmResponse['output'][number];
  type TextItem = Extract<OutputItem, { type: 'text' }>;
  if (!response.output.some((item) => item.type === 'text')) return response;
  // The whole answer is here, so nothing waits on a long block: it is decided at the end, whatever its length.
  const filter = createLeadingThinkMarkupFilter({ maxHeldBlockChars: Infinity });
  const output: OutputItem[] = [];
  let thoughts = '';
  let phase: TextItem['phase'];
  const place = (pieces: ThinkMarkupPiece[]): void => {
    const text = pieces.filter((piece) => piece.kind === 'text').map((piece) => piece.text).join('');
    thoughts += pieces.filter((piece) => piece.kind === 'reasoning').map((piece) => piece.text).join('');
    if (text.length > 0) output.push({ type: 'text', text, ...(phase ? { phase } : {}) });
  };
  for (const item of response.output) {
    if (item.type === 'text') {
      phase = item.phase;
      place(filter.push(item.text));
      continue;
    }
    if (item.type === 'function_call') place(filter.release());
    output.push(item);
  }
  const toolCalls = response.output.filter((item) => item.type === 'function_call').length;
  place(filter.end(responsesEndTurn(toolCalls, response.stopReason)));

  const unchanged = thoughts.length === 0
    && output.length === response.output.length
    && output.every((item, index) => item === response.output[index]
      || (item.type === 'text' && (response.output[index] as TextItem).text === item.text));
  if (unchanged) return response;
  const reasoning = (response.reasoning ?? '') + thoughts;
  return {
    ...response,
    output,
    ...(hasReasoningText(reasoning)
      ? { reasoning, reasoningModel: response.reasoningModel ?? (requestedModel || response.model) }
      : {}),
  };
}

/** Why a Chat answer failed, when it ended with the `error` finish reason (see CHAT_FAILED_FINISH_REASON); null otherwise. */
function chatAnswerFailure(body: Record<string, unknown>): { message: string; code: string | null } | null {
  const choice = Array.isArray(body.choices) ? body.choices[0] as Record<string, unknown> | undefined : undefined;
  if (!choice || choice.finish_reason !== CHAT_FAILED_FINISH_REASON) return null;
  const reported = body.error && typeof body.error === 'object' ? answerFailure(body) : null;
  return reported ?? { message: CHAT_FAILED_FINISH_MESSAGE, code: null };
}

/** The answer, reported as cut by the cap when its seller called a tool call the cap cut finished (see `finishReasonWithCutToolCall`). */
function withCutToolCall(response: CanonicalLlmResponse, maxOutputTokens: number | null | undefined): CanonicalLlmResponse {
  const calls = response.output.filter((item) => item.type === 'function_call');
  const stopReason = finishReasonWithCutToolCall(response.stopReason, calls.at(-1)?.arguments, response.usage.outputTokens, maxOutputTokens);
  if (stopReason === response.stopReason) return response;
  return { ...response, stopReason, ...(response.endTurn !== undefined ? { endTurn: responsesEndTurn(calls.length, stopReason) } : {}) };
}

/**
 * A call to a function the seller saw under another name as the client defined it: its own name, its namespace
 * if any and, for a Responses custom tool, `custom`, so it goes back as a `custom_tool_call`.
 */
function withNamespacedCalls(response: CanonicalLlmResponse, namespacedTools: NamespacedToolNames | undefined): CanonicalLlmResponse {
  if (!namespacedTools || Object.keys(namespacedTools).length === 0) return response;
  return {
    ...response,
    output: response.output.map((item) => {
      const origin = item.type === 'function_call' ? namespacedToolFor(namespacedTools, item.name) : undefined;
      if (!origin) return item;
      return {
        ...item,
        name: origin.name,
        ...(origin.namespace ? { namespace: origin.namespace } : {}),
        ...(origin.custom ? { custom: true as const } : {}),
      };
    }),
  };
}

/**
 * A seller's error in the client's API error shape, as JSON, with the seller's status, message and code. A
 * Messages error body has a `request_id`, null here: the seller's request id is no Messages one.
 */
function transformErrorResponse(
  response: SerializedHttpResponse,
  parsed: Record<string, unknown>,
  options: ServiceApiResponseTransformOptions,
): SerializedHttpResponse {
  const body = options.to === 'anthropic-messages'
    ? { type: 'error', error: { type: anthropicErrorType(response.statusCode), message: extractErrorMessage(parsed) }, request_id: null }
    : { error: normalizeOpenAIError(parsed) };
  return {
    ...response,
    headers: jsonHeaders(response.headers),
    body: encodeJson(body),
  };
}

/** The Messages API's error type for each HTTP status it documents (see its errors reference). */
const ANTHROPIC_ERROR_TYPES: Readonly<Record<number, string>> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'billing_error',
  403: 'permission_error',
  404: 'not_found_error',
  409: 'conflict_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  500: 'api_error',
  504: 'timeout_error',
  529: 'overloaded_error',
};

/** The error type a Messages client gets for a status: as the Messages API names it, other 4xx as invalid requests, other 5xx as API errors. */
function anthropicErrorType(statusCode: number): string {
  return ANTHROPIC_ERROR_TYPES[statusCode] ?? (statusCode < 500 ? 'invalid_request_error' : 'api_error');
}

/** An error body that is not JSON, read as its message. */
function plainTextError(body: Uint8Array): Record<string, unknown> {
  const text = new TextDecoder().decode(body).trim();
  if (text.length === 0) return {};
  return { error: { message: text.length > MAX_PLAIN_ERROR_CHARS ? `${text.slice(0, MAX_PLAIN_ERROR_CHARS)}…` : text } };
}

/**
 * The stream a streaming client gets from a seller's whole answer, built from the JSON answer `body` it would
 * get instead, so both carry the same ids, items, finish reason and usage.
 */
function renderResponseStream(targetProtocol: ServiceApiProtocol, body: Record<string, unknown>): Uint8Array {
  if (targetProtocol === 'anthropic-messages') return buildAnthropicMessagesStream(body);
  if (targetProtocol === 'openai-chat-completions') return buildOpenAIChatStream(body);
  return buildOpenAIResponsesStream(body);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function buildAnthropicMessagesStream(body: Record<string, unknown>): Uint8Array {
  const content = Array.isArray(body.content) ? body.content as Record<string, unknown>[] : [];
  const usage = asRecord(body.usage);
  const chunks: string[] = [];
  const pushEvent = (event: string, data: unknown): void => {
    chunks.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // The input counts, cache split included, open the stream; the output and its breakdown come with the end.
  const { output_tokens_details: _outputDetails, ...inputUsage } = usage;
  pushEvent('message_start', {
    type: 'message_start',
    message: { ...body, content: [], stop_reason: null, stop_sequence: null, usage: { ...inputUsage, output_tokens: 0 } },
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
    delta: { stop_reason: body.stop_reason ?? null, stop_sequence: body.stop_sequence ?? null },
    // Cumulative, as the Messages API allows: the answer's own usage, so the stream ends where the JSON answer does.
    usage,
  });
  pushEvent('message_stop', { type: 'message_stop' });
  return encodeText(chunks.join(''));
}

function buildOpenAIChatStream(body: Record<string, unknown>): Uint8Array {
  const choice = asRecord(Array.isArray(body.choices) ? body.choices[0] : undefined);
  const message = asRecord(choice.message);
  const chunks: string[] = [];
  const pushChunk = (
    delta: Record<string, unknown>,
    finishReason?: unknown,
    usage?: unknown,
  ): void => {
    const chunk: Record<string, unknown> = {
      id: body.id,
      object: 'chat.completion.chunk',
      created: body.created,
      model: body.model,
      choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
    };
    if (usage) chunk.usage = usage;
    chunks.push(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  pushChunk({ role: 'assistant', content: '' });
  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
    pushChunk({ reasoning_content: message.reasoning_content });
  }
  if (typeof message.content === 'string' && message.content.length > 0) pushChunk({ content: message.content });
  if (typeof message.refusal === 'string' && message.refusal.length > 0) pushChunk({ refusal: message.refusal });
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (const [index, call] of toolCalls.entries()) pushChunk({ tool_calls: [{ index, ...asRecord(call) }] });

  pushChunk({}, choice.finish_reason, body.usage);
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

  // The answer as it opens: only the end says why a reply ended early, whether the turn ended, and what it used.
  const { end_turn: _endTurn, usage: _usage, ...opening } = body;
  pushEvent('response.created', {
    response: { ...opening, status: 'in_progress', incomplete_details: null, error: null, output: [], output_text: '' },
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
        if (part.type === 'refusal') {
          const refusal = typeof part.refusal === 'string' ? part.refusal : '';
          const at = { output_index: outputIndex, item_id: outputItem.id, content_index: contentIndex };
          pushEvent('response.content_part.added', { ...at, part: { type: 'refusal', refusal: '' } });
          pushEvent('response.refusal.delta', { ...at, delta: refusal });
          pushEvent('response.refusal.done', { ...at, refusal });
          pushEvent('response.content_part.done', { ...at, part });
          continue;
        }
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

    if (outputItem.type === 'custom_tool_call') {
      const input = typeof outputItem.input === 'string' ? outputItem.input : '';
      pushEvent('response.output_item.added', {
        output_index: outputIndex,
        item: { ...outputItem, status: 'in_progress', input: '' },
      });
      pushEvent('response.custom_tool_call_input.delta', { output_index: outputIndex, item_id: outputItem.id, delta: input });
      pushEvent('response.custom_tool_call_input.done', { output_index: outputIndex, item_id: outputItem.id, input });
      pushEvent('response.output_item.done', { output_index: outputIndex, item: outputItem });
      continue;
    }

    if (outputItem.type === 'reasoning') {
      pushEvent('response.output_item.added', { output_index: outputIndex, item: { ...outputItem, content: [] } });
      pushEvent('response.output_item.done', { output_index: outputIndex, item: outputItem });
    }
  }

  // An incomplete reply (cut at its output limit, or by a content filter) ends as a Responses seller ends one.
  pushEvent(body.status === 'incomplete' ? 'response.incomplete' : 'response.completed', { response: body });
  sseEvents.push('data: [DONE]\n\n');

  return encodeText(sseEvents.join(''));
}

function fallbackResponseId(requestId: string, targetProtocol: ServiceApiProtocol): string {
  if (targetProtocol === 'anthropic-messages') return `msg_${requestId}`;
  if (targetProtocol === 'openai-responses') return `resp_${requestId}`;
  return `chatcmpl-${requestId}`;
}

/** An OpenAI error object: its `code` and `param` are always there, null when the seller named none. */
function normalizeOpenAIError(parsed: Record<string, unknown>): Record<string, unknown> {
  const error = parsed.error;
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const errorPayload = error as Record<string, unknown>;
    return {
      code: null,
      param: null,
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
    code: null,
    param: null,
    ...parsed,
    type,
    message: extractErrorMessage(parsed),
  };
}

/**
 * The seller's headers for a body this adapter wrote: without the ones that described the seller's body (its
 * type, length and encoding, in any letter case), so none contradicts the new body, with `replacements` set.
 */
function rewrittenBodyHeaders(headers: Record<string, string>, replacements: Record<string, string>): Record<string, string> {
  const stale = new Set(['content-length', 'content-encoding', ...Object.keys(replacements)]);
  const kept = Object.fromEntries(Object.entries(headers).filter(([name]) => !stale.has(name.toLowerCase())));
  return { ...kept, ...replacements };
}

function jsonHeaders(headers: Record<string, string>): Record<string, string> {
  return rewrittenBodyHeaders(headers, { 'content-type': 'application/json' });
}

function streamHeaders(headers: Record<string, string>): Record<string, string> {
  return rewrittenBodyHeaders(headers, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
}
