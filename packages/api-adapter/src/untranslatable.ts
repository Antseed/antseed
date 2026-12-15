import { GENERATION_PATHS } from './detect.js';
import type { SerializedHttpRequest, ServiceApiProtocol } from './types.js';
import { chatOutputTokenField, isAnthropicClientToolType, isNonEmptyString, parseJsonObject } from './utils.js';

export interface UntranslatableRequest {
  code: 'native_protocol_required';
  param: string;
  message: string;
}

type Fields = Record<string, unknown>;
function record(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function records(value: unknown): Fields[] {
  return Array.isArray(value) ? value.filter(record) : [];
}
/** Anthropic content may also be one block object instead of an array. */
function blocks(value: unknown): Fields[] {
  return record(value) ? [value] : records(value);
}

/*
 * Every rule below mirrors what `canonical.ts` cannot carry yet. A refusal is lifted only in the
 * change that teaches the hub to translate the feature, together with a "preserves" test:
 * - files, PDFs and documents: the file-input translation plan;
 * - non-text tool results (images, files, arrays of parts): the multimodal tool-result plan;
 * - custom (freeform) and namespace tools, and a custom tool choice: the custom-tool plan;
 * - hosted (server) tools and strict function schemas, while the model may call them;
 * - finished hosted-tool calls and results, and namespaced function calls, in the history, whatever
 *   the model may call now;
 * - assistant refusals in the history, and Anthropic search results.
 */

/** Anthropic: a tool result keeps only its text blocks (`toStringContent`); server and MCP tool blocks are not carried. */
function anthropicContentDropped(content: Fields[]): boolean {
  for (const block of content) {
    if (block.type === 'container_upload' || block.type === 'document' || block.type === 'compaction'
      || block.type === 'search_result') return true;
    // The client's own `tool_use` and `tool_result` have no prefix.
    if (typeof block.type === 'string' && /_tool_(use|result)$/.test(block.type)) return true;
    if (block.type === 'image' && record(block.source) && block.source.type === 'file') return true;
    if (block.type === 'tool_result' && block.content != null && typeof block.content !== 'string'
      && (Array.isArray(block.content) ? block.content : [block.content]).some(part => !record(part) || part.type !== 'text')) return true;
  }
  return false;
}

/** Chat: content keeps text and images; a tool message keeps only its text (`textFromContent`). */
function chatMessageDropped(message: Fields): boolean {
  if (message.role === 'assistant' && record(message.audio) && isNonEmptyString(message.audio.id)) return true;
  if (message.role === 'assistant' && isNonEmptyString(message.refusal)) return true;
  // Legacy function calling: the hub reads neither a `function` message nor an assistant `function_call`.
  if (message.role === 'function' || (message.role === 'assistant' && record(message.function_call))) return true;
  // The hub reads only `function` from a call: a custom call's freeform input is lost, declared tool or not.
  if (message.role === 'assistant' && records(message.tool_calls).some(call => call.type === 'custom' || !record(call.function))) return true;
  const parts = records(message.content);
  if (parts.some(part => part.type === 'file' || part.type === 'input_audio'
    || (message.role === 'assistant' && part.type === 'refusal'))) return true;
  return message.role === 'tool' && Array.isArray(message.content)
    && message.content.some(part => !record(part) || typeof part.text !== 'string');
}

/** Responses items, beside other tools' `*_call` and `*_call_output`, that the hub skips. */
const DROPPED_RESPONSES_ITEMS = new Set<unknown>([
  'item_reference', 'compaction', 'tool_search_output', 'mcp_list_tools', 'mcp_approval_request', 'mcp_approval_response',
]);

/** Responses: a function output survives only as a string; compaction and other tools' calls and outputs are not carried. */
function responsesItemDropped(item: Fields): boolean {
  // The shorthand reference (an id and nothing else) exists only as a top-level input item.
  if (item.type == null && item.role == null && isNonEmptyString(item.id)) return true;
  if (item.type === 'function_call_output') return item.output != null && typeof item.output !== 'string';
  if (item.type === 'function_call' && isNonEmptyString(item.namespace)) return true;
  if (DROPPED_RESPONSES_ITEMS.has(item.type)) return true;
  if (typeof item.type === 'string' && item.type !== 'function_call' && /_call(_output)?$/.test(item.type)) return true;
  return records(item.content).some(part => part.type === 'input_file' || part.type === 'refusal'
    || (part.type === 'input_image' && isNonEmptyString(part.file_id)));
}

/** Only content slots are inspected. Tool arguments, schemas, annotations and citations are client data. */
function hasNativeOnlyContent(from: ServiceApiProtocol, conversation: unknown): boolean {
  const items = records(conversation);
  if (from === 'openai-responses') return items.some(responsesItemDropped);
  if (from === 'openai-chat-completions') return items.some(chatMessageDropped);
  return items.some(message => anthropicContentDropped(blocks(message.content)));
}

/**
 * No renderer carries `strict`, so a translated seller could break the schema. Only an explicit
 * `strict: true` is refused: an omitted `strict` (Responses' default) stays translatable here.
 */
function isStrictTool(from: ServiceApiProtocol, tool: Fields): boolean {
  return from === 'openai-chat-completions' ? record(tool.function) && tool.function.strict === true : tool.strict === true;
}

/** Only tools the model may call are judged. */
function toolRestriction(from: ServiceApiProtocol, body: Fields): string | null {
  const choice = body.tool_choice;
  const messages = from === 'anthropic-messages';
  const chat = from === 'openai-chat-completions';
  // Only Messages spells `none` as an object; the OpenAI normalizers would drop it and allow calls.
  if (choice === 'none' || (messages && record(choice) && choice.type === 'none')) return null;
  if (typeof choice === 'string' && choice !== 'auto' && choice !== 'required') return 'tool_choice';
  const tools = records(body.tools);
  const nameOf = (tool: Fields) => chat && record(tool.function) ? tool.function.name : tool.name;
  // The normalizers keep only function tools: a hosted, custom or namespace tool would vanish.
  const hosted = (tool: Fields) => messages ? !isAnthropicClientToolType(tool.type) : tool.type !== 'function';
  const any = choice === 'required' || (messages && record(choice) && choice.type === 'any');
  let active = tools;
  if (record(choice) && !any && !(messages && choice.type === 'auto')) {
    // Only a declared function chosen by name survives. Dropping allowed_tools would expose every other tool.
    const chosen = messages ? choice.type === 'tool' && choice.name
      : choice.type === 'function' && (chat ? record(choice.function) && choice.function.name : choice.name);
    active = tools.filter(tool => isNonEmptyString(chosen) && nameOf(tool) === chosen);
    if (!active.length || active.some(hosted)) return 'tool_choice';
  }
  if (!messages && active.some(tool => tool.type === 'custom' || tool.type === 'namespace')) return 'tools';
  if (active.some(hosted)) return any ? 'tool_choice' : 'tools';
  for (const tool of active) {
    if (isStrictTool(from, tool) || tool.defer_loading === true
      || (Array.isArray(tool.allowed_callers) && !tool.allowed_callers.includes('direct'))) return 'tools';
  }
  return null;
}

/**
 * Structured-output integration point: once the renderers carry output formats, call their pure
 * compatibility predicate here. Return the source field for an unsupported contract, null for a
 * representable one. Until then no translation preserves an explicit schema.
 */
function outputRestriction(from: ServiceApiProtocol, body: Fields): string | null {
  if (body.grammar != null) return 'grammar';
  if (from === 'anthropic-messages') {
    if (record(body.output_config) && record(body.output_config.format) && body.output_config.format.schema != null) return 'output_config.format';
    return body.output_format != null ? 'output_format' : null;
  }
  const chat = from === 'openai-chat-completions';
  const format = chat ? body.response_format : record(body.text) ? body.text.format : null;
  if (record(format) && format.type !== 'text') return chat ? 'response_format' : 'text.format';
  // No renderer carries moderation, toward Chat or Messages.
  if (body.moderation != null) return 'moderation';
  return null;
}

/** Every rule applies to every cross-protocol target: no translation on this branch carries any of them. */
function unsupportedParameter(from: ServiceApiProtocol, body: Fields): string | null {
  const messages = from === 'anthropic-messages';
  const responses = from === 'openai-responses';
  if (responses) {
    if (isNonEmptyString(body.previous_response_id)) return 'previous_response_id';
    if (body.conversation != null) return 'conversation';
    if (body.prompt != null) return 'prompt';
    if (body.background === true) return 'background';
    if (body.generate === false) return 'generate';
    if (record(body.prompt_cache_options)) {
      if (body.prompt_cache_options.prewarm === true) return 'prompt_cache_options.prewarm';
      if (isNonEmptyString(body.prompt_cache_options.comparison_response_id)) return 'prompt_cache_options.comparison_response_id';
    }
    // Translated answers always report empty logprobs (response and stream transforms).
    if (Array.isArray(body.include) && body.include.includes('message.output_text.logprobs')) return 'include';
  } else if (messages) {
    if (record(body.thread) && (body.thread.type === 'continue' || body.thread.previous_message_id != null)) return 'thread';
    for (const field of ['container', 'inference_geo', 'compaction', 'top_k']) {
      if (body[field] != null) return field;
    }
    if (Array.isArray(body.mcp_servers) && body.mcp_servers.length > 0) return 'mcp_servers';
  } else {
    if (typeof body.n === 'number' && body.n > 1) return 'n';
    // Legacy function calling: the hub reads only `tools` and `tool_choice`.
    if (Array.isArray(body.functions) && body.functions.length > 0) return 'functions';
    if (body.function_call != null && body.function_call !== 'none') return 'function_call';
    if (body.web_search_options != null) return 'web_search_options';
    if (Array.isArray(body.modalities) && body.modalities.includes('audio')) return 'modalities';
    if (body.audio != null) return 'audio';
    if (body.logprobs === true) return 'logprobs';
    if (record(body.logit_bias) && Object.keys(body.logit_bias).length) return 'logit_bias';
    for (const field of ['presence_penalty', 'frequency_penalty']) {
      if (typeof body[field] === 'number' && body[field] !== 0) return field;
    }
  }
  if (!messages && body.store === true) return 'store';
  if (!messages && typeof body.top_logprobs === 'number' && body.top_logprobs > 0) return 'top_logprobs';
  // The limit the source normalizer reads. A zero limit has no valid equivalent on any target.
  const limit = responses ? 'max_output_tokens' : messages ? 'max_tokens' : chatOutputTokenField(body);
  if (body[limit] === 0) return limit;
  const conversation = responses ? 'input' : 'messages';
  if (hasNativeOnlyContent(from, body[conversation])) return conversation;
  return toolRestriction(from, body) ?? outputRestriction(from, body);
}

type SourceRequest = Pick<SerializedHttpRequest, 'path' | 'method' | 'body'>;

/** A native request is never judged, nor one whose APIs the hub does not translate. */
function isTranslatedPair(from: ServiceApiProtocol, to: ServiceApiProtocol): boolean {
  return from !== to && !!GENERATION_PATHS[from] && !!GENERATION_PATHS[to];
}

/** What no target can preserve of the request: its path, then its method, then a body field. */
function inspectUntranslatableSource(from: ServiceApiProtocol, request: SourceRequest, body?: Fields | null): string | null {
  // Only the generation endpoint itself translates; a subresource (`/compact`, `/count_tokens`, an id) never does.
  if (request.path.split('?')[0]?.replace(/\/+$/, '').toLowerCase() !== GENERATION_PATHS[from]) return 'path';
  if (request.method.toUpperCase() !== 'POST') return 'method';
  const fields = body === undefined ? parseJsonObject(request.body) : body;
  return fields && unsupportedParameter(from, fields);
}

function formatRefusal(from: ServiceApiProtocol, to: ServiceApiProtocol, param: string): UntranslatableRequest {
  return {
    code: 'native_protocol_required', param,
    message: `The ${to} API cannot preserve this request’s ${param}. Choose a seller that supports ${from}.`,
  };
}

/** Judges one request for one target. Pass the parsed body when the caller already has it. */
export function untranslatableRequest(
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
  request: SourceRequest,
  body?: Fields | null,
): UntranslatableRequest | null {
  if (!isTranslatedPair(from, to)) return null;
  const param = inspectUntranslatableSource(from, request, body);
  return param ? formatRefusal(from, to, param) : null;
}

/** `untranslatableRequest` for planning several routes: the request is read once, at the first translated target. */
export function createRequestTranslationChecker(
  from: ServiceApiProtocol | null,
  request: SourceRequest,
): (target: ServiceApiProtocol) => UntranslatableRequest | null {
  let param: string | null | undefined;
  return (target) => {
    if (!from || !isTranslatedPair(from, target)) return null;
    if (param === undefined) param = inspectUntranslatableSource(from, request);
    return param ? formatRefusal(from, target, param) : null;
  };
}
