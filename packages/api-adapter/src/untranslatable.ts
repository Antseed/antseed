import type { SerializedHttpRequest, ServiceApiProtocol } from './types.js';
import { GENERATION_PATHS, isTranslatedProtocol, type TranslatedProtocol } from './detect.js';
import { isAnthropicClientToolType, isNonEmptyString, isRecord, parseJsonObject } from './utils.js';

export interface UntranslatableRequest {
  from: ServiceApiProtocol;
  to: ServiceApiProtocol;
  code: 'native_protocol_required';
  param: string;
  message: string;
}

type Fields = Record<string, unknown>;
type InspectableRequest = Pick<SerializedHttpRequest, 'method' | 'path' | 'body'>;

const RESPONSES_NATIVE_ITEMS = new Set([
  'item_reference',
  'compaction',
  'tool_search_output',
  'mcp_list_tools',
  'mcp_approval_request',
  'mcp_approval_response',
]);

// Explicit allowlist of non-client tool types dropped under `tool_choice: 'auto'`
// (Anthropic server-hosted tools are allowlisted in `isAnthropicAutoDroppableTool` below and
// skipped by `normalizeAnthropicTools`). Every other non-client tool type (e.g.
// `image_generation`, `namespace`, `mcp`, `code_interpreter`, `file_search`,
// `computer_use_preview`, Anthropic `bash_*`/`text_editor_*`/`computer_*`/`memory_*`) fails
// closed as native-only.
const RESPONSES_AUTO_DROPPABLE_TOOLS = new Set([
  'custom',
  'web_search',
  'web_search_preview',
  'web_search_preview_2025_03_11',
  'web_fetch',
]);

function records(value: unknown): Fields[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  return isRecord(value) ? [value] : [];
}

function isAnthropicAutoDroppableTool(type: unknown): boolean {
  return typeof type === 'string'
    && (type === 'mcp_toolset' || /^(web_search|web_fetch|code_execution|tool_search_tool)_/.test(type));
}

function unsupportedParameter(from: TranslatedProtocol, fields: Fields): string | null {
  if (from === 'openai-responses') {
    if (isNonEmptyString(fields.previous_response_id)) return 'previous_response_id';
    if (fields.conversation != null) return 'conversation';
    if (fields.prompt != null) return 'prompt';
    if (fields.background === true) return 'background';
    if (fields.truncation === 'auto') return 'truncation';
    if (fields.generate === false) return 'generate';
    if (isRecord(fields.prompt_cache_options)) {
      if (fields.prompt_cache_options.prewarm === true) return 'prompt_cache_options.prewarm';
      if (isNonEmptyString(fields.prompt_cache_options.comparison_response_id)) {
        return 'prompt_cache_options.comparison_response_id';
      }
    }
    if (Array.isArray(fields.context_management) && fields.context_management.length > 0) {
      return 'context_management';
    }
    if (fields.store === true) return 'store';
    if (Array.isArray(fields.include) && fields.include.includes('message.output_text.logprobs')) {
      return 'include';
    }
    if (typeof fields.top_logprobs === 'number' && fields.top_logprobs > 0) return 'top_logprobs';
    if (fields.moderation != null) return 'moderation';
    if (fields.grammar != null) return 'grammar';
    if (isRecord(fields.text) && isRecord(fields.text.format) && fields.text.format.type !== 'text') {
      return 'text.format';
    }
    if (fields.max_output_tokens === 0) return 'max_output_tokens';
    return null;
  }

  if (from === 'anthropic-messages') {
    if (isRecord(fields.thread) && (fields.thread.type === 'continue' || fields.thread.previous_message_id != null)) {
      return 'thread';
    }
    if (fields.container != null) return 'container';
    if (fields.compaction != null) return 'compaction';
    if (fields.inference_geo != null) return 'inference_geo';
    if (Array.isArray(fields.mcp_servers) && fields.mcp_servers.length > 0) return 'mcp_servers';
    if (
      isRecord(fields.context_management)
      && Array.isArray(fields.context_management.edits)
      && fields.context_management.edits.some(
        (edit) => !isRecord(edit) || edit.type !== 'clear_thinking_20251015',
      )
    ) {
      return 'context_management.edits';
    }
    if (isRecord(fields.output_config) && isRecord(fields.output_config.format) && fields.output_config.format.schema != null) {
      return 'output_config.format';
    }
    if (fields.output_format != null) return 'output_format';
    if (fields.top_k != null) return 'top_k';
    if (fields.grammar != null) return 'grammar';
    if (fields.max_tokens === 0) return 'max_tokens';
    return null;
  }

  if (fields.store === true) return 'store';
  if (typeof fields.n === 'number' && fields.n > 1) return 'n';
  if (Array.isArray(fields.functions) && fields.functions.length > 0) return 'functions';
  if (fields.function_call != null && fields.function_call !== 'none') return 'function_call';
  if (fields.web_search_options != null) return 'web_search_options';
  if (Array.isArray(fields.modalities) && fields.modalities.includes('audio')) return 'modalities';
  if (fields.audio != null) return 'audio';
  if (fields.logprobs === true) return 'logprobs';
  if (typeof fields.top_logprobs === 'number' && fields.top_logprobs > 0) return 'top_logprobs';
  if (isRecord(fields.logit_bias) && Object.keys(fields.logit_bias).length > 0) return 'logit_bias';
  if (typeof fields.presence_penalty === 'number' && fields.presence_penalty !== 0) return 'presence_penalty';
  if (typeof fields.frequency_penalty === 'number' && fields.frequency_penalty !== 0) return 'frequency_penalty';
  if (fields.moderation != null) return 'moderation';
  if (fields.grammar != null) return 'grammar';
  if (isRecord(fields.response_format) && fields.response_format.type !== 'text') return 'response_format';
  if (fields.max_completion_tokens === 0) return 'max_completion_tokens';
  if (typeof fields.max_completion_tokens !== 'number' && fields.max_tokens === 0) return 'max_tokens';
  return null;
}

function unsupportedContent(from: TranslatedProtocol, fields: Fields): string | null {
  if (from === 'openai-responses') {
    for (const item of records(fields.input)) {
      if (item.type == null && item.role == null && isNonEmptyString(item.id)) return 'input';
      if (typeof item.type === 'string') {
        if (RESPONSES_NATIVE_ITEMS.has(item.type)) return 'input';
        if (
          (item.type.endsWith('_call') || item.type.endsWith('_call_output'))
          && item.type !== 'function_call'
          && item.type !== 'function_call_output'
        ) {
          return 'input';
        }
        if (item.type === 'function_call' && isNonEmptyString(item.namespace)) return 'input';
        if (item.type === 'function_call_output' && item.output != null && typeof item.output !== 'string') {
          return 'input';
        }
      }
      for (const part of records(item.content)) {
        if (part.type === 'refusal' || part.type === 'input_file') return 'input';
        if (part.type === 'input_image' && isNonEmptyString(part.file_id)) return 'input';
      }
    }
    return null;
  }

  if (from === 'anthropic-messages') {
    for (const message of records(fields.messages)) {
      for (const block of records(message.content)) {
        if (
          block.type === 'container_upload'
          || block.type === 'compaction'
          || block.type === 'search_result'
          || block.type === 'document'
        ) {
          return 'messages';
        }
        if (typeof block.type === 'string' && (block.type.endsWith('_tool_use') || block.type.endsWith('_tool_result'))) {
          return 'messages';
        }
        if (block.type === 'image' && isRecord(block.source) && block.source.type === 'file') {
          return 'messages';
        }
        if (
          block.type === 'tool_result'
          && block.content != null
          && typeof block.content !== 'string'
          && (Array.isArray(block.content) ? block.content : [block.content]).some(
            (part) => !isRecord(part) || part.type !== 'text',
          )
        ) {
          return 'messages';
        }
      }
    }
    return null;
  }

  for (const message of records(fields.messages)) {
    if (message.role === 'function') return 'messages';
    if (
      message.role === 'tool'
      && Array.isArray(message.content)
      && message.content.some((part) => !isRecord(part) || typeof part.text !== 'string')
    ) {
      return 'messages';
    }
    if (message.role === 'assistant') {
      if (message.function_call != null) return 'messages';
      if (isRecord(message.audio) && isNonEmptyString(message.audio.id)) return 'messages';
      if (isNonEmptyString(message.refusal)) return 'messages';
      if (
        Array.isArray(message.tool_calls)
        && message.tool_calls.some((call) => !isRecord(call) || call.type === 'custom' || !isRecord(call.function))
      ) {
        return 'messages';
      }
    }
    for (const part of records(message.content)) {
      if (part.type === 'input_audio' || part.type === 'file') return 'messages';
      if (message.role === 'assistant' && part.type === 'refusal') return 'messages';
    }
  }
  return null;
}

function unsupportedTools(from: TranslatedProtocol, fields: Fields): string | null {
  const choice = fields.tool_choice;
  const messages = from === 'anthropic-messages';
  const responses = from === 'openai-responses';
  if (choice === 'none' || (messages && isRecord(choice) && choice.type === 'none')) return null;
  if (typeof choice === 'string') {
    if (choice !== 'auto' && choice !== 'required') return 'tool_choice';
  } else if (choice != null && !isRecord(choice)) {
    return 'tool_choice';
  }

  const active = records(fields.tools);
  const isClientTool = (tool: Fields): boolean =>
    messages ? isAnthropicClientToolType(tool.type) : tool.type === 'function';
  const clientToolName = (tool: Fields): string | null => {
    if (!isClientTool(tool)) return null;
    const name = !messages && !responses && isRecord(tool.function) ? tool.function.name : tool.name;
    return isNonEmptyString(name) ? name : null;
  };
  const isAutoDroppable = (tool: Fields): boolean =>
    messages
      ? isAnthropicAutoDroppableTool(tool.type)
      : responses && typeof tool.type === 'string' && RESPONSES_AUTO_DROPPABLE_TOOLS.has(tool.type);

  if (isRecord(choice) && !(messages && (choice.type === 'auto' || choice.type === 'any'))) {
    const chosenName = messages
      ? (choice.type === 'tool' && isNonEmptyString(choice.name) ? choice.name : null)
      : responses
        ? (choice.type === 'function' && isNonEmptyString(choice.name) ? choice.name : null)
        : (choice.type === 'function' && isRecord(choice.function) && isNonEmptyString(choice.function.name)
          ? choice.function.name
          : null);
    if (!chosenName || !active.some((tool) => clientToolName(tool) === chosenName)) return 'tool_choice';
  }

  for (const tool of active) {
    if (tool.defer_loading === true) return 'tools';
    if (Array.isArray(tool.allowed_callers) && !tool.allowed_callers.includes('direct')) return 'tools';
    if (!isClientTool(tool) && !isAutoDroppable(tool)) return 'tools';
  }

  const forcedAny = choice === 'required' || (messages && isRecord(choice) && choice.type === 'any');
  if (forcedAny && active.some((tool) => !isClientTool(tool))) return 'tool_choice';
  return null;
}

function inspectNativeOnly(
  from: TranslatedProtocol,
  request: InspectableRequest,
  body?: Fields | null,
): string | null {
  const normalizedPath = (request.path.split('?')[0] ?? '').replace(/\/+$/, '').toLowerCase();
  if (normalizedPath !== GENERATION_PATHS[from]) return 'path';
  if (request.method.toUpperCase() !== 'POST') return 'method';

  const fields = body !== undefined ? body : parseJsonObject(request.body);
  if (!fields) return null;

  return unsupportedParameter(from, fields)
    ?? unsupportedContent(from, fields)
    ?? unsupportedTools(from, fields);
}

function makeRefusal(from: TranslatedProtocol, to: TranslatedProtocol, param: string): UntranslatableRequest {
  const message = param === 'path'
    ? `This ${from} endpoint requires a native ${from} seller and cannot be translated.`
    : param === 'method'
      ? `Non-POST ${from} requests require a native ${from} seller and cannot be translated.`
      : `Request field "${param}" requires a native ${from} seller and cannot be translated.`;
  return { from, to, code: 'native_protocol_required', param, message };
}

/**
 * Returns a refusal when translating `request` from `from` to `to` would lose a
 * native-only endpoint, method, parameter, conversation item, or tool requirement.
 */
export function untranslatableRequest(
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
  request: InspectableRequest,
  body?: Fields | null,
): UntranslatableRequest | null {
  return createRequestTranslationChecker(from, request, body)(to);
}

/**
 * Lazily evaluates once whether `request` requires a native `from` route and returns
 * a target-protocol checker for routing.
 */
export function createRequestTranslationChecker(
  from: ServiceApiProtocol | null | undefined,
  request: InspectableRequest,
  body?: Fields | null,
): (target: ServiceApiProtocol) => UntranslatableRequest | null {
  let cached: string | null | undefined;
  return (target: ServiceApiProtocol): UntranslatableRequest | null => {
    if (!from || from === target || !isTranslatedProtocol(from) || !isTranslatedProtocol(target)) return null;
    if (cached === undefined) cached = inspectNativeOnly(from, request, body);
    return cached ? makeRefusal(from, target, cached) : null;
  };
}
