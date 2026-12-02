import type { SerializedHttpRequest, ServiceApiProtocol } from './types.js';
import { parseJsonObject } from './utils.js';

/**
 * Why a request can only go to a seller that speaks the client's own API. `param` names the request
 * field it depends on, or `path` / `method` when the endpoint itself is not the generation (no request
 * parameter: an OpenAI error body names none for these).
 */
export interface UntranslatableRequest {
  param: string;
  code: 'native_protocol_required';
  message: string;
}

/** The one endpoint of each API that a translation turns into a generation of another. */
const GENERATION_PATHS: Partial<Record<ServiceApiProtocol, string>> = {
  'anthropic-messages': '/v1/messages',
  'openai-chat-completions': '/v1/chat/completions',
  'openai-responses': '/v1/responses',
};

const API_NAMES: Partial<Record<ServiceApiProtocol, string>> = {
  'anthropic-messages': 'Anthropic Messages',
  'openai-chat-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
};

export interface UntranslatableRequestOptions {
  /**
   * Whether the reply is streamed, as the caller resolved it (`transformRequest`'s `streamRequested`).
   * Without it a request streams when its body says `stream: true` or it accepts `text/event-stream`.
   */
  streamRequested?: boolean;
}

/**
 * Why `request`, sent to the `from` API, cannot be translated into a generation of the `to` API, or null
 * when it can (or when `from` and `to` are the same: a native request is never judged). Such a request
 * goes only to a seller that speaks `from`; translated, it would become a paid generation the client did
 * not ask for. `transformRequest` returns null for it.
 *
 * - An endpoint other than the generation (`/v1/responses/input_tokens`, `/v1/responses/compact`,
 *   `/v1/messages/batches`, a stored chat completion), or another method than POST on it. The query
 *   string does not count: Claude Code posts `/v1/messages?beta=true`.
 * - State the client's provider holds: Responses `previous_response_id`, `conversation`, a stored
 *   `prompt`, an `item_reference` input item; a Messages `thread` that continues a stored one.
 * - A request that asks for no output: Responses `generate: false`, and a Responses cache prewarm
 *   (`prompt_cache_options.prewarm`) toward Chat Completions, which has no prewarm. Toward Messages a
 *   prewarm becomes `max_tokens: 0`, the Messages prewarm, unless it streams (in its body, by its
 *   `Accept` header or as `options.streamRequested` says) or forces a tool call, which Messages refuses
 *   with `max_tokens: 0`. `generate: false` is a field of the Responses WebSocket `response.create`
 *   event, not of POST /v1/responses; it is checked in case a client sends it there anyway.
 * - An output limit of zero: an OpenAI one is not a Messages prewarm, and a Messages prewarm
 *   (`max_tokens: 0`) is not an OpenAI generation.
 *
 * Pass `body` when the request body is already parsed, so it is not parsed again.
 */
export function untranslatableRequest(
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
  request: Pick<SerializedHttpRequest, 'path'> & Partial<Pick<SerializedHttpRequest, 'method' | 'headers' | 'body'>>,
  body?: Record<string, unknown> | null,
  options: UntranslatableRequestOptions = {},
): UntranslatableRequest | null {
  if (from === to) return null;
  const generationPath = GENERATION_PATHS[from];
  if (!generationPath || !GENERATION_PATHS[to]) return null;
  const refuse = (param: string, reason: string): UntranslatableRequest => ({
    param,
    code: 'native_protocol_required',
    message: `${reason} Only a seller that serves the ${API_NAMES[from]} API itself can answer it, not one reached through the ${API_NAMES[to]} API.`,
  });

  const path = (request.path.split('?')[0] ?? '').trim().toLowerCase().replace(/\/+$/, '');
  if (path !== generationPath) {
    return refuse('path', `${request.path.split('?')[0]} is not the ${API_NAMES[from]} generation endpoint (POST ${generationPath}).`);
  }
  if (request.method !== undefined && request.method.toUpperCase() !== 'POST') {
    return refuse('method', `${request.method.toUpperCase()} ${generationPath} does not generate a reply.`);
  }

  const fields = body !== undefined ? body : request.body ? parseJsonObject(request.body) : null;
  if (!fields) return null;
  const conversationField = from === 'openai-responses' ? 'input' : 'messages';
  if (refersToStoredFile(fields[conversationField])) {
    return refuse(conversationField, 'The request refers to a file its provider stores (file_id).');
  }
  if (from === 'openai-responses') {
    const streamed = options.streamRequested ?? (fields.stream === true || acceptsEventStream(request.headers));
    return untranslatableResponsesRequest(fields, to, streamed, refuse);
  }
  if (from === 'openai-chat-completions') {
    const limit = typeof fields.max_completion_tokens === 'number' ? 'max_completion_tokens'
      : typeof fields.max_tokens === 'number' ? 'max_tokens'
        : null;
    if (limit && fields[limit] === 0 && to === 'anthropic-messages') return refuse(limit, ZERO_LIMIT_REASON(limit));
    return null;
  }
  if (from === 'anthropic-messages') {
    if (continuesThread(fields.thread)) {
      return refuse('thread', 'The request continues a message thread its provider stores.');
    }
    if (fields.max_tokens === 0) {
      return refuse('max_tokens', to === 'openai-responses'
        ? 'max_tokens 0 prewarms the prompt cache without generating; this adapter does not translate a Messages prewarm to OpenAI Responses.'
        : `max_tokens 0 prewarms the prompt cache without generating; the ${API_NAMES[to]} API cannot express it.`);
    }
  }
  return null;
}

/** Whether a Responses request asks to prewarm the prompt cache without generating. */
export function requestsResponsesCachePrewarm(body: Record<string, unknown>): boolean {
  const options = body.prompt_cache_options;
  return !!options && typeof options === 'object' && (options as Record<string, unknown>).prewarm === true;
}

const ZERO_LIMIT_REASON = (param: string): string =>
  `${param} 0 asks for no output; translated to Anthropic Messages it would become a prompt-cache prewarm.`;

/** Whether the client asks for the reply as server-sent events. */
function acceptsEventStream(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  return Object.entries(headers).some(([name, value]) => (
    name.toLowerCase() === 'accept' && typeof value === 'string' && value.toLowerCase().includes('text/event-stream')
  ));
}

function untranslatableResponsesRequest(
  body: Record<string, unknown>,
  to: ServiceApiProtocol,
  streamed: boolean,
  refuse: (param: string, reason: string) => UntranslatableRequest,
): UntranslatableRequest | null {
  if (typeof body.previous_response_id === 'string' && body.previous_response_id.length > 0) {
    return refuse('previous_response_id', 'The request continues a response its provider stores.');
  }
  if (body.conversation !== undefined && body.conversation !== null) {
    return refuse('conversation', 'The request adds to a conversation its provider stores.');
  }
  if (body.prompt !== undefined && body.prompt !== null) {
    return refuse('prompt', 'The request uses a prompt template its provider stores.');
  }
  if (Array.isArray(body.input) && body.input.some(isItemReference)) {
    return refuse('input', 'The request input refers to an item its provider stores (item_reference).');
  }
  if (body.background === true) {
    return refuse('background', 'The request asks its provider to run it in the background and keep the response for later.');
  }
  if (body.generate === false) {
    return refuse('generate', 'generate: false prepares request state without generating.');
  }
  const prewarm = requestsResponsesCachePrewarm(body);
  // Messages prewarms with max_tokens 0 (see renderCanonicalRequestToAnthropicMessagesBody).
  if (prewarm && to !== 'anthropic-messages') {
    return refuse('prompt_cache_options.prewarm', `A prompt-cache prewarm generates nothing; the ${API_NAMES[to]} API cannot express it.`);
  }
  // Messages rejects a max_tokens 0 request that streams or forces a tool call.
  if (prewarm && streamed) {
    return refuse('stream', 'A streamed prompt-cache prewarm has no Anthropic Messages form: Messages prewarms only without streaming.');
  }
  if (prewarm && forcesToolCall(body.tool_choice)) {
    return refuse('tool_choice', 'A prompt-cache prewarm that forces a tool call has no Anthropic Messages form.');
  }
  if (!prewarm && body.max_output_tokens === 0 && to === 'anthropic-messages') {
    return refuse('max_output_tokens', ZERO_LIMIT_REASON('max_output_tokens'));
  }
  return null;
}

/** A Responses `tool_choice` the Messages renderer turns into `{ type: 'any' }` or `{ type: 'tool' }`. */
function forcesToolCall(toolChoice: unknown): boolean {
  if (toolChoice === 'required') return true;
  return !!toolChoice && typeof toolChoice === 'object' && (toolChoice as Record<string, unknown>).type === 'function';
}

/** An `item_reference` input item: `{ type: 'item_reference', id }`, whose `type` is optional. */
function isItemReference(item: unknown): boolean {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  if (record.type === 'item_reference') return true;
  return (record.type === undefined || record.type === null)
    && record.role === undefined
    && typeof record.id === 'string';
}

/**
 * Whether a conversation names a file by the id its provider stored it under (`file_id`): a Responses input part,
 * a Chat `file` part or a Messages `file` source, in a turn or a tool result. No other provider can open it.
 */
function refersToStoredFile(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 16) return false;
  if (Array.isArray(value)) return value.some((entry) => refersToStoredFile(entry, depth + 1));
  const record = value as Record<string, unknown>;
  if (typeof record.file_id === 'string' && record.file_id.length > 0) return true;
  return Object.values(record).some((entry) => refersToStoredFile(entry, depth + 1));
}

/** A Messages `thread` that continues a stored one. A `create` carries the whole conversation. */
function continuesThread(thread: unknown): boolean {
  if (!thread || typeof thread !== 'object' || Array.isArray(thread)) return false;
  const record = thread as Record<string, unknown>;
  return record.type === 'continue' || record.previous_message_id !== undefined;
}
