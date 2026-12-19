import { GENERATION_PATHS, isTranslatedProtocol, type TranslatedProtocol } from './detect.js';
import type { SerializedHttpRequest, ServiceApiProtocol } from './types.js';
import {
  asAnthropicContentBlocks, chatOutputTokenField, isAnthropicClientToolType, isNonEmptyString, normalizeToolChoice, parseJsonObject,
} from './utils.js';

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

/*
 * Every rule below mirrors what `canonical.ts` cannot carry yet. A rule goes only in the change that
 * teaches the hub to translate the feature, together with a "preserves" test.
 */

/**
 * Anthropic: a tool result keeps only its text blocks (`toStringContent`) and loses `is_error`; server
 * and MCP tool blocks are not carried.
 */
function anthropicContentDropped(content: Fields[]): boolean {
  for (const block of content) {
    if (block.type === 'tool_result' && block.is_error === true) return true;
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
  return items.some(message => anthropicContentDropped((asAnthropicContentBlocks(message.content) ?? []).filter(record)));
}

/**
 * No renderer carries `strict: true`, so a translated seller could break the schema. Responses defaults
 * `strict` to true and tries strict mode unless the tool says `strict: false`, so an omitted or null
 * `strict` counts as strict there. Chat and Messages default to non-strict. Toward Responses every tool
 * is sent `strict: false`.
 */
function isStrictTool(from: ServiceApiProtocol, tool: Fields): boolean {
  if (from === 'openai-chat-completions') return record(tool.function) && tool.function.strict === true;
  return from === 'openai-responses' ? tool.strict !== false : tool.strict === true;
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
    if (chat && !record(choice.function)) return 'tool_choice';
    const normalized = normalizeToolChoice(from, choice);
    const chosen = typeof normalized === 'object' && isNonEmptyString(normalized.name) ? normalized.name : null;
    if (chosen === null) return 'tool_choice';
    active = tools.filter(tool => nameOf(tool) === chosen);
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

/** No renderer carries an output format yet, so no translation preserves an explicit schema. */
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

/** Every rule here applies to every cross-protocol target; an image's `detail`, stop sequences and small output limits depend on the target. */
function unsupportedParameter(from: ServiceApiProtocol, body: Fields): string | null {
  const messages = from === 'anthropic-messages';
  const responses = from === 'openai-responses';
  if (responses) {
    if (isNonEmptyString(body.previous_response_id)) return 'previous_response_id';
    if (body.conversation != null) return 'conversation';
    if (body.prompt != null) return 'prompt';
    if (body.background === true) return 'background';
    if (body.truncation === 'auto') return 'truncation';
    if (body.generate === false) return 'generate';
    if (record(body.prompt_cache_options)) {
      if (body.prompt_cache_options.prewarm === true) return 'prompt_cache_options.prewarm';
      if (isNonEmptyString(body.prompt_cache_options.comparison_response_id)) return 'prompt_cache_options.comparison_response_id';
    }
    // Translated answers always report empty logprobs (response and stream transforms).
    if (Array.isArray(body.include) && body.include.includes('message.output_text.logprobs')) return 'include';
    // Translated answers always carry an empty reasoning `summary`, with or without encrypted reasoning.
    if (record(body.reasoning)) {
      if (isNonEmptyString(body.reasoning.summary)) return 'reasoning.summary';
      if (isNonEmptyString(body.reasoning.generate_summary)) return 'reasoning.generate_summary';
    }
    // Server-side compaction: no other API runs it.
    if (Array.isArray(body.context_management) && body.context_management.length > 0) return 'context_management';
  } else if (messages) {
    if (record(body.thread) && (body.thread.type === 'continue' || body.thread.previous_message_id != null)) return 'thread';
    for (const field of ['container', 'inference_geo', 'compaction', 'top_k']) {
      if (body[field] != null) return field;
    }
    if (Array.isArray(body.mcp_servers) && body.mcp_servers.length > 0) return 'mcp_servers';
    // Context edits (clearing, compaction) run only on Anthropic's server. Keeping all thinking clears nothing.
    if (record(body.context_management) && Array.isArray(body.context_management.edits)
      && body.context_management.edits.some((edit) => !record(edit) || edit.type !== 'clear_thinking_20251015' || edit.keep !== 'all')) {
      return 'context_management.edits';
    }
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

/**
 * The strongest explicit image `detail` in an OpenAI conversation: `auto` translates everywhere, `low` and
 * `high` only between the OpenAI APIs (Messages has no detail), and any other value nowhere.
 */
function imageDetailScope(from: ServiceApiProtocol, conversation: unknown): 'all' | 'messages' | null {
  if (from === 'anthropic-messages') return null;
  let scope: 'messages' | null = null;
  for (const item of records(conversation)) {
    for (const part of records(item.content)) {
      const detail = part.type === 'input_image' ? part.detail
        : from === 'openai-chat-completions' && part.type === 'image_url' && record(part.image_url) ? part.image_url.detail : null;
      if (typeof detail !== 'string' || detail === '' || detail === 'auto') continue;
      if (detail !== 'low' && detail !== 'high') return 'all';
      scope = 'messages';
    }
  }
  return scope;
}

type SourceRequest = Pick<SerializedHttpRequest, 'path' | 'method' | 'body'>;

/**
 * What no target can preserve (`param`), what only Anthropic Messages cannot (`messagesParam`), and what
 * only OpenAI Responses cannot (`responsesParam`).
 */
interface SourceVerdict {
  param: string | null;
  messagesParam: string | null;
  responsesParam: string | null;
}

/**
 * Responses has no stop sequences, and rejects an output limit below 16. `'\n'` is a real delimiter,
 * so only an empty string means no stop.
 */
const hasStop = (value: unknown): boolean =>
  (Array.isArray(value) ? value : [value]).some((stop) => typeof stop === 'string' && stop.length > 0);

function responsesOnlyParameter(from: TranslatedProtocol, fields: Fields): string | null {
  if (from === 'openai-chat-completions' && hasStop(fields.stop)) return 'stop';
  if (from === 'anthropic-messages' && Array.isArray(fields.stop_sequences) && hasStop(fields.stop_sequences)) return 'stop_sequences';
  if (from === 'openai-responses') return null;
  const limit = from === 'openai-chat-completions' ? chatOutputTokenField(fields) : 'max_tokens';
  const cap = fields[limit];
  if (typeof cap === 'number' && cap > 0 && cap < 16) return limit;
  return null;
}

/** Judges the request's path, then its method, then its body fields. */
function inspectUntranslatableSource(from: TranslatedProtocol, request: SourceRequest, body?: Fields | null): SourceVerdict {
  // Only the generation endpoint itself translates; a subresource (`/compact`, `/count_tokens`, an id) never does.
  if (request.path.split('?')[0]?.replace(/\/+$/, '').toLowerCase() !== GENERATION_PATHS[from]) {
    return { param: 'path', messagesParam: null, responsesParam: null };
  }
  if (request.method.toUpperCase() !== 'POST') return { param: 'method', messagesParam: null, responsesParam: null };
  const fields = body === undefined ? parseJsonObject(request.body) : body;
  const param = fields && unsupportedParameter(from, fields);
  if (!fields || param) return { param, messagesParam: null, responsesParam: null };
  const conversation = from === 'openai-responses' ? 'input' : 'messages';
  const detail = imageDetailScope(from, fields[conversation]);
  return {
    param: detail === 'all' ? conversation : null,
    messagesParam: detail === 'messages' ? conversation : null,
    responsesParam: responsesOnlyParameter(from, fields),
  };
}

/** Judges one request for one target. Pass the parsed body when the caller already has it. */
export function untranslatableRequest(
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
  request: SourceRequest,
  body?: Fields | null,
): UntranslatableRequest | null {
  return createRequestTranslationChecker(from, request, body)(to);
}

/**
 * `untranslatableRequest` for planning several routes: the request is read once, at the first translated
 * target. A native request is never judged, nor one whose APIs the hub does not translate.
 */
export function createRequestTranslationChecker(
  from: ServiceApiProtocol | null,
  request: SourceRequest,
  body?: Fields | null,
): (target: ServiceApiProtocol) => UntranslatableRequest | null {
  let verdict: SourceVerdict | undefined;
  return (target) => {
    if (!from || from === target || !isTranslatedProtocol(from) || !isTranslatedProtocol(target)) return null;
    verdict ??= inspectUntranslatableSource(from, request, body);
    const param = verdict.param
      ?? (target === 'anthropic-messages' ? verdict.messagesParam
        : target === 'openai-responses' ? verdict.responsesParam
          : null);
    return param ? {
      code: 'native_protocol_required', param,
      message: `The ${target} API cannot preserve this request’s ${param}. Choose a seller that supports ${from}.`,
    } : null;
  };
}
