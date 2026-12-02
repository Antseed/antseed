import type { SerializedHttpRequest, ServiceApiProtocol } from './types.js';
import { parseJsonObject } from './utils.js';
import { isAnthropicSupportedJsonSchema } from './anthropic-json-schema.js';
import { isPdfFileUrl } from './data-url.js';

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

  // Paths are case-sensitive (RFC 3986 section 6.2.2.1): /V1/RESPONSES names another resource.
  const path = (request.path.split('?')[0] ?? '').trim().replace(/\/+$/, '');
  if (path !== generationPath) {
    return refuse('path', `${request.path.split('?')[0]} is not the ${API_NAMES[from]} generation endpoint (POST ${generationPath}).`);
  }
  if (request.method !== undefined && request.method.toUpperCase() !== 'POST') {
    return refuse('method', `${request.method.toUpperCase()} ${generationPath} does not generate a reply.`);
  }

  const fields = body !== undefined ? body : request.body ? parseJsonObject(request.body) : null;
  if (!fields) return null;
  const conversationField = from === 'openai-responses' ? 'input' : 'messages';
  // A Responses `input` is text or a list of items, and may be left out; Chat and Messages require a list of messages.
  const conversation = fields[conversationField];
  const validConversation = from === 'openai-responses'
    ? conversation === undefined || conversation === null || typeof conversation === 'string' || Array.isArray(conversation)
    : Array.isArray(conversation);
  if (!validConversation) {
    return refuse(conversationField, `${conversationField} is not ${from === 'openai-responses' ? 'text or a list of items' : 'a list of messages'}; translated, it would become an empty conversation.`);
  }
  const parts = conversationParts(from, fields[conversationField]);
  if (parts.some(isStoredFilePart)) {
    return refuse(conversationField, 'The request refers to a file its provider stores (file_id).');
  }
  const lost = untranslatableFeature(from, to, fields, parts, conversationField, refuse);
  if (lost) return lost;
  if (from === 'openai-responses') {
    const streamed = options.streamRequested ?? clientStreams(fields, request.headers);
    return untranslatableResponsesRequest(fields, to, streamed, refuse);
  }
  if (from === 'openai-chat-completions') {
    const limit = chatOutputLimitField(fields);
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

/**
 * Whether a client asks for its reply streamed: its body's `stream` when it sets it (the one streaming switch the
 * APIs define, so `stream: false` wins over any Accept header), else an Accept header that asks for server-sent
 * events. The buyer proxy decides a request's streaming by the same rule.
 */
export function clientStreams(body: Record<string, unknown> | null | undefined, headers: Record<string, string> | undefined): boolean {
  if (body?.stream === false) return false;
  return body?.stream === true || acceptsEventStream(headers);
}

/**
 * Whether the client asks for the reply as server-sent events: its Accept header names `text/event-stream` with a
 * weight above zero (RFC 9110 section 12.4.2: `q=0` means "not acceptable").
 */
export function acceptsEventStream(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  return Object.entries(headers).some(([name, value]) => (
    name.toLowerCase() === 'accept' && typeof value === 'string' && value.split(',').some((range) => {
      const [type, ...params] = range.split(';').map((part) => part.trim().toLowerCase());
      if (type !== 'text/event-stream') return false;
      const weight = params.find((param) => param.startsWith('q='));
      return weight === undefined || Number(weight.slice(2)) > 0;
    })
  ));
}

function untranslatableResponsesRequest(
  body: Record<string, unknown>,
  to: ServiceApiProtocol,
  streamed: boolean,
  refuse: Refuse,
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

/**
 * A Responses `tool_choice` the Messages renderer turns into `{ type: 'any' }` or `{ type: 'tool' }`: `required`,
 * a named function, or a named custom tool (which becomes the function it stands for).
 */
function forcesToolCall(toolChoice: unknown): boolean {
  if (toolChoice === 'required') return true;
  if (!toolChoice || typeof toolChoice !== 'object') return false;
  const type = (toolChoice as Record<string, unknown>).type;
  return type === 'function' || type === 'custom';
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

type Refuse = (param: string, reason: string) => UntranslatableRequest;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Every item, message and content part of a conversation, in the slots that hold parts: a message's or a tool
 * result's `content`, a Responses tool output's `output` and a Messages content document's `source.content`.
 * A tool call's arguments or input, and an answer's annotations or citations, are data the client wrote, never
 * parts, and are not read.
 */
function conversationParts(from: ServiceApiProtocol, conversation: unknown): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 16) return;
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1);
      return;
    }
    if (!isRecord(value)) return;
    parts.push(value);
    if (Array.isArray(value.content)) visit(value.content, depth + 1);
    if (from === 'openai-responses' && Array.isArray(value.output)) visit(value.output, depth + 1);
    if (from === 'anthropic-messages' && isRecord(value.source) && Array.isArray(value.source.content)) visit(value.source.content, depth + 1);
  };
  visit(conversation, 0);
  return parts;
}

/**
 * A part that names a file by the id its provider stored it under: a Responses `input_file` or `input_image`
 * with a `file_id`, a Chat `file` part's `file.file_id`, a Messages `file` source or `container_upload` block.
 */
function isStoredFilePart(part: Record<string, unknown>): boolean {
  const hasId = (value: unknown): boolean => typeof value === 'string' && value.length > 0;
  if ((part.type === 'input_file' || part.type === 'input_image') && hasId(part.file_id)) return true;
  if (part.type === 'file' && isRecord(part.file) && hasId(part.file.file_id)) return true;
  if (isRecord(part.source) && part.source.type === 'file') return true;
  return part.type === 'container_upload';
}

/**
 * The type of a Responses tool output that names only its tool (call_id is optional) and that no earlier call of
 * that tool in the request is waiting for, or null. The translation pairs each such output with that call.
 */
function unansweredNameOnlyOutput(items: Record<string, unknown>[]): string | null {
  const open: Array<{ name: unknown; namespace: unknown }> = [];
  for (const item of items) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      open.push({ name: item.name, namespace: item.namespace });
      continue;
    }
    if (item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output') continue;
    if (typeof item.call_id === 'string' && item.call_id.length > 0) continue;
    const index = open.map((call) => call.name === item.name && (call.namespace ?? null) === (item.namespace ?? null)).lastIndexOf(true);
    if (index === -1) return item.type;
    open.splice(index, 1);
  }
  return null;
}

/** Responses items for a call a hosted tool made on the provider: its results exist only there. */
// A `web_search_call` holds only the search it ran; what it found is in the answer that follows, so it is not here.
const HOSTED_CALL_ITEMS: ReadonlySet<string> = new Set([
  'file_search_call', 'code_interpreter_call', 'image_generation_call',
  'mcp_call', 'mcp_list_tools', 'mcp_approval_request', 'mcp_approval_response', 'tool_search_call', 'tool_search_output',
]);

/** Whether a Messages block is a server tool's call or result (`server_tool_use`, `web_search_tool_result`, ...). */
function isServerToolBlock(type: unknown): boolean {
  if (typeof type !== 'string') return false;
  return type === 'server_tool_use' || type === 'mcp_tool_use' || type === 'mcp_tool_result'
    || (type.endsWith('_tool_result') && type !== 'tool_result');
}

/** The tools a request offers, with a Responses namespace's own tools beside it. */
function offeredTools(fields: Record<string, unknown>): Record<string, unknown>[] {
  const tools = Array.isArray(fields.tools) ? fields.tools.filter(isRecord) : [];
  return tools.flatMap((tool) => (tool.type === 'namespace' && Array.isArray(tool.tools) ? [tool, ...tool.tools.filter(isRecord)] : [tool]));
}

/** Whether a tool is one the client defines, which every target can offer as a function. */
function isClientTool(from: ServiceApiProtocol, tool: Record<string, unknown>): boolean {
  if (from === 'anthropic-messages') return tool.type === undefined || tool.type === null || tool.type === 'custom';
  return tool.type === 'function' || tool.type === 'custom' || tool.type === 'namespace';
}

/** The Chat Completions output limit field that counts: `max_completion_tokens` replaced `max_tokens`. */
function chatOutputLimitField(fields: Record<string, unknown>): 'max_completion_tokens' | 'max_tokens' | null {
  if (typeof fields.max_completion_tokens === 'number') return 'max_completion_tokens';
  if (typeof fields.max_tokens === 'number') return 'max_tokens';
  return null;
}

/** The Responses API takes no `max_output_tokens` below 16. */
const RESPONSES_MIN_OUTPUT_TOKENS = 16;
/** Chat Completions takes up to 4 stop sequences. */
const CHAT_MAX_STOP_SEQUENCES = 4;
/** Messages' `temperature` ranges from 0 to 1. */
const MESSAGES_MAX_TEMPERATURE = 1;

/** A PDF's inline data as a Responses `file_data` or a Chat `file.file_data` holds it: a PDF data URL or plain base64. */
function isPdfFileData(fileData: string): boolean {
  if (/^data:/i.test(fileData)) return /^data:application\/pdf[;,]/i.test(fileData);
  return true;
}

/** Whether a Responses `file_data` is a PDF: a PDF data URL, or base64 that begins as every PDF does. */
function isResponsesPdfFileData(fileData: string): boolean {
  if (/^data:/i.test(fileData)) return /^data:application\/pdf[;,]/i.test(fileData);
  return fileData.startsWith('JVBERi0');
}

/**
 * A feature of the request the target API has no form for, so a translation would drop it and answer a
 * different request: tools only a native seller offers as defined, state or placement its provider keeps,
 * an output contract, media, or a limit or sampling setting the target lacks.
 */
function untranslatableFeature(
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
  fields: Record<string, unknown>,
  parts: Record<string, unknown>[],
  conversationField: string,
  refuse: Refuse,
): UntranslatableRequest | null {
  const tools = offeredTools(fields);
  if (tools.some((tool) => (Array.isArray(tool.allowed_callers) && !tool.allowed_callers.includes('direct')) || tool.defer_loading === true)) {
    return refuse('tools', 'A tool is callable only from code (allowed_callers) or loaded on demand (defer_loading); offered as a plain function, the model could call it directly.');
  }
  const forced = forcedHostedTool(from, fields, tools);
  if (forced) return refuse('tool_choice', forced);

  if (from === 'openai-responses' && Array.isArray(fields.input)) {
    const orphan = unansweredNameOnlyOutput(fields.input.filter(isRecord));
    if (orphan) return refuse(conversationField, `A ${orphan} names no call_id and answers no call of its tool in this request.`);
  }

  for (const part of parts) {
    const type = part.type;
    if (from === 'openai-responses' && typeof type === 'string' && HOSTED_CALL_ITEMS.has(type)) {
      return refuse(conversationField, `The history holds a ${type} item, a tool the provider ran, whose result no other API can carry.`);
    }
    if (from === 'anthropic-messages' && isServerToolBlock(type)) {
      return refuse(conversationField, `The history holds a ${type as string} block, a server tool's call or result, which no other API can carry.`);
    }
    if (type === 'tool_addition' || type === 'tool_removal') {
      return refuse(conversationField, `A ${type} block changes the tools mid-conversation, which no other API can express.`);
    }
    if (type === 'compaction') {
      return refuse(conversationField, 'The history holds a compaction summary only its provider can read.');
    }
    const media = untranslatableMedia(from, to, part);
    if (media) return refuse(conversationField, media);
  }

  if (from === 'anthropic-messages' && fields.inference_geo !== undefined && fields.inference_geo !== null) {
    return refuse('inference_geo', 'The request names where its inference runs (inference_geo), which no other API can promise.');
  }
  if (from === 'anthropic-messages' && fields.container !== undefined && fields.container !== null) {
    return refuse('container', 'The request uses a code execution container its provider keeps.');
  }
  // On-demand compaction: "Claude returns a summary in place of a reply" (a `compaction` block), which no other
  // API can give; translated, the request would get a reply instead.
  if (from === 'anthropic-messages' && fields.compaction !== undefined && fields.compaction !== null) {
    return refuse('compaction', 'The request asks for a compaction summary in place of a reply, which only the Anthropic Messages API gives.');
  }
  const cacheOptions = isRecord(fields.prompt_cache_options) ? fields.prompt_cache_options : undefined;
  if (typeof cacheOptions?.comparison_response_id === 'string' && cacheOptions.comparison_response_id.length > 0) {
    return refuse('prompt_cache_options.comparison_response_id', 'The request compares its cache with a response its provider stores.');
  }
  if (from !== 'anthropic-messages' && fields.store === true) {
    return refuse('store', 'The request asks its provider to store the response (store: true); a translated request is never stored.');
  }
  if (to === 'anthropic-messages' && fields.moderation !== undefined && fields.moderation !== null) {
    return refuse('moderation', 'The request asks for moderation, which the Anthropic Messages API does not run.');
  }

  if (from === 'openai-chat-completions') {
    if (Array.isArray(fields.modalities) && fields.modalities.includes('audio')) {
      return refuse('modalities', 'The request asks for an audio answer, which only Chat Completions gives.');
    }
    if (fields.audio !== undefined && fields.audio !== null) return refuse('audio', 'The request asks for an audio answer, which only Chat Completions gives.');
    // "Chat Completions search models always search before responding" (the web search guide): translated, the
    // answer would come from the model's memory, with no search.
    if (fields.web_search_options !== undefined && fields.web_search_options !== null) {
      return refuse('web_search_options', 'The request asks for a web search before the answer, which only a Chat Completions search model runs.');
    }
    const messages = Array.isArray(fields.messages) ? fields.messages.filter(isRecord) : [];
    if (messages.some((message) => message.role === 'assistant' && message.audio !== undefined && message.audio !== null)) {
      return refuse('messages', 'The history holds an audio answer, which no other API can carry.');
    }
  }

  if (to === 'anthropic-messages') {
    const contract = untranslatableOutputContract(from, fields);
    if (contract) return refuse(contract[0], contract[1]);
  }
  if (from === 'anthropic-messages' && endsWithMessagesPrefill(fields)) {
    return refuse('messages', 'The request ends with an assistant turn, a prefill the Anthropic Messages API continues; the other APIs would answer after it instead.');
  }

  return untranslatableSampling(from, to, fields, refuse);
}

/** Why a request forces a tool the target cannot offer (a hosted or server tool), or null. */
function forcedHostedTool(from: ServiceApiProtocol, fields: Record<string, unknown>, tools: Record<string, unknown>[]): string | null {
  const choice = fields.tool_choice;
  const hasClientTool = tools.some((tool) => isClientTool(from, tool));
  const forcesAny = choice === 'required' || (isRecord(choice) && choice.type === 'any');
  if (forcesAny && tools.length > 0 && !hasClientTool) {
    return 'The request forces a tool call, and every tool it offers is one only its provider runs.';
  }
  if (!isRecord(choice)) return null;
  // Allowed tools that require a call, none of which the client defines: the call would be to a hosted tool.
  if (choice.type === 'allowed_tools') {
    const settings = from === 'openai-chat-completions' && isRecord(choice.allowed_tools) ? choice.allowed_tools : choice;
    const allowed = Array.isArray(settings.tools) ? settings.tools.filter(isRecord) : [];
    if (settings.mode === 'required' && !allowed.some((tool) => isClientTool(from, tool))) {
      return 'The request requires a call to one of its allowed tools, and each is one only its provider runs.';
    }
    return null;
  }
  if (from === 'openai-responses') {
    if (choice.type === 'function' || choice.type === 'custom') return null;
    return typeof choice.type === 'string' ? `The request forces the ${choice.type} tool, which only its provider runs.` : null;
  }
  if (from === 'anthropic-messages' && choice.type === 'tool' && typeof choice.name === 'string') {
    const named = tools.find((tool) => tool.name === choice.name);
    if (named && !isClientTool(from, named)) return `The request forces the ${choice.name} tool, which only its provider runs.`;
  }
  return null;
}

/** Why a content part cannot reach the target as the client sent it, or null. */
function untranslatableMedia(from: ServiceApiProtocol, to: ServiceApiProtocol, part: Record<string, unknown>): string | null {
  if (part.type === 'input_audio') return 'The request holds audio input, which only Chat Completions takes.';
  if (from === 'openai-responses' && part.type === 'input_file') {
    if (typeof part.file_data === 'string') {
      return isResponsesPdfFileData(part.file_data) ? null : 'The request holds a file of another type than PDF, the one file every API takes.';
    }
    if (typeof part.file_url === 'string') {
      if (!isPdfFileUrl(part.file_url, part.filename)) return 'The request holds a file by URL that is not a PDF, the one file every API takes.';
      if (to === 'openai-chat-completions') return 'The request holds a file by URL, which Chat Completions does not take.';
    }
    return null;
  }
  if (from === 'openai-chat-completions' && part.type === 'file' && isRecord(part.file) && typeof part.file.file_data === 'string') {
    return isPdfFileData(part.file.file_data) ? null : 'The request holds a file of another type than PDF, the one file every API takes.';
  }
  if (from === 'anthropic-messages' && part.type === 'document') {
    if (isRecord(part.citations) && part.citations.enabled === true) {
      return 'The request asks for citations of a document, which no other API gives.';
    }
    if (isRecord(part.source) && part.source.type === 'url' && to === 'openai-chat-completions') {
      return 'The request holds a document by URL, which Chat Completions does not take.';
    }
  }
  return null;
}

/** The param and reason when an OpenAI request's output contract has no Messages form, or null. */
function untranslatableOutputContract(from: ServiceApiProtocol, fields: Record<string, unknown>): [string, string] | null {
  const endsWithAssistant = endsWithAssistantTurn(from, fields);
  const [param, format] = from === 'openai-chat-completions'
    ? ['response_format', isRecord(fields.response_format) ? fields.response_format : undefined] as const
    : from === 'openai-responses'
      ? ['text.format', isRecord(fields.text) && isRecord(fields.text.format) ? fields.text.format : undefined] as const
      : ['', undefined] as const;
  if (format?.type === 'json_object') return [param, 'JSON mode (json_object) has no Anthropic Messages form.'];
  if (format?.type === 'json_schema') {
    const schemaFields = from === 'openai-chat-completions' ? format.json_schema : format;
    const schema = isRecord(schemaFields) ? schemaFields.schema : undefined;
    if (!isRecord(schema) || !isAnthropicSupportedJsonSchema(schema)) {
      return [param, 'The JSON schema uses features Anthropic structured outputs do not support.'];
    }
    if (endsWithAssistant) return [param, 'Anthropic Messages takes no output format beside a final assistant turn.'];
  }
  if (endsWithAssistant) {
    return [from === 'openai-responses' ? 'input' : 'messages', 'The request ends with an assistant turn, which the Anthropic Messages API continues instead of answering.'];
  }
  return null;
}

/**
 * Whether an OpenAI request's last turn is the assistant's, which Messages would take as a prefill. An
 * instruction message that carries nothing after it is no turn (the translation drops it); one that carries
 * something becomes the user turn to answer. An empty user turn is dropped as well, so the assistant turn before
 * it would end the translated request.
 */
function endsWithAssistantTurn(from: ServiceApiProtocol, fields: Record<string, unknown>): boolean {
  const turns = from === 'openai-chat-completions' ? fields.messages : from === 'openai-responses' ? fields.input : undefined;
  if (!Array.isArray(turns)) return false;
  const items = turns.filter(isRecord);
  let end = items.length;
  // An empty user turn is no turn either: Messages takes no empty text, so the translation has nothing to send for it.
  while (end > 0 && isEmptyTurn(items[end - 1]!)) end -= 1;
  const last = items[end - 1];
  if (!last || last.role !== 'assistant') return false;
  return last.type === undefined || last.type === null || last.type === 'message';
}

/**
 * Whether a Messages request ends with a prefill: an assistant turn put last, the start of the answer the model
 * continues ("Prefilling Claude's response"). An assistant turn that ends in its tool calls is no prefill: it waits
 * for their results.
 */
function endsWithMessagesPrefill(fields: Record<string, unknown>): boolean {
  const messages = Array.isArray(fields.messages) ? fields.messages : [];
  const last = messages[messages.length - 1];
  if (!isRecord(last) || last.role !== 'assistant') return false;
  return !(Array.isArray(last.content) && last.content.some((block) => isRecord(block) && block.type === 'tool_use'));
}

/** A system, developer or user message that carries nothing. */
function isEmptyTurn(item: Record<string, unknown>): boolean {
  const role = item.role;
  if (role !== 'system' && role !== 'developer' && role !== 'user') return false;
  if (item.type !== undefined && item.type !== null && item.type !== 'message') return false;
  return !carriesSomething(item.content);
}

/** Whether a message's content carries anything: text that is not blank, or any part that is not text. */
function carriesSomething(content: unknown): boolean {
  if (typeof content === 'string') return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some((part) => isRecord(part) && (typeof part.text === 'string' ? part.text.trim().length > 0 : part.type !== 'input_text' && part.type !== 'text'));
}

/** A limit, stop sequence or sampling setting the target cannot keep. */
function untranslatableSampling(
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
  fields: Record<string, unknown>,
  refuse: Refuse,
): UntranslatableRequest | null {
  const stopField = from === 'anthropic-messages' ? 'stop_sequences' : 'stop';
  const stop = fields[stopField];
  const stops = typeof stop === 'string' ? (stop.length > 0 ? [stop] : []) : Array.isArray(stop) ? stop : [];
  if (stops.length > 0 && to === 'openai-responses') {
    return refuse(stopField, 'The Responses API has no stop sequences.');
  }
  if (stops.length > CHAT_MAX_STOP_SEQUENCES && to === 'openai-chat-completions') {
    return refuse(stopField, `Chat Completions takes at most ${CHAT_MAX_STOP_SEQUENCES} stop sequences.`);
  }

  if (to === 'openai-responses') {
    const limitField = from === 'openai-chat-completions' ? chatOutputLimitField(fields) : from === 'anthropic-messages' ? 'max_tokens' : null;
    const limit = limitField ? fields[limitField] : undefined;
    // A Messages max_tokens 0 is a prewarm, refused below with its own reason.
    if (limitField && typeof limit === 'number' && limit < RESPONSES_MIN_OUTPUT_TOKENS && !(from === 'anthropic-messages' && limit === 0)) {
      return refuse(limitField, `The Responses API takes no output limit below ${RESPONSES_MIN_OUTPUT_TOKENS}.`);
    }
  }

  if (to === 'anthropic-messages' && typeof fields.temperature === 'number' && fields.temperature > MESSAGES_MAX_TEMPERATURE) {
    return refuse('temperature', `The Anthropic Messages API takes a temperature from 0 to ${MESSAGES_MAX_TEMPERATURE}.`);
  }

  if (from === 'openai-chat-completions') {
    if (typeof fields.n === 'number' && fields.n > 1) return refuse('n', 'Only Chat Completions gives several choices in one answer.');
    if (to === 'anthropic-messages' && fields.logprobs === true) return refuse('logprobs', 'The Anthropic Messages API gives no log probabilities.');
    if (to === 'anthropic-messages' && typeof fields.top_logprobs === 'number' && fields.top_logprobs > 0) {
      return refuse('top_logprobs', 'The Anthropic Messages API gives no log probabilities.');
    }
    if (isRecord(fields.logit_bias) && Object.keys(fields.logit_bias).length > 0) {
      return refuse('logit_bias', 'Only Chat Completions takes a logit bias.');
    }
    for (const penalty of ['presence_penalty', 'frequency_penalty'] as const) {
      if (typeof fields[penalty] === 'number' && fields[penalty] !== 0) return refuse(penalty, `Only Chat Completions takes ${penalty}.`);
    }
  }
  if (from === 'openai-responses' && to === 'anthropic-messages') {
    if (typeof fields.top_logprobs === 'number' && fields.top_logprobs > 0) return refuse('top_logprobs', 'The Anthropic Messages API gives no log probabilities.');
    if (Array.isArray(fields.include) && fields.include.includes('message.output_text.logprobs')) {
      return refuse('include', 'The Anthropic Messages API gives no log probabilities.');
    }
  }
  if (from === 'anthropic-messages' && typeof fields.top_k === 'number') {
    return refuse('top_k', 'The OpenAI APIs take no top_k.');
  }
  return null;
}

/** A Messages `thread` that continues a stored one. A `create` carries the whole conversation. */
function continuesThread(thread: unknown): boolean {
  if (!thread || typeof thread !== 'object' || Array.isArray(thread)) return false;
  const record = thread as Record<string, unknown>;
  return record.type === 'continue' || record.previous_message_id !== undefined;
}
