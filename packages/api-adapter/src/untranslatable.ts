import type { SerializedHttpRequest, ServiceApiProtocol } from './types.js';
import {
  type CanonicalFunctionTool,
  type CanonicalToolChoice,
  normalizeAnthropicToolChoice,
  normalizeAnthropicTools,
  normalizeChatToolChoice,
  normalizeChatTools,
  normalizeResponsesToolChoice,
  normalizeResponsesTools,
} from './canonical.js';
import { TARGET_PATHS } from './request-transform.js';
import { parseJsonObject } from './utils.js';

type Fields = Record<string, unknown>;

/** Offered beside function tools, these only add to what the model can do, so an `auto` request survives without them. */
const OPTIONAL_TOOL = /^(custom$|web_search|web_fetch|tool_search_tool)/;

/**
 * The request field that translation out of `from` would lose, changing what the client asked for, or null when
 * the request can be translated. Tuning a target has no field for (`top_k`, penalties, `store`, ...) is still dropped.
 */
export function untranslatableField(
  from: ServiceApiProtocol | null,
  request: Pick<SerializedHttpRequest, 'path' | 'body'>,
): string | null {
  const inspect = from === 'openai-responses' ? responsesField
    : from === 'openai-chat-completions' ? chatField
      : from === 'anthropic-messages' ? messagesField : null;
  const path = request.path.split('?')[0]!.replace(/\/+$/, '').toLowerCase();
  if (!from || !inspect) return null;
  // `/v1/responses/compact`, `/v1/messages/batches`, ... are other operations, not a generation.
  if (path !== TARGET_PATHS[from]) return 'path';
  const body = parseJsonObject(request.body);
  return body && inspect(body);
}

function responsesField(body: Fields): string | null {
  // Context held by the seller's upstream, a job to poll, or a result the answer would come without.
  const field = firstSet(body, ['previous_response_id', 'conversation', 'prompt', 'background', 'moderation', 'top_logprobs']);
  if (field) return field;
  const searches = records(body.tools).some((tool) => /^web_search/.test(String(tool.type)));
  if (Array.isArray(body.include) && body.include.some((item) => item === 'message.output_text.logprobs'
    || (searches && (item === 'web_search_call.action.sources' || item === 'web_search_call.results')))) return 'include';
  if (constrainsFormat(record(body.text).format)) return 'text.format';
  const lost = records(body.input).some((item) => {
    if (item.type === 'function_call_output' && typeof item.output !== 'string') return true;
    // Neither holds anything another model can read.
    if (item.type === 'reasoning' || item.type === 'web_search_call') return false;
    if (item.type === 'function_call') return item.namespace != null;
    return (item.type !== 'message' && item.type !== 'function_call_output' && typeof item.role !== 'string')
      || records(item.content ?? item.output).some((part) => !isText(part) && typeof part.image_url !== 'string');
  });
  return lost ? 'input' : toolField(body, normalizeResponsesToolChoice(body.tool_choice), normalizeResponsesTools);
}

function chatField(body: Fields): string | null {
  // More than one answer, tools in the older form, a live search, or a result the answer would come without.
  if (typeof body.n === 'number' && body.n > 1) return 'n';
  const field = firstSet(body, ['functions', 'web_search_options', 'moderation', 'logprobs']);
  if (field) return field;
  if (Array.isArray(body.modalities) && body.modalities.includes('audio')) return 'modalities';
  // Bans or forces tokens.
  if (Object.keys(record(body.logit_bias)).length > 0) return 'logit_bias';
  if (constrainsFormat(body.response_format)) return 'response_format';
  const lost = records(body.messages).some((message) => message.role === 'function'
    || firstSet(message, ['function_call', 'refusal', 'audio']) !== null
    || records(message.tool_calls).some((call) => !call.function)
    || records(message.content).some((part) => !isText(part) && (message.role === 'tool' || !part.image_url)));
  return lost ? 'messages' : toolField(body, normalizeChatToolChoice(body.tool_choice), normalizeChatTools);
}

function messagesField(body: Fields): string | null {
  // Files and skills or tools the upstream holds, and an answer format in its older field.
  const field = firstSet(body, ['container', 'mcp_servers', 'output_format']);
  if (field) return field;
  // The region the client allows its data in; `global` is any.
  if (body.inference_geo && body.inference_geo !== 'global') return 'inference_geo';
  // `create` still sends the whole conversation.
  if (record(body.thread).type === 'continue') return 'thread';
  if (constrainsFormat(record(body.output_config).format)) return 'output_config.format';
  const lost = records(body.messages).some((message) => records(message.content).some((block) => {
    // A `tool_reference` loads a deferred tool, and translation sends every tool from the start.
    if (block.type === 'tool_result') return records(block.content).some((part) => !isText(part) && part.type !== 'tool_reference');
    if (block.type === 'image') return record(block.source).type === 'file';
    return !isText(block) && block.type !== 'tool_use' && block.type !== 'thinking' && block.type !== 'redacted_thinking';
  }));
  return lost ? 'messages' : toolField(body, normalizeAnthropicToolChoice(body.tool_choice), (tools) => normalizeAnthropicTools(tools).tools);
}

/** Compares the tools and the choice the client sent with what the hub keeps of them. */
function toolField(
  body: Fields,
  toolChoice: CanonicalToolChoice | undefined,
  normalizeTools: (tools: Fields[]) => CanonicalFunctionTool[] | undefined,
): string | null {
  if (toolChoice === 'none') return null;
  if (body.tool_choice != null && toolChoice === undefined) return 'tool_choice';
  const sent = records(body.tools);
  const kept = normalizeTools(sent) ?? [];
  if (kept.length >= sent.length) return null;
  if (toolChoice === 'required') return 'tool_choice';
  if (typeof toolChoice === 'object' && !kept.some((tool) => tool.name === toolChoice.name)) return 'tool_choice';
  // With no function tool left, the lost one is what the request is for.
  return kept.length > 0 && sent.every((tool) => tool.type == null || tool.type === 'function' || OPTIONAL_TOOL.test(String(tool.type)))
    ? null : 'tools';
}

function record(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function records(value: unknown): Fields[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function firstSet(fields: Fields, names: string[]): string | null {
  return names.find((name) => Array.isArray(fields[name]) ? fields[name].length > 0 : Boolean(fields[name])) ?? null;
}

function isText(part: Fields): boolean {
  return typeof part.text === 'string';
}

function constrainsFormat(format: unknown): boolean {
  const { type } = record(format);
  return type != null && type !== 'text';
}
