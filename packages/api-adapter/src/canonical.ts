import {
  adapterThinkingSignature,
  adapterThinkingTextFor,
  anthropicStopReasonToCanonical,
  carriesChatReasoning,
  chatReasoningText,
  createLeakedThinkCloserFilter,
  extractReportedUsage,
  hasReasoningText,
  isNonEmptyString,
  isNonEmptyString as isMarkableText,
  mapFinishReasonToAnthropicStopReason,
  openAIChatFinishReason,
  openAIResponsesEnding,
  openAIResponsesItemStatus,
  openAIResponsesFunctionCallId,
  openAIResponsesMessageId,
  openAIResponsesReasoningItem,
  openAIResponsesStopReason,
  openAIResponsesUsage,
  parseJsonSafe,
  reasoningUsageFields,
  responsesEndTurn,
  responsesReasoningTextFor,
  textFromResponsesContent,
  toStringContent,
  type ReportedUsage,
} from './utils.js';

export interface CanonicalFunctionTool {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
  /** Set when the client asked for it, or when a Responses tool omitted `strict` with a schema strict mode accepts. */
  strict?: true;
  /** Set when the function came out of a Responses `namespace` tool; `name` is then the name the seller sees. */
  origin?: NamespacedTool;
}

/** A function as a Responses client defined it inside a `namespace` tool, and expects calls to it back. */
export interface NamespacedTool {
  namespace: string;
  name: string;
}

export type CanonicalToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; name: string }
  /**
   * A choice that can't be sent on, with the reason for the client: `transformRequest` refuses the request, so that no
   * other function is called in its place. `translatedOnly`: a seller that speaks the client's protocol may follow it.
   */
  | { type: 'refused'; reason: string; translatedOnly: boolean };

// Anthropic requires max_tokens; the OpenAI protocols treat it as optional.
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 16_384;

/**
 * An effort is a word copied between protocols as the client wrote it, as it is between Chat
 * Completions and Responses: no list of words is kept here, so a new one works the day a vendor
 * adds it, and which words a model takes is the upstream's to answer. Two words of the OpenAI
 * protocols need care, because the Messages API says them differently or not at all.
 */
/** "Do not reason": an effort in the OpenAI protocols, the `thinking` switch in the Messages API. */
const REASONING_OFF = 'none';
/**
 * The OpenAI protocols' lowest effort, for which the Messages API has no word, and the Messages
 * API's own lowest, sent in its place. This is the one word that is replaced: left out, the model
 * would run at its default, the most reasoning where the client asked for the least.
 */
const OPENAI_LOWEST_EFFORT = 'minimal';
const MESSAGES_LOWEST_EFFORT = 'low';

/**
 * The reasoning effort a Messages request names. A thinking budget names no effort, and none is
 * made up from it.
 *
 * With thinking switched off, no effort is carried at all. Off is the Messages default, which a
 * client may only be restating, so it is not turned into the OpenAI protocols' `none`: that is a
 * level of its own, which a model without it refuses. And an effort set beside it is not sent
 * either, since the one field the OpenAI protocols have would switch reasoning on.
 */
function reasoningEffortFromAnthropic(body: Record<string, unknown>): string | undefined {
  const thinking = body.thinking;
  if (thinking && typeof thinking === 'object' && (thinking as Record<string, unknown>).type === 'disabled') {
    return undefined;
  }
  const config = body.output_config;
  if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
  const effort = (config as Record<string, unknown>).effort;
  return typeof effort === 'string' && effort.length > 0 ? effort : undefined;
}

/**
 * An OpenAI protocols' reasoning effort in the Messages API's own fields: the members a request
 * translated for a Messages seller carries for it, and nothing else. `none` is always a client's
 * explicit choice in the OpenAI protocols, so it is carried as the Messages switch for it.
 * `minimal` is sent as the Messages API's lowest effort. The verifier reads a seller's signed
 * request with this, so what it accepts is what this adapter writes.
 */
export function anthropicReasoningEffortFields(effort: string): Record<string, unknown> {
  if (effort === REASONING_OFF) return { thinking: { type: 'disabled' } };
  return { output_config: { effort: effort === OPENAI_LOWEST_EFFORT ? MESSAGES_LOWEST_EFFORT : effort } };
}

export type CanonicalContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; url?: string; mediaType?: string; data?: string; detail?: string };

export type CanonicalResponseMessagePhase = 'commentary' | 'final_answer';

export type CanonicalInputItem =
  | {
    type: 'message';
    role: 'user' | 'assistant';
    content: CanonicalContentPart[];
    phase?: CanonicalResponseMessagePhase;
    /** The model's reasoning for this assistant turn, as a chat model returned it. */
    reasoning?: string;
  }
  | { type: 'function_call'; id: string; name: string; arguments: Record<string, unknown> | string; reasoning?: string }
  /** `output` is the result's text, or its ordered parts when it holds an image. */
  | { type: 'function_call_output'; callId: string; output: string | CanonicalContentPart[] };

export type CanonicalCacheControlTtl = '5m' | '1h';

export interface CanonicalCacheControl {
  type: 'ephemeral';
  ttl?: CanonicalCacheControlTtl;
}

/**
 * Where a prompt prefix ends and may be cached by the seller's upstream.
 *
 * Only Anthropic expresses this in the request (`cache_control` markers); the
 * OpenAI protocols cache prefixes automatically. Carrying the positions (and
 * optional request-level automatic caching directive plus validated `ttl` of
 * `'5m'` or `'1h'`) through canonical form lets an Anthropic client's own
 * breakpoints survive a round trip, and lets a request that arrived without
 * any get a standard set on the way out to an Anthropic seller — which
 * otherwise caches nothing. It also lets those breakpoints be kept toward a
 * Chat Completions upstream that reads Anthropic-style markers
 * (`renderCanonicalRequestToOpenAIChatBody`, `cacheControl`). For Chat
 * Completions, exact system-block, content-part and tool indices are carried
 * alongside the item-level positions so a marker stays before any unmarked
 * suffix instead of moving past it.
 */
export interface CanonicalCacheBreakpoints {
  /** Request-level automatic caching directive (`cache_control` on the request body). */
  root?: CanonicalCacheControl;
  /** End the cacheable prefix after the system prompt. */
  instructions: boolean;
  /** Non-empty system blocks from an Anthropic `system` array that declared a surviving breakpoint. */
  instructionBlocks?: string[];
  /** Exact indices into `instructionBlocks` that carried `cache_control`. */
  instructionBlockIndices?: number[];
  /** Optional validated `ttl` (`'5m' | '1h'`) for marked system blocks, keyed by index into `instructionBlocks`. */
  instructionBlockTtls?: Record<number, CanonicalCacheControlTtl>;
  /** End it after the tool definitions. */
  tools: boolean;
  /** Exact indices into `request.tools` that carried `cache_control`. */
  toolIndices?: number[];
  /** Optional validated `ttl` (`'5m' | '1h'`) for marked tools, keyed by index into `request.tools`. */
  toolTtls?: Record<number, CanonicalCacheControlTtl>;
  /** Indices into `input` after which the prefix may be cached. */
  inputIndices: number[];
  /** Optional validated `ttl` (`'5m' | '1h'`) for item-level breakpoints (`tool_use`, `tool_result`), keyed by `input` index. */
  inputTtls?: Record<number, CanonicalCacheControlTtl>;
  /** Exact indices into `input[i].content` that carried `cache_control`, keyed by `i`. */
  inputPartIndices?: Record<number, number[]>;
  /** Optional validated `ttl` (`'5m' | '1h'`) for marked message content parts, keyed by `[inputIndex][partIndex]`. */
  inputPartTtls?: Record<number, Record<number, CanonicalCacheControlTtl>>;
}

export interface CanonicalLlmRequest {
  model: string | null;
  stream: boolean;
  instructions?: string;
  input: CanonicalInputItem[];
  maxOutputTokens?: number;
  reasoningEffort?: string;
  temperature?: number;
  topP?: number;
  stop?: string | string[];
  tools?: CanonicalFunctionTool[];
  /** The names of all tools the client defined, also those that `tools` leaves out, when some may be. */
  clientToolNames?: string[];
  /** Set when the client allows calls to `tools` only (`allowed_tools`), whatever else its history names. */
  onlyToolsAllowed?: true;
  /** What earlier calls to functions that are not in `tools` were to, by the name `input` has for them, when that differs. */
  goneTools?: Map<string, NamespacedTool>;
  toolChoice?: CanonicalToolChoice;
  /** Set only to turn parallel calls off: on is the default of every protocol. */
  parallelToolCalls?: false;
  /** A JSON output format, in the shape of a Chat Completions `response_format`. */
  responseFormat?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  user?: string;
  promptCacheKey?: string;
  cacheBreakpoints?: CanonicalCacheBreakpoints;
}

function assignToolsAndToolChoice(
  body: Record<string, unknown>,
  tools: unknown[] | undefined,
  toolChoice: unknown,
  parallelToolCalls?: false,
): void {
  if (!tools || tools.length === 0) return;
  body.tools = tools;
  if (toolChoice !== undefined) body.tool_choice = toolChoice;
  if (parallelToolCalls === false) body.parallel_tool_calls = false;
}

/** A client's JSON output format as `CanonicalLlmRequest.responseFormat`. Only Chat Completions wraps the schema's fields in `json_schema`. */
function jsonOutputFormat(format: unknown): Record<string, unknown> | undefined {
  const { type, ...fields } = (format ?? {}) as Record<string, unknown>;
  if (type === 'json_object') return { type };
  const named = (fields.json_schema ?? fields) as Record<string, unknown>;
  // Chat Completions allows a format without its schema, Responses does not.
  return type === 'json_schema' && named.schema ? { type, json_schema: named } : undefined;
}

const STRICT_KEYWORDS = new Set(['type', 'title', 'description', 'enum', 'anyOf', 'items', 'properties', 'required', 'additionalProperties']);
const STRICT_TYPES = new Set<unknown>(['string', 'number', 'integer', 'boolean', 'null', 'array', 'object']);

/**
 * Number of union nodes (`anyOf` or array-valued `type`) in a schema that both OpenAI's strict mode and
 * Messages enforce (every object closed, every property required, and only keywords both take), or `null`
 * when the schema does not fit. Kept simple on purpose: a schema it turns down is not enforced, one it
 * wrongly let through would get the whole request refused.
 */
function strictSchemaUnions(schema: unknown): number | null {
  let unions = 0;
  const fits = (node: unknown, depth: number): boolean => {
    if (!node || typeof node !== 'object' || depth > 10 || !Object.keys(node).every((keyword) => STRICT_KEYWORDS.has(keyword))) return false;
    const { type, title: _title, description: _description, anyOf, ...rest } = node as Record<string, unknown>;
    // Messages takes only annotations beside `anyOf`.
    if (anyOf !== undefined) {
      unions += 1;
      return type === undefined && Object.keys(rest).length === 0 && Array.isArray(anyOf) && anyOf.length > 0 && anyOf.every((option) => fits(option, depth + 1));
    }
    const types = [type].flat();
    if (types.length === 0 || !types.every((name) => STRICT_TYPES.has(name))) return false;
    if (Array.isArray(type)) unions += 1;
    // Anthropic asks for `anyOf` in place of a list of types beside `enum`.
    if (rest.enum !== undefined && !(Array.isArray(rest.enum) && !Array.isArray(type) && rest.enum.every((value) => value === null || typeof value !== 'object'))) return false;
    if (types.includes('array') && !fits(rest.items, depth + 1)) return false;
    if (!types.includes('object')) return true;
    const { properties, required } = rest;
    if (!properties || typeof properties !== 'object' || Array.isArray(properties) || !Array.isArray(required)) return false;
    return rest.additionalProperties === false && required.length === Object.keys(properties).length
      && Object.entries(properties).every(([name, property]) => required.includes(name) && fits(property, depth + 1));
  };
  if ((schema as Record<string, unknown> | undefined)?.type !== 'object') return null;
  // Use a conservative proxy for OpenAI's enum limits: cap the entire serialized schema at 15,000 characters
  // and 1,000 comma-separated segments. Property separators and commas inside strings count too; this is not an enum count.
  const json = JSON.stringify(schema);
  if (typeof json !== 'string' || json.length > 15_000 || json.split(',').length > 1000 || !fits(schema, 1)) return null;
  return unions;
}

function fitsStrict(schema: unknown): boolean {
  return strictSchemaUnions(schema) !== null;
}

/** Drops JSON mode (`json_object`) when no rendered message mentions JSON, which OpenAI requires. */
function openAIResponseFormatForInput(
  format: CanonicalLlmRequest['responseFormat'],
  renderedInput: unknown[],
): CanonicalLlmRequest['responseFormat'] {
  if (!format || (!format.json_schema && !/json/i.test(JSON.stringify(renderedInput)))) {
    return undefined;
  }
  return format;
}

export type CanonicalOutputItem =
  | { type: 'text'; text: string; phase?: CanonicalResponseMessagePhase }
  | { type: 'function_call'; id: string; name: string; arguments: Record<string, unknown> | string };

export interface CanonicalLlmResponse {
  id: string;
  model: string;
  output: CanonicalOutputItem[];
  stopReason: string | null;
  incomplete?: boolean;
  endTurn?: boolean;
  /** The model's reasoning beside its answer: a chat model's `reasoning_content`, or a Messages model's `thinking`. */
  reasoning?: string;
  /** The model the reasoning's tag names: the one the request asked for, else the seller's label. */
  reasoningModel?: string;
  usage: ReportedUsage;
}

function responseFunctionCallId(id: string): string {
  return id.startsWith('fc_') ? id : `fc_${id}`;
}

function chatFunctionCallId(id: string): string {
  return id.startsWith('fc_') ? id.slice(3) : id;
}

function toolParameters(parameters: unknown, strict: unknown): Record<string, unknown> {
  return parameters && typeof parameters === 'object' && !Array.isArray(parameters)
    ? parameters as Record<string, unknown>
    : { type: 'object', properties: {}, ...(strict === true && { required: [], additionalProperties: false }) };
}

/** The request with only the text of its tool results. */
export function withoutToolResultImages(request: CanonicalLlmRequest): CanonicalLlmRequest {
  return {
    ...request,
    input: request.input.map((item) => (item.type === 'function_call_output' ? { ...item, output: textFromCanonicalContent(item.output) } : item)),
  };
}

export function renderCanonicalRequestToOpenAIChatBody(
  request: CanonicalLlmRequest,
  options: {
    toolCallContent?: '' | null;
    groupAssistantToolCallsWithPreviousMessage?: boolean;
    /** Send an assistant turn's reasoning back as `reasoning_content`, as chat models that write it read it. */
    reasoningContent?: boolean;
    /**
     * Keep the breakpoints the client declared (`cacheBreakpoints`) as `cache_control: { type: 'ephemeral' }`
     * (preserving a validated `ttl` of `'5m'` or `'1h'` and dropping any other `ttl` value or unknown key),
     * for a Chat Completions upstream that reads Anthropic-style markers. A request-level automatic caching
     * directive (`cacheBreakpoints.root`) is kept as top-level `body.cache_control`. Each block marker stays on
     * the exact system block, tool definition, or content part the client marked, splitting multi-block text
     * into content parts so an unmarked suffix stays unmarked after the breakpoint. A marked tool call, which
     * Chat Completions cannot mark directly, closes the prefix on the last non-blank text of its assistant
     * message when there is any; when no non-blank text precedes it (such as a thinking-only or tool-call-only
     * turn), the marker is omitted because Chat Completions has no standard field on `tool_calls` and empty
     * text parts are invalid. Images and empty or whitespace-only text are never marked, and a marker on an
     * image, blank text, or a discarded block or tool is omitted rather than moved onto unmarked content. A
     * text-only system, assistant or tool message that gets one is sent as content parts instead of a string.
     * Off by default for standalone callers: a strict OpenAI upstream may reject the unknown field or that
     * shape, and nothing here sends the request again without them. Breakpoints are only kept, never
     * synthesized.
     */
    cacheControl?: boolean;
  } = {},
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  const reasoningOf = (item: { reasoning?: string }): string | undefined => (options.reasoningContent ? item.reasoning : undefined);
  const breakpoints = options.cacheControl === true ? request.cacheBreakpoints : undefined;
  const breakpointInputIndices = breakpoints && breakpoints.inputIndices.length > 0
    ? new Set(breakpoints.inputIndices)
    : undefined;
  // A breakpoint closes the prefix at the message its input item rendered or merged into.
  const markIfBreakpoint = (message: Record<string, unknown>, index: number): void => {
    if (breakpointInputIndices?.has(index)) {
      markChatMessageCacheControl(message, markerTtlAt(breakpoints?.inputTtls, index));
    }
  };
  if (request.instructions !== undefined && request.instructions.length > 0) {
    messages.push({
      role: 'system',
      content: renderSystemContentToOpenAIChat(request.instructions, breakpoints),
    });
  }

  for (const [index, item] of request.input.entries()) {
    if (item.type === 'message') {
      const isBreakpoint = breakpointInputIndices?.has(index) ?? false;
      const markedPartIndices = isBreakpoint && breakpoints?.inputPartIndices && Object.hasOwn(breakpoints.inputPartIndices, index)
        ? breakpoints.inputPartIndices[index]
        : undefined;
      const markedPartTtls = isBreakpoint && breakpoints?.inputPartTtls && Object.hasOwn(breakpoints.inputPartTtls, index)
        ? breakpoints.inputPartTtls[index]
        : undefined;
      if (options.groupAssistantToolCallsWithPreviousMessage && item.role === 'assistant') {
        const previous = messages[messages.length - 1];
        if (isAssistantMessageWithToolCalls(previous)) {
          appendAssistantMessageParts(previous, item.content, markedPartIndices, markedPartTtls);
          addReasoningContent(previous, reasoningOf(item));
          if (markedPartIndices === undefined && item.content.some((part) => part.type === 'text' && isMarkableText(part.text))) {
            markIfBreakpoint(previous, index);
          }
          continue;
        }
      }
      const message: Record<string, unknown> = {
        role: item.role,
        content: renderCanonicalContentToOpenAIChat(item.content, markedPartIndices, markedPartTtls),
        ...(item.role === 'assistant' && reasoningOf(item) ? { reasoning_content: item.reasoning } : {}),
      };
      messages.push(message);
      if (markedPartIndices === undefined) markIfBreakpoint(message, index);
      continue;
    }
    if (item.type === 'function_call') {
      const toolCall = {
        id: item.id,
        type: 'function',
        function: { name: item.name, arguments: stringifyToolArguments(item.arguments) },
      };
      // Parallel calls must share one assistant message: OpenAI requires the
      // tool results to immediately follow the message that requested them.
      const previous = messages[messages.length - 1];
      if (isAssistantMessage(previous)
        && (options.groupAssistantToolCallsWithPreviousMessage || Array.isArray(previous.tool_calls))) {
        const toolCalls = Array.isArray(previous.tool_calls) ? previous.tool_calls : [];
        previous.tool_calls = [...toolCalls, toolCall];
        addReasoningContent(previous, reasoningOf(item));
        markIfBreakpoint(previous, index);
        continue;
      }
      messages.push({
        role: 'assistant',
        content: options.toolCallContent !== undefined ? options.toolCallContent : '',
        ...(reasoningOf(item) ? { reasoning_content: item.reasoning } : {}),
        tool_calls: [toolCall],
      });
      // No marker here: this message's content is '' or null, and an empty text part is invalid.
      continue;
    }
    // A Chat Completions tool message takes text only.
    const toolMessage: Record<string, unknown> = { role: 'tool', tool_call_id: item.callId, content: textFromCanonicalContent(item.output) };
    messages.push(toolMessage);
    markIfBreakpoint(toolMessage, index);
  }

  const body: Record<string, unknown> = {
    ...(request.model ? { model: request.model } : {}),
    messages,
    stream: request.stream,
    ...(request.stream ? { stream_options: { include_usage: true } } : {}),
  };
  if (typeof request.maxOutputTokens === 'number') body.max_tokens = request.maxOutputTokens;
  if (request.reasoningEffort !== undefined) body.reasoning_effort = request.reasoningEffort;
  if (typeof request.temperature === 'number') body.temperature = request.temperature;
  if (typeof request.topP === 'number') body.top_p = request.topP;
  if (request.stop !== undefined) body.stop = request.stop;
  const tools = renderCanonicalToolsToOpenAIChat(request.tools);
  if (breakpoints?.tools) {
    markToolsCacheControl(tools, breakpoints.toolIndices, breakpoints.toolTtls);
  }
  const toolChoice = renderCanonicalToolChoiceToOpenAIChat(request.toolChoice);
  assignToolsAndToolChoice(body, tools, toolChoice, request.parallelToolCalls);
  const responseFormat = openAIResponseFormatForInput(request.responseFormat, messages);
  if (responseFormat) body.response_format = responseFormat;
  if (request.metadata) body.metadata = request.metadata;
  if (request.user) body.user = request.user;
  // Routes the request to the cache that holds this conversation's prefix.
  // Anthropic clients have no such field, so their per-session `user_id`
  // stands in for it (see normalizeAnthropicMessagesRequestBody).
  if (request.promptCacheKey) body.prompt_cache_key = request.promptCacheKey;
  const rootMarker = parseAnthropicCacheControl(breakpoints?.root);
  if (rootMarker) body.cache_control = rootMarker;
  return body;
}

export function renderCanonicalRequestToOpenAIResponsesBody(
  request: CanonicalLlmRequest,
  options: { includeMetadata?: boolean; includeUser?: boolean } = {},
): Record<string, unknown> {
  const input: unknown[] = [];

  // A translated system prompt opens `input` as a developer message, the way Codex sends one, not as
  // `instructions`: a Responses backend may leave `instructions` out of the prompt it caches (the
  // Codex backend does on newer models), and then no turn after the first ever reads from the cache.
  // Any Responses endpoint reads a leading developer message as the system prompt.
  if (request.instructions !== undefined && request.instructions.length > 0) {
    input.push({
      type: 'message',
      role: 'developer',
      content: renderCanonicalContentToOpenAIResponses([{ type: 'text', text: request.instructions }], 'developer'),
    });
  }

  for (const item of request.input) {
    if (item.type === 'message') {
      input.push({
        type: 'message',
        role: item.role,
        content: renderCanonicalContentToOpenAIResponses(item.content, item.role),
        ...(item.role === 'assistant' && item.phase ? { phase: item.phase } : {}),
      });
      continue;
    }
    if (item.type === 'function_call') {
      const id = responseFunctionCallId(item.id);
      input.push({
        type: 'function_call',
        id,
        call_id: id,
        name: item.name,
        arguments: stringifyToolArguments(item.arguments),
      });
      continue;
    }
    input.push({
      type: 'function_call_output',
      call_id: responseFunctionCallId(item.callId),
      output: typeof item.output === 'string' ? item.output : renderCanonicalContentToOpenAIResponses(item.output, 'user'),
    });
  }

  const body: Record<string, unknown> = {
    ...(request.model ? { model: request.model } : {}),
    input,
    stream: request.stream,
  };
  if (typeof request.maxOutputTokens === 'number') body.max_output_tokens = request.maxOutputTokens;
  if (request.reasoningEffort !== undefined) body.reasoning = { effort: request.reasoningEffort };
  if (typeof request.temperature === 'number') body.temperature = request.temperature;
  if (typeof request.topP === 'number') body.top_p = request.topP;
  if (request.stop !== undefined) body.stop = request.stop;
  const tools = renderCanonicalToolsToOpenAIResponses(request.tools);
  const toolChoice = renderCanonicalToolChoiceToOpenAIResponses(request.toolChoice);
  assignToolsAndToolChoice(body, tools, toolChoice, request.parallelToolCalls);
  const responseFormat = openAIResponseFormatForInput(request.responseFormat, input);
  if (responseFormat) body.text = { format: { type: responseFormat.type, ...(responseFormat.json_schema as object | undefined) } };
  if (options.includeMetadata !== false && request.metadata) body.metadata = request.metadata;
  if (options.includeUser !== false && request.user) body.user = request.user;
  if (request.promptCacheKey) body.prompt_cache_key = request.promptCacheKey;
  return body;
}

/** A cache marker `ttl` Anthropic accepts (`'5m' | '1h'`), or `undefined` for any other value. */
function validCacheTtl(value: unknown): CanonicalCacheControlTtl | undefined {
  return value === '5m' || value === '1h' ? value : undefined;
}

/**
 * A fresh marker each time, so a caller that changes one rendered marker changes no other. It carries `ttl`
 * only when valid and never any other field.
 */
function ephemeralCacheControl(ttl?: unknown): CanonicalCacheControl {
  const validTtl = validCacheTtl(ttl);
  return validTtl ? { type: 'ephemeral', ttl: validTtl } : { type: 'ephemeral' };
}

/** Reads a validated `ttl` (`'5m' | '1h'`) from a sparse index map without prototype lookups. */
function markerTtlAt(
  ttls: Record<number, CanonicalCacheControlTtl> | undefined,
  index: number,
): CanonicalCacheControlTtl | undefined {
  if (!ttls || !Object.hasOwn(ttls, index)) return undefined;
  return validCacheTtl(ttls[index]);
}

/** Reads the validated `ttl` of the last marked index in a section, for renderers that collapse a section to one marker. */
function lastMarkerTtl(
  indices: readonly number[] | undefined,
  ttls: Record<number, CanonicalCacheControlTtl> | undefined,
): CanonicalCacheControlTtl | undefined {
  if (!indices || indices.length === 0 || !ttls) return undefined;
  const lastIndex = indices.at(-1);
  return lastIndex !== undefined && Number.isInteger(lastIndex) ? markerTtlAt(ttls, lastIndex) : undefined;
}

/** Builds a Chat Completions text content part, attaching a fresh cache marker when `marked` is true. */
const chatTextPart = (
  text: string,
  marked: boolean,
  ttl?: CanonicalCacheControlTtl,
): Record<string, unknown> => (
  marked ? { type: 'text', text, cache_control: ephemeralCacheControl(ttl) } : { type: 'text', text }
);

/** Whether a Chat Completions message's content is parts one of which carries a `cache_control` marker. */
function hasCacheControlPart(content: unknown): content is unknown[] {
  return Array.isArray(content) && content.some((part) => (
    part !== null && typeof part === 'object' && 'cache_control' in (part as Record<string, unknown>)
  ));
}

/** Marks the last tool definition, the one marker that closes the whole tools section. */
function markLastToolCacheControl(
  tools: Array<Record<string, unknown>> | undefined,
  ttl?: CanonicalCacheControlTtl,
): void {
  const lastTool = tools?.at(-1);
  if (lastTool) lastTool.cache_control = ephemeralCacheControl(ttl);
}

/**
 * Marks either the exact declared tool indices or, when none are specified, the last tool definition. An
 * empty `toolIndices` marks nothing.
 */
function markToolsCacheControl(
  tools: Array<Record<string, unknown>> | undefined,
  toolIndices?: readonly number[],
  toolTtls?: Record<number, CanonicalCacheControlTtl>,
): void {
  if (!tools || tools.length === 0) return;
  if (toolIndices === undefined) {
    markLastToolCacheControl(tools);
    return;
  }
  for (const index of new Set(toolIndices)) {
    if (!Number.isInteger(index)) continue;
    const tool = tools[index];
    if (tool) tool.cache_control = ephemeralCacheControl(markerTtlAt(toolTtls, index));
  }
}

/** Renders the system prompt for Chat Completions, keeping exact marked block boundaries when declared. */
function renderSystemContentToOpenAIChat(
  instructions: string,
  breakpoints: CanonicalCacheBreakpoints | undefined,
): string | Array<Record<string, unknown>> {
  if (!breakpoints?.instructions) return instructions;
  if (breakpoints.instructionBlocks !== undefined && breakpoints.instructionBlocks.join('\n') === instructions) {
    const marked = new Set(breakpoints.instructionBlockIndices ?? []);
    const hasMarkable = breakpoints.instructionBlocks.some((text, index) => marked.has(index) && isMarkableText(text));
    if (!hasMarkable) return instructions;
    const parts: Array<Record<string, unknown>> = [];
    for (const [index, text] of breakpoints.instructionBlocks.entries()) {
      if (text.length > 0) {
        const isMarked = marked.has(index) && isMarkableText(text);
        parts.push(chatTextPart(text, isMarked, isMarked ? markerTtlAt(breakpoints.instructionBlockTtls, index) : undefined));
      }
    }
    return parts;
  }
  return isMarkableText(instructions)
    ? [chatTextPart(instructions, true, lastMarkerTtl(breakpoints.instructionBlockIndices, breakpoints.instructionBlockTtls))]
    : instructions;
}

/** Appends a follow-up assistant message's text into a grouped assistant tool-call message, keeping marked boundaries. */
function appendAssistantMessageParts(
  previous: Record<string, unknown>,
  content: CanonicalContentPart[],
  markedPartIndices: readonly number[] | undefined,
  markedPartTtls?: Record<number, CanonicalCacheControlTtl>,
): void {
  // Only a breakpoint splits a text message into marked parts, so any other message renders as before.
  const next = renderCanonicalContentToOpenAIChat(content, markedPartIndices, markedPartTtls, { textOnly: true });
  if (Array.isArray(next)) {
    if (hasCacheControlPart(previous.content)) {
      for (const part of next) previous.content.push(part);
      return;
    }
    const existingContent = typeof previous.content === 'string' ? previous.content : '';
    if (existingContent.length > 0 && next.length > 0 && typeof next[0]!.text === 'string') {
      next[0]!.text = `${existingContent}\n${next[0]!.text}`;
    }
    previous.content = next;
    return;
  }
  if (hasCacheControlPart(previous.content)) {
    // Already split into parts by an earlier breakpoint: append, so that marker stays where it was.
    if (next.length > 0) previous.content.push({ type: 'text', text: next });
    return;
  }
  const existingContent = typeof previous.content === 'string' ? previous.content : '';
  previous.content = existingContent.length > 0 && next.length > 0 ? `${existingContent}\n${next}` : existingContent || next;
}

/**
 * Closes a Chat Completions message with a cache breakpoint: plain text becomes one marked text part, and an
 * array of parts gets the marker on its last text part that holds more than whitespace, since Chat Completions
 * upstreams read it only on text. A message with no such text (empty, whitespace only, or only images) is left as
 * it is: a marker on empty or blank text is one Anthropic-backed upstreams reject, and so is one on `image_url`.
 */
function markChatMessageCacheControl(
  message: Record<string, unknown>,
  ttl?: CanonicalCacheControlTtl,
): void {
  if (typeof message.content === 'string') {
    if (isMarkableText(message.content)) {
      message.content = [chatTextPart(message.content, true, ttl)];
    }
    return;
  }
  if (!Array.isArray(message.content)) return;
  for (let index = message.content.length - 1; index >= 0; index -= 1) {
    const part: unknown = message.content[index];
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    const record = part as Record<string, unknown>;
    if (record.type === 'text' && isMarkableText(record.text)) {
      if (!Object.hasOwn(record, 'cache_control')) record.cache_control = ephemeralCacheControl(ttl);
      return;
    }
  }
}

/**
 * Below Anthropic's minimum cacheable prompt a breakpoint buys nothing, and a
 * cache write costs more than a plain read — so a synthesized breakpoint is
 * only worth placing on a prompt that is plausibly over it. Measured in
 * characters (~4 per token) against the 1024-token floor, with headroom.
 */
const MIN_SYNTHESIZED_CACHE_CHARS = 6_000;

/**
 * Breakpoints to render for an Anthropic seller. A request that carried its
 * own is reproduced verbatim — the client knows its prompt best. One that
 * carried none (every OpenAI-protocol client, which never declares them) gets
 * the standard pair: after the tools + system preamble, and after the last
 * turn, so the next turn reads back everything before its own input.
 */
function resolveCacheBreakpoints(request: CanonicalLlmRequest): CanonicalCacheBreakpoints {
  const declared = request.cacheBreakpoints;
  if (declared && (
    parseAnthropicCacheControl(declared.root) !== undefined
    || declared.instructions
    || declared.tools
    || declared.inputIndices.length > 0
  )) {
    return declared;
  }

  const instructionsLength = request.instructions?.length ?? 0;
  const inputLength = request.input.reduce((total, item) => (
    total + (item.type === 'function_call' ? 0 : textFromCanonicalContent(item.type === 'message' ? item.content : item.output).length)
  ), 0);
  if (instructionsLength + inputLength < MIN_SYNTHESIZED_CACHE_CHARS) {
    return { instructions: false, tools: false, inputIndices: [] };
  }

  return {
    // Tools sit before the system prompt in Anthropic's prefix order, so one
    // marker after the system prompt already covers both.
    instructions: instructionsLength > 0,
    tools: instructionsLength === 0 && (request.tools?.length ?? 0) > 0,
    inputIndices: request.input.length > 0 ? [request.input.length - 1] : [],
  };
}

export function renderCanonicalRequestToAnthropicMessagesBody(request: CanonicalLlmRequest): Record<string, unknown> {
  const messages: Array<{ role: 'user' | 'assistant'; content: unknown[] }> = [];
  const breakpoints = resolveCacheBreakpoints(request);

  const appendBlock = (role: 'user' | 'assistant', block: Record<string, unknown>): void => {
    const previous = messages[messages.length - 1];
    if (previous?.role === role) {
      previous.content.push(block);
      return;
    }
    messages.push({ role, content: [block] });
  };

  const markLastBlock = (ttl?: CanonicalCacheControlTtl): void => {
    const lastMessage = messages[messages.length - 1];
    const lastBlock = lastMessage?.content[lastMessage.content.length - 1];
    if (lastBlock && typeof lastBlock === 'object') {
      (lastBlock as Record<string, unknown>).cache_control = ephemeralCacheControl(ttl);
    }
  };

  for (const [index, item] of request.input.entries()) {
    if (item.type === 'message') {
      for (const part of renderCanonicalContentToAnthropic(item.content)) appendBlock(item.role, part);
    } else if (item.type === 'function_call') {
      appendBlock('assistant', {
        type: 'tool_use',
        id: item.id,
        name: item.name,
        input: parseToolArguments(item.arguments),
      });
    } else {
      appendBlock('user', {
        type: 'tool_result',
        tool_use_id: item.callId,
        content: typeof item.output === 'string' ? item.output : renderCanonicalContentToAnthropic(item.output),
      });
    }
    if (breakpoints.inputIndices.includes(index)) {
      const partIndices = breakpoints.inputPartIndices && Object.hasOwn(breakpoints.inputPartIndices, index)
        ? breakpoints.inputPartIndices[index]
        : undefined;
      const partTtls = breakpoints.inputPartTtls && Object.hasOwn(breakpoints.inputPartTtls, index)
        ? breakpoints.inputPartTtls[index]
        : undefined;
      const ttl = partIndices !== undefined
        ? lastMarkerTtl(partIndices, partTtls)
        : markerTtlAt(breakpoints.inputTtls, index);
      markLastBlock(ttl);
    }
  }

  const body: Record<string, unknown> = {
    ...(request.model ? { model: request.model } : {}),
    messages,
    stream: request.stream,
  };
  const rootMarker = parseAnthropicCacheControl(breakpoints.root);
  if (rootMarker) body.cache_control = rootMarker;
  if (request.instructions !== undefined) {
    body.system = breakpoints.instructions
      ? [{
        type: 'text',
        text: request.instructions,
        cache_control: ephemeralCacheControl(lastMarkerTtl(breakpoints.instructionBlockIndices, breakpoints.instructionBlockTtls)),
      }]
      : request.instructions;
  }
  body.max_tokens = typeof request.maxOutputTokens === 'number'
    ? request.maxOutputTokens
    : DEFAULT_ANTHROPIC_MAX_TOKENS;
  if (request.reasoningEffort !== undefined) Object.assign(body, anthropicReasoningEffortFields(request.reasoningEffort));
  const format = request.responseFormat?.json_schema as Record<string, unknown> | undefined;
  // Messages always enforces its format, which a client that says `strict: false` did not ask for.
  const schema = format?.strict === false ? undefined : format?.schema;
  const outputUnions = strictSchemaUnions(schema);
  const strictToolIndices = new Set<number>();
  let totalUnions = outputUnions ?? 0;
  for (const [index, tool] of (request.tools ?? []).entries()) {
    if (!tool.strict) continue;
    const toolUnions = strictSchemaUnions(tool.parameters);
    if (toolUnions === null) continue;
    strictToolIndices.add(index);
    totalUnions += toolUnions;
  }
  // Messages refuses a request with more than 20 strict tools (its output format is not one), or 16 unions in all its strict schemas.
  const enforce = strictToolIndices.size <= 20 && totalUnions <= 16;
  // It has no JSON mode without a schema, and takes no output format after a prefilled answer.
  if (enforce && outputUnions !== null && messages.at(-1)?.role !== 'assistant') {
    body.output_config = { ...(body.output_config as object | undefined), format: { type: 'json_schema', schema } };
  }
  if (typeof request.temperature === 'number') body.temperature = request.temperature;
  if (typeof request.topP === 'number') body.top_p = request.topP;
  if (request.stop !== undefined) body.stop_sequences = Array.isArray(request.stop) ? request.stop : [request.stop];
  const tools = renderCanonicalToolsToAnthropic(request.tools, enforce ? strictToolIndices : undefined);
  if (breakpoints.tools) {
    markLastToolCacheControl(tools, lastMarkerTtl(breakpoints.toolIndices, breakpoints.toolTtls));
  }
  const toolChoice = renderCanonicalToolChoiceToAnthropic(request.toolChoice, request.parallelToolCalls);
  assignToolsAndToolChoice(body, tools, toolChoice);
  if (request.metadata || request.user) {
    body.metadata = {
      ...(request.metadata ?? {}),
      ...(request.user ? { user_id: request.user } : {}),
    };
  }
  return body;
}

export function normalizeAnthropicMessagesRequestBody(body: Record<string, unknown>): CanonicalLlmRequest {
  const request: CanonicalLlmRequest = {
    model: modelFromBody(body),
    stream: body.stream === true,
    input: [],
  };

  const inputBreakpoints: InputBreakpointCollector = { indices: [], itemTtls: {}, partIndices: {}, partTtls: {} };
  const breakpoints: CanonicalCacheBreakpoints = { instructions: false, tools: false, inputIndices: inputBreakpoints.indices };

  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const rawMessage of messages) {
    if (!rawMessage || typeof rawMessage !== 'object') continue;
    const message = rawMessage as Record<string, unknown>;
    const role = message.role === 'assistant' ? 'assistant' : 'user';

    if (Array.isArray(message.content)) {
      appendAnthropicContentBlocks(request.input, role, message.content, request.model, inputBreakpoints);
      continue;
    }

    const text = toStringContent(message.content);
    if (text.length > 0) {
      request.input.push({ type: 'message', role, content: [{ type: 'text', text }] });
    }
  }

  const rootCacheControl = anthropicCacheControlOf(body);
  if (rootCacheControl) breakpoints.root = rootCacheControl;
  const instructions = body.system !== undefined ? toStringContent(body.system) : '';
  if (instructions.length > 0) request.instructions = instructions;
  const systemBlocks = normalizeAnthropicSystemBlocks(body.system);
  if (systemBlocks && systemBlocks.markedIndices.length > 0) {
    breakpoints.instructions = true;
    breakpoints.instructionBlocks = systemBlocks.blocks;
    breakpoints.instructionBlockIndices = systemBlocks.markedIndices;
    if (systemBlocks.ttls) breakpoints.instructionBlockTtls = systemBlocks.ttls;
  }
  const { tools, markedToolIndices, toolTtls } = normalizeAnthropicTools(body.tools);
  if (tools) request.tools = tools;
  if (markedToolIndices.length > 0) {
    breakpoints.tools = true;
    breakpoints.toolIndices = markedToolIndices;
    if (toolTtls) breakpoints.toolTtls = toolTtls;
  }
  if (Object.keys(inputBreakpoints.itemTtls).length > 0) breakpoints.inputTtls = inputBreakpoints.itemTtls;
  if (Object.keys(inputBreakpoints.partIndices).length > 0) breakpoints.inputPartIndices = inputBreakpoints.partIndices;
  if (Object.keys(inputBreakpoints.partTtls).length > 0) breakpoints.inputPartTtls = inputBreakpoints.partTtls;
  if (breakpoints.root || breakpoints.instructions || breakpoints.tools || breakpoints.inputIndices.length > 0) {
    request.cacheBreakpoints = breakpoints;
  }
  if (typeof body.max_tokens === 'number') request.maxOutputTokens = body.max_tokens;
  const reasoningEffort = reasoningEffortFromAnthropic(body);
  if (reasoningEffort !== undefined) request.reasoningEffort = reasoningEffort;
  if (typeof body.temperature === 'number') request.temperature = body.temperature;
  if (typeof body.top_p === 'number') request.topP = body.top_p;
  if (Array.isArray(body.stop_sequences)) request.stop = body.stop_sequences as string[];
  const toolChoice = normalizeAnthropicToolChoice(body.tool_choice);
  if (toolChoice !== undefined) request.toolChoice = toolChoice;
  if ((body.tool_choice as Record<string, unknown> | null | undefined)?.disable_parallel_tool_use === true) request.parallelToolCalls = false;
  const schema = (body.output_config as { format?: { schema?: Record<string, unknown> } | null } | null | undefined)?.format?.schema;
  // OpenAI requires a name and an object at the root.
  if (schema?.type === 'object') request.responseFormat = { type: 'json_schema', json_schema: { name: 'response', schema, strict: fitsStrict(schema) } };
  if (body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)) {
    const metadata = body.metadata as Record<string, unknown>;
    request.metadata = metadata;
    if (typeof metadata.user_id === 'string') request.user = metadata.user_id;
  }
  if (request.user === undefined && typeof body.user === 'string') request.user = body.user;
  if (request.user !== undefined) request.promptCacheKey = request.user;
  return request;
}

export function normalizeOpenAIChatRequestBody(body: Record<string, unknown>): CanonicalLlmRequest {
  const request: CanonicalLlmRequest = {
    model: typeof body.model === 'string' && body.model.trim().length > 0 ? body.model.trim() : null,
    stream: body.stream === true,
    input: [],
  };

  const instructionMessages: InstructionMessage[] = [];
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue;
    const msg = raw as Record<string, unknown>;
    const role = typeof msg.role === 'string' ? msg.role : '';

    if (isInstructionRole(role)) {
      instructionMessages.push({ itemsBefore: request.input.length, content: canonicalContentFromOpenAI(msg.content, 'chat') });
      continue;
    }

    if (role === 'tool') {
      const callId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : '';
      request.input.push({
        type: 'function_call_output',
        callId,
        output: textFromContent(msg.content),
      });
      continue;
    }

    if (role === 'assistant' && Array.isArray(msg.tool_calls)) {
      const text = textFromContent(msg.content);
      if (text.length > 0) request.input.push({ type: 'message', role: 'assistant', content: [{ type: 'text', text }] });
      for (const [index, rawToolCall] of (msg.tool_calls as unknown[]).entries()) {
        if (!rawToolCall || typeof rawToolCall !== 'object') continue;
        const toolCall = rawToolCall as Record<string, unknown>;
        const fn = toolCall.function && typeof toolCall.function === 'object'
          ? toolCall.function as Record<string, unknown>
          : {};
        request.input.push({
          type: 'function_call',
          id: typeof toolCall.id === 'string' && toolCall.id.length > 0 ? toolCall.id : `call_${index + 1}`,
          name: typeof fn.name === 'string' ? fn.name : '',
          arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        });
      }
      continue;
    }

    if (role === 'user' || role === 'assistant') {
      request.input.push({ type: 'message', role, content: canonicalContentFromOpenAI(msg.content, 'chat') });
    }
  }
  placeInstructionMessages(request, instructionMessages);

  // OpenAI replaced `max_tokens` with `max_completion_tokens`; when a client sends both, the newer field wins.
  if (typeof body.max_completion_tokens === 'number') request.maxOutputTokens = body.max_completion_tokens;
  else if (typeof body.max_tokens === 'number') request.maxOutputTokens = body.max_tokens;
  if (typeof body.reasoning_effort === 'string' && body.reasoning_effort.length > 0) {
    request.reasoningEffort = body.reasoning_effort;
  }
  if (typeof body.temperature === 'number') request.temperature = body.temperature;
  if (typeof body.top_p === 'number') request.topP = body.top_p;
  if (typeof body.stop === 'string' || Array.isArray(body.stop)) request.stop = body.stop as string | string[];
  if (Array.isArray(body.tools)) request.tools = normalizeChatTools(body.tools);
  const toolChoice = normalizeChatToolChoice(body.tool_choice);
  if (toolChoice !== undefined) request.toolChoice = toolChoice;
  if (body.parallel_tool_calls === false) request.parallelToolCalls = false;
  const format = jsonOutputFormat(body.response_format);
  if (format) request.responseFormat = format;
  if (body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)) {
    request.metadata = body.metadata as Record<string, unknown>;
  }
  if (typeof body.user === 'string') request.user = body.user;
  if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.length > 0) {
    request.promptCacheKey = body.prompt_cache_key;
  }
  return request;
}

export function normalizeOpenAIResponsesRequestBody(body: Record<string, unknown>): CanonicalLlmRequest {
  const request: CanonicalLlmRequest = {
    model: typeof body.model === 'string' && body.model.trim().length > 0 ? body.model.trim() : null,
    stream: body.stream === true,
    input: [],
  };
  if (typeof body.instructions === 'string') appendInstructions(request, body.instructions);
  // Before the input: an earlier call to a namespaced function takes the name its tool has here.
  const { tools, toolChoice, clientToolNames = [], onlyToolsAllowed } = normalizeResponsesToolUse(body);
  if (tools) request.tools = tools;
  request.clientToolNames = clientToolNames;
  if (onlyToolsAllowed) request.onlyToolsAllowed = true;
  if (toolChoice !== undefined) request.toolChoice = toolChoice;
  request.goneTools = new Map();
  const forcedName = typeof toolChoice === 'object' && toolChoice.type === 'function' ? [toolChoice.name] : [];
  const calledToolName = createCalledToolNamer(request.tools, [...clientToolNames, ...forcedName], request.goneTools);

  const instructionMessages: InstructionMessage[] = [];
  const input = body.input;
  if (typeof input === 'string') {
    request.input.push({ type: 'message', role: 'user', content: [{ type: 'text', text: input }] });
  } else if (Array.isArray(input)) {
    // A Responses client sends a reasoning item back before the message and calls it led to. When the
    // requested model wrote it, its text rides on that assistant output; reasoning nothing follows is dropped.
    const reasoning = pendingReasoning();
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      const msg = item as Record<string, unknown>;
      const type = typeof msg.type === 'string' ? msg.type : '';

      if (type === 'reasoning') {
        reasoning.add(responsesReasoningTextFor(msg, request.model));
        continue;
      }
      // Any other item without a role (a tool output, a built-in tool call) ends the reasoning's turn.
      if (type !== 'function_call' && typeof msg.role !== 'string') reasoning.take();

      if (type === 'function_call_output') {
        request.input.push({
          type: 'function_call_output',
          callId: typeof msg.call_id === 'string' ? msg.call_id : '',
          output: toolResultOutput(canonicalContentFromOpenAI(msg.output, 'responses')),
        });
        continue;
      }

      if (type === 'function_call') {
        request.input.push({
          type: 'function_call',
          id: typeof msg.call_id === 'string' && msg.call_id.length > 0
            ? msg.call_id : (typeof msg.id === 'string' ? msg.id : ''),
          name: calledToolName(msg),
          arguments: typeof msg.arguments === 'string' ? msg.arguments : JSON.stringify(msg.arguments ?? {}),
          ...reasoning.take(),
        });
        continue;
      }

      // Codex interleaves reasoning/local_shell_call items with messages. They
      // have no role, and turning them into empty messages would separate a
      // function_call from its output.
      if (type !== 'message' && typeof msg.role !== 'string') continue;

      if (isInstructionRole(msg.role)) {
        reasoning.take();
        instructionMessages.push({ itemsBefore: request.input.length, content: canonicalContentFromOpenAI(msg.content, 'responses') });
        continue;
      }

      const role = msg.role === 'assistant' ? 'assistant' : 'user';
      const content = canonicalContentFromOpenAI(msg.content, 'responses');
      // Non-message items (reasoning, web_search_call, ...) carry no renderable
      // text — dropping them avoids injecting empty user messages mid-history.
      // A user turn holding only an image is a message too.
      if (type !== 'message' && !content.some((part) => (
        part.type === 'text' ? part.text.length > 0 : role === 'user' && carriesContent(part)
      ))) continue;
      const phase = role === 'assistant' ? normalizeResponseMessagePhase(msg.phase) : undefined;
      const turnReasoning = reasoning.take();
      request.input.push({ type: 'message', role, content, ...(phase ? { phase } : {}), ...(role === 'assistant' ? turnReasoning : {}) });
    }
  }
  placeInstructionMessages(request, instructionMessages);

  if (typeof body.max_output_tokens === 'number') request.maxOutputTokens = body.max_output_tokens;
  if (body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning)) {
    const effort = (body.reasoning as Record<string, unknown>).effort;
    if (typeof effort === 'string' && effort.length > 0) {
      request.reasoningEffort = effort;
    }
  }
  if (typeof body.temperature === 'number') request.temperature = body.temperature;
  if (typeof body.top_p === 'number') request.topP = body.top_p;
  if (typeof body.stop === 'string' || Array.isArray(body.stop)) request.stop = body.stop as string | string[];
  if (body.parallel_tool_calls === false) request.parallelToolCalls = false;
  const format = jsonOutputFormat((body.text as Record<string, unknown> | null | undefined)?.format);
  if (format) request.responseFormat = format;
  if (body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)) {
    request.metadata = body.metadata as Record<string, unknown>;
  }
  if (typeof body.user === 'string') request.user = body.user;
  if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.length > 0) {
    request.promptCacheKey = body.prompt_cache_key;
  }
  return request;
}

export function normalizeOpenAIChatResponseBody(
  body: Record<string, unknown>,
  fallbacks: { id: string; model: string; requestedModel?: string | null },
): CanonicalLlmResponse {
  const id = typeof body.id === 'string' && body.id.length > 0 ? body.id : fallbacks.id;
  const model = typeof body.model === 'string' && body.model.length > 0 ? body.model : fallbacks.model;
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const firstChoice = choices[0] && typeof choices[0] === 'object'
    ? choices[0] as Record<string, unknown>
    : {};
  const message = firstChoice.message && typeof firstChoice.message === 'object'
    ? firstChoice.message as Record<string, unknown>
    : {};

  const reasoning = chatReasoningText(message);
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const thinkCloser = createLeakedThinkCloserFilter();
  const refusal = typeof message.refusal === 'string' ? message.refusal : '';
  // A refusal is the model's answer: it is carried as text, as a streamed one is.
  const text = thinkCloser.push(toStringContent(message.content), carriesChatReasoning(message))
    + thinkCloser.flush(toolCalls.length > 0 || refusal.length > 0) + refusal;
  const output: CanonicalOutputItem[] = [];
  if (text.length > 0) {
    output.push({ type: 'text', text, phase: toolCalls.length > 0 ? 'commentary' : undefined });
  }
  for (const [index, rawToolCall] of toolCalls.entries()) {
    if (!rawToolCall || typeof rawToolCall !== 'object') continue;
    const toolCall = rawToolCall as Record<string, unknown>;
    const fn = toolCall.function && typeof toolCall.function === 'object'
      ? toolCall.function as Record<string, unknown>
      : {};
    output.push({
      type: 'function_call',
      id: typeof toolCall.id === 'string' && toolCall.id.length > 0 ? toolCall.id : `call_${index + 1}`,
      name: typeof fn.name === 'string' ? fn.name : '',
      arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    });
  }

  const usage = extractReportedUsage(body, 'openai-chat-completions');
  const stopReason = typeof firstChoice.finish_reason === 'string' ? firstChoice.finish_reason : null;
  return {
    id,
    model,
    output,
    stopReason,
    endTurn: responsesEndTurn(output.filter((item) => item.type === 'function_call').length),
    ...(hasReasoningText(reasoning) ? { reasoning, reasoningModel: fallbacks.requestedModel || model } : {}),
    usage,
  };
}

export function normalizeOpenAIResponsesResponseBody(
  body: Record<string, unknown>,
  fallbacks: { id: string; model: string },
): CanonicalLlmResponse {
  const id = typeof body.id === 'string' && body.id.length > 0 ? body.id : fallbacks.id;
  const model = typeof body.model === 'string' && body.model.length > 0 ? body.model : fallbacks.model;
  const output: CanonicalOutputItem[] = [];

  const items = Array.isArray(body.output) ? body.output : [];
  for (const itemRaw of items) {
    if (!itemRaw || typeof itemRaw !== 'object') continue;
    const item = itemRaw as Record<string, unknown>;
    if (item.type === 'message') {
      const text = textFromResponsesContent(item.content);
      const phase = normalizeResponseMessagePhase(item.phase);
      if (text.length > 0) output.push({ type: 'text', text, ...(phase ? { phase } : {}) });
      continue;
    }
    if (item.type === 'function_call') {
      const idValue = typeof item.call_id === 'string' && item.call_id.length > 0
        ? item.call_id
        : (typeof item.id === 'string' ? item.id : '');
      output.push({
        type: 'function_call',
        id: chatFunctionCallId(idValue),
        name: typeof item.name === 'string' ? item.name : '',
        arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
      });
    }
  }

  const usage = extractReportedUsage(body, 'openai-responses');
  const stopReason = openAIResponsesStopReason(body, output.some((item) => item.type === 'function_call'));
  return { id, model, output, stopReason, ...(body.status === 'incomplete' ? { incomplete: true } : {}), usage };
}

export function normalizeAnthropicMessagesResponseBody(
  body: Record<string, unknown>,
  fallbacks: { id: string; model: string; requestedModel?: string | null },
): CanonicalLlmResponse {
  const id = typeof body.id === 'string' && body.id.length > 0 ? body.id : fallbacks.id;
  const model = typeof body.model === 'string' && body.model.length > 0 ? body.model : fallbacks.model;
  const output: CanonicalOutputItem[] = [];
  const thoughts: string[] = [];
  let answerStarted = false;

  const content = Array.isArray(body.content) ? body.content : [];
  for (const blockRaw of content) {
    if (!blockRaw || typeof blockRaw !== 'object') continue;
    const block = blockRaw as Record<string, unknown>;
    // A `redacted_thinking` block is opaque by design: there is nothing in it to translate.
    if (block.type === 'thinking') {
      // Thoughts after the answer began are dropped, as a stream drops them, never moved ahead of it.
      if (!answerStarted && typeof block.thinking === 'string' && hasReasoningText(block.thinking)) thoughts.push(block.thinking);
      continue;
    }
    if (block.type === 'text') {
      const text = typeof block.text === 'string' ? block.text : '';
      if (text.length > 0) answerStarted = true;
      // Kept even when empty: an answer cut at a limit can be cut in an empty block. Renderers leave out empty text.
      output.push({ type: 'text', text });
      continue;
    }
    if (block.type === 'tool_use') {
      answerStarted = true;
      output.push({
        type: 'function_call',
        id: typeof block.id === 'string' ? block.id : '',
        name: typeof block.name === 'string' ? block.name : '',
        arguments: block.input && typeof block.input === 'object' && !Array.isArray(block.input)
          ? block.input as Record<string, unknown>
          : {},
      });
    }
  }

  const usage = extractReportedUsage(body, 'anthropic-messages');
  const stopReason = anthropicStopReasonToCanonical(body.stop_reason);
  const reasoning = thoughts.join('\n');
  return {
    id,
    model,
    output,
    stopReason,
    ...(reasoning.length > 0 ? { reasoning, reasoningModel: fallbacks.requestedModel || model } : {}),
    usage,
  };
}

export function renderCanonicalResponseToOpenAIChatBody(response: CanonicalLlmResponse): Record<string, unknown> {
  const text = response.output
    .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
    .map((item) => item.text)
    .join('');
  const toolCalls = response.output
    .filter((item): item is Extract<CanonicalOutputItem, { type: 'function_call' }> => item.type === 'function_call')
    .map((item) => ({
      id: chatFunctionCallId(item.id),
      type: 'function',
      function: { name: item.name, arguments: stringifyToolArguments(item.arguments) },
    }));

  return {
    id: response.id,
    object: 'chat.completion',
    model: response.model,
    created: Math.floor(Date.now() / 1000),
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: text.length > 0 ? text : null,
        ...(response.reasoning ? { reasoning_content: response.reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: openAIChatFinishReason(response.stopReason, response.incomplete === true, toolCalls.length > 0),
    }],
    usage: openAIChatUsage(response.usage),
  };
}

/** How a Responses client named the tool behind a seller's call: with its `namespace` when it has one. */
export function responsesToolNameFields(
  name: string,
  namespacedTools: ReadonlyMap<string, NamespacedTool> | undefined,
): { name: string; namespace?: string } {
  const origin = namespacedTools?.get(name);
  return origin?.namespace ? origin : { name: origin?.name ?? name };
}

export function renderCanonicalResponseToOpenAIResponsesBody(
  response: CanonicalLlmResponse,
  namespacedTools?: ReadonlyMap<string, NamespacedTool>,
): Record<string, unknown> {
  const output: unknown[] = [];
  const textItems = response.output
    .filter((item): item is Extract<CanonicalOutputItem, { type: 'text' }> => item.type === 'text');
  const text = textItems.map((item) => item.text).join('');
  const phase = textItems.find((item) => item.phase)?.phase;
  const ending = openAIResponsesEnding(response.stopReason);
  // The item the answer was writing when it ended.
  const last = response.output.at(-1);

  if (response.reasoning) {
    output.push(openAIResponsesReasoningItem(response.id, response.reasoning, response.reasoningModel ?? response.model));
  }

  if (text.length > 0) {
    output.push({
      type: 'message',
      id: openAIResponsesMessageId(response.id),
      role: 'assistant',
      status: openAIResponsesItemStatus(ending, last?.type === 'text'),
      content: [{ type: 'output_text', text, annotations: [] }],
      ...(phase ? { phase } : {}),
    });
  }

  for (const item of response.output) {
    if (item.type !== 'function_call') continue;
    output.push({
      type: 'function_call',
      id: openAIResponsesFunctionCallId(item.id),
      call_id: item.id,
      ...responsesToolNameFields(item.name, namespacedTools),
      arguments: stringifyToolArguments(item.arguments),
      status: openAIResponsesItemStatus(ending, item === last, item.arguments),
    });
  }

  return {
    id: response.id,
    object: 'response',
    model: response.model,
    ...ending,
    created_at: Math.floor(Date.now() / 1000),
    output,
    output_text: text,
    ...(response.endTurn !== undefined ? { end_turn: response.endTurn } : {}),
    usage: openAIResponsesUsage(response.usage),
  };
}

export function renderCanonicalResponseToAnthropicMessagesBody(response: CanonicalLlmResponse, unnamedToolName = 'tool'): Record<string, unknown> {
  const content: Record<string, unknown>[] = [];
  if (response.reasoning) {
    const signature = adapterThinkingSignature(response.reasoningModel ?? response.model, response.id);
    content.push({ type: 'thinking', thinking: response.reasoning, signature });
  }
  for (const item of response.output) {
    if (item.type === 'text') {
      content.push({ type: 'text', text: item.text });
      continue;
    }
    content.push({
      type: 'tool_use',
      id: item.id,
      name: item.name || unnamedToolName,
      input: parseToolArguments(item.arguments),
    });
  }

  return {
    id: response.id,
    type: 'message',
    role: 'assistant',
    model: response.model,
    content,
    stop_reason: mapFinishReasonToAnthropicStopReason(response.stopReason),
    stop_sequence: null,
    usage: anthropicUsage(response.usage),
  };
}

function openAIChatUsage(usage: ReportedUsage): Record<string, unknown> {
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    ...(usage.cachedInputTokens > 0
      ? { prompt_tokens_details: { cached_tokens: usage.cachedInputTokens } }
      : {}),
    ...reasoningUsageFields(usage, 'openai-chat-completions'),
  };
}

function anthropicUsage(usage: ReportedUsage): Record<string, unknown> {
  return {
    input_tokens: usage.freshInputTokens,
    output_tokens: usage.outputTokens,
    ...(usage.cachedInputTokens > 0 ? { cache_read_input_tokens: usage.cachedInputTokens } : {}),
    ...reasoningUsageFields(usage, 'anthropic-messages'),
  };
}

function stringifyToolArguments(args: Record<string, unknown> | string): string {
  return typeof args === 'string' ? args : JSON.stringify(args);
}

function parseToolArguments(args: Record<string, unknown> | string): Record<string, unknown> {
  if (typeof args !== 'string') return args;
  const parsed = parseJsonSafe(args);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return { raw: args };
}

function modelFromBody(body: Record<string, unknown>): string | null {
  return typeof body.model === 'string' && body.model.trim().length > 0 ? body.model.trim() : null;
}

function isInstructionRole(role: unknown): boolean {
  return role === 'system' || role === 'developer';
}

/** An instruction sent as a message, with the number of conversation items sent before it. */
interface InstructionMessage {
  itemsBefore: number;
  content: CanonicalContentPart[];
}

/**
 * Both OpenAI protocols can send instructions as messages, anywhere among the
 * turns. The hub joins them, in the order sent, at the head of the request: the
 * one place every target can hold them, since Anthropic's `system` has no
 * position among the turns. One added mid-session changes that head, which
 * costs one prompt-cache miss.
 *
 * Instructions that end the request after an assistant turn, or make up all of
 * it, are what the model answers, so they stay at the end as user turns. An
 * empty message is no turn to answer.
 */
function placeInstructionMessages(request: CanonicalLlmRequest, messages: InstructionMessage[]): void {
  if (messages.length === 0) return;
  let end = request.input.length;
  while (end > 0 && isEmptyMessage(request.input[end - 1])) end -= 1;
  const last = request.input[end - 1];
  const answerable = last?.type === 'function_call_output' || (last?.type === 'message' && last.role === 'user');
  if (end < request.input.length && messages.some((m) => m.itemsBefore >= end && m.content.some(carriesContent))) {
    request.input.length = end;
  }
  for (const { itemsBefore, content } of messages) {
    if (itemsBefore < end || answerable) {
      appendInstructions(request, textFromCanonicalContent(content));
      continue;
    }
    const turn = content.filter(carriesContent);
    if (turn.length > 0) request.input.push({ type: 'message', role: 'user', content: turn });
  }
}

function isEmptyMessage(item: CanonicalInputItem | undefined): boolean {
  return item?.type === 'message' && !item.content.some(carriesContent);
}

/** Blank text and an image without a source carry nothing. */
function carriesContent(part: CanonicalContentPart): boolean {
  return part.type === 'text' ? part.text.trim().length > 0 : imageUrlFromCanonicalPart(part) !== undefined;
}

function appendInstructions(request: CanonicalLlmRequest, text: string): void {
  if (text.trim().length === 0) return;
  request.instructions = request.instructions !== undefined ? `${request.instructions}\n\n${text}` : text;
}

function normalizeResponseMessagePhase(value: unknown): CanonicalResponseMessagePhase | undefined {
  return value === 'commentary' || value === 'final_answer' ? value : undefined;
}

/** Chat Completions holds one reasoning per assistant message; reasoning for items grouped into it joins. */
function addReasoningContent(message: Record<string, unknown>, reasoning: string | undefined): void {
  if (!reasoning) return;
  const existing = typeof message.reasoning_content === 'string' ? message.reasoning_content : '';
  message.reasoning_content = existing.length > 0 ? `${existing}\n${reasoning}` : reasoning;
}

function isAssistantMessage(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object'
    && (value as Record<string, unknown>).role === 'assistant';
}

function isAssistantMessageWithToolCalls(value: unknown): value is Record<string, unknown> {
  return isAssistantMessage(value) && Array.isArray(value.tool_calls);
}

function textFromCanonicalContent(content: string | CanonicalContentPart[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((part): part is Extract<CanonicalContentPart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .filter((text) => text.length > 0)
    .join('\n');
}

/**
 * Renders message content for Chat Completions: a string when nothing needs parts, otherwise content parts
 * that keep marked text boundaries. With `textOnly`, images are left out and only a marked text part makes
 * parts, for text appended to a message that already exists.
 */
function renderCanonicalContentToOpenAIChat(
  content: CanonicalContentPart[],
  markedPartIndices?: readonly number[],
  markedPartTtls?: Record<number, CanonicalCacheControlTtl>,
  options: { textOnly?: boolean } = {},
): string | Array<Record<string, unknown>> {
  const textOnly = options.textOnly === true;
  const marked = markedPartIndices !== undefined ? new Set(markedPartIndices) : undefined;
  const hasMarkableText = marked !== undefined && content.some((part, index) => (
    part.type === 'text' && marked.has(index) && isMarkableText(part.text)
  ));
  if (!hasMarkableText && (textOnly || !content.some((part) => part.type === 'image'))) {
    return textFromCanonicalContent(content);
  }
  const rendered: Array<Record<string, unknown>> = [];
  for (const [index, part] of content.entries()) {
    if (part.type === 'text') {
      if (part.text.length > 0) {
        const isMarked = hasMarkableText && marked!.has(index) && isMarkableText(part.text);
        rendered.push(chatTextPart(part.text, isMarked, isMarked ? markerTtlAt(markedPartTtls, index) : undefined));
      }
      continue;
    }
    if (textOnly) continue;
    const url = imageUrlFromCanonicalPart(part);
    // Not `original`: sellers that check against older OpenAI types refuse the whole request for it.
    const detail = ['auto', 'low', 'high'].find((word) => word === part.detail);
    if (url) rendered.push({ type: 'image_url', image_url: { url, ...(detail ? { detail } : {}) } });
  }
  return rendered;
}

function renderCanonicalContentToOpenAIResponses(content: CanonicalContentPart[], role: 'user' | 'assistant' | 'developer'): unknown[] {
  const textType = role === 'assistant' ? 'output_text' : 'input_text';
  const rendered: unknown[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text.length > 0) rendered.push({ type: textType, text: part.text });
      continue;
    }
    const url = imageUrlFromCanonicalPart(part);
    const detail = ['auto', 'low', 'high', 'original'].find((word) => word === part.detail);
    if (url) rendered.push({ type: 'input_image', image_url: url, ...(detail ? { detail } : {}) });
  }
  return rendered;
}

function renderCanonicalContentToAnthropic(content: CanonicalContentPart[]): Array<Record<string, unknown>> {
  const rendered: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text.length > 0) rendered.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.data && part.mediaType) {
      rendered.push({ type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } });
      continue;
    }
    if (part.url) rendered.push({ type: 'image', source: { type: 'url', url: part.url } });
  }
  return rendered;
}

function imageUrlFromCanonicalPart(part: Extract<CanonicalContentPart, { type: 'image' }>): string | undefined {
  if (part.url) return part.url;
  if (part.data && part.mediaType) return `data:${part.mediaType};base64,${part.data}`;
  return undefined;
}

/** Only Chat Completions has `image_url` parts, which nest the URL and detail in an object. */
function canonicalContentFromOpenAI(content: unknown, source: 'chat' | 'responses'): CanonicalContentPart[] {
  const value = source === 'chat' && !Array.isArray(content) ? textFromContent(content) : content;
  if (typeof value === 'string') return value.length > 0 ? [{ type: 'text', text: value }] : [];
  if (!Array.isArray(value)) return [];
  return value.flatMap((part): CanonicalContentPart[] => {
    if (!part || typeof part !== 'object') return [];
    const block = part as Record<string, unknown>;
    if (typeof block.text === 'string') return [{ type: 'text', text: block.text }];
    if (block.type === 'input_image' && typeof block.image_url === 'string') return [canonicalImageFromUrl(block.image_url, block.detail)];
    if (source === 'chat' && block.type === 'image_url' && block.image_url && typeof block.image_url === 'object') {
      const { url, detail } = block.image_url as Record<string, unknown>;
      return typeof url === 'string' ? [canonicalImageFromUrl(url, detail)] : [];
    }
    return [];
  });
}

function canonicalImageFromUrl(url: string, detail: unknown): CanonicalContentPart {
  const data = url.match(/^data:([^;,]+);base64,(.*)$/);
  return {
    type: 'image',
    ...(data ? { mediaType: data[1], data: data[2] } : { url }),
    ...(typeof detail === 'string' ? { detail } : {}),
  };
}

/** The ordered parts of an Anthropic `tool_result`: its text and images. */
function canonicalContentFromAnthropicToolResult(content: unknown): CanonicalContentPart[] {
  return (Array.isArray(content) ? content : [content]).map((part: unknown): CanonicalContentPart => {
    const { type, source } = Object(part) as Record<string, unknown>;
    const image = type === 'image' ? canonicalImageFromAnthropicSource(source) : undefined;
    return image ?? { type: 'text', text: toStringContent(part) };
  });
}

function toolResultOutput(content: CanonicalContentPart[]): string | CanonicalContentPart[] {
  return content.some((part) => part.type === 'image' && carriesContent(part)) ? content : textFromCanonicalContent(content);
}

function canonicalImageFromAnthropicSource(source: unknown): CanonicalContentPart | undefined {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const src = source as Record<string, unknown>;
  if (src.type === 'base64' && typeof src.media_type === 'string' && typeof src.data === 'string') {
    return { type: 'image', mediaType: src.media_type, data: src.data };
  }
  if (src.type === 'url' && typeof src.url === 'string') return { type: 'image', url: src.url };
  return undefined;
}

function textFromContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    return value
      .filter((part): part is Record<string, unknown> => Boolean(part) && typeof part === 'object')
      .map((part) => {
        if (typeof part.text === 'string') return part.text;
        if (typeof part.refusal === 'string') return part.refusal;
        if (part.type === 'tool_result') return textFromContent(part.content);
        return '';
      })
      .filter((text) => text.length > 0)
      .join('\n');
  }
  if (typeof value === 'object') {
    const part = value as Record<string, unknown>;
    if (typeof part.text === 'string') return part.text;
    if (typeof part.refusal === 'string') return part.refusal;
  }
  return String(value);
}

/** Parses a valid Anthropic ephemeral `cache_control` object, carrying `ttl` only when `'5m'` or `'1h'`. */
function parseAnthropicCacheControl(value: unknown): CanonicalCacheControl | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const marker = value as Record<string, unknown>;
  if (marker.type !== 'ephemeral') return undefined;
  return ephemeralCacheControl(marker.ttl);
}

/** Reads a valid ephemeral `cache_control` marker from an Anthropic request body or block. `null` declares none. */
function anthropicCacheControlOf(block: unknown): CanonicalCacheControl | undefined {
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return undefined;
  return parseAnthropicCacheControl((block as Record<string, unknown>).cache_control);
}

/**
 * Replayed thoughts waiting for the text or call they led to: `add` joins them on a new line, and
 * `take` hands them to one item (or drops them) and starts over.
 */
function pendingReasoning(): { add(text: string): void; take(): { reasoning?: string } } {
  let reasoning = '';
  return {
    add(text) {
      if (text.length > 0) reasoning = reasoning.length > 0 ? `${reasoning}\n${text}` : text;
    },
    take() {
      const taken = reasoning;
      reasoning = '';
      return taken.length > 0 ? { reasoning: taken } : {};
    },
  };
}

/** Extracts non-empty text blocks and their surviving markable breakpoint indices and TTLs from an Anthropic `system` array. */
function normalizeAnthropicSystemBlocks(
  system: unknown,
): { blocks: string[]; markedIndices: number[]; ttls?: Record<number, CanonicalCacheControlTtl> } | undefined {
  if (!Array.isArray(system)) return undefined;
  const blocks: string[] = [];
  const markedIndices: number[] = [];
  const ttls: Record<number, CanonicalCacheControlTtl> = {};
  for (const entry of system) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const text = toStringContent(entry);
    if (text.length === 0) continue;
    blocks.push(text);
    if (!isMarkableText(text)) continue;
    const marker = anthropicCacheControlOf(entry);
    if (!marker) continue;
    const blockIndex = blocks.length - 1;
    markedIndices.push(blockIndex);
    if (marker.ttl) ttls[blockIndex] = marker.ttl;
  }
  return {
    blocks,
    markedIndices,
    ...(Object.keys(ttls).length > 0 ? { ttls } : {}),
  };
}

/** The input breakpoints a request's messages declare, collected across all of its messages. */
interface InputBreakpointCollector {
  /** Index of each input item that holds a surviving marked block. */
  indices: number[];
  /** Validated `ttl` of each marked item, by item index. */
  itemTtls: Record<number, CanonicalCacheControlTtl>;
  /** Exact marked part indices of each marked message item, by item index. */
  partIndices: Record<number, number[]>;
  /** Validated `ttl` of each marked part, by item index then part index. */
  partTtls: Record<number, Record<number, CanonicalCacheControlTtl>>;
}

/**
 * Appends a message's blocks as canonical items, recording in `inputBreakpoints` the index of each item that
 * holds a surviving block the client marked with `cache_control`, the exact marked part indices of each marked
 * message item, and any validated `ttl` (`'5m' | '1h'`). A marked block that adds no item or cannot carry a
 * marker (empty or whitespace-only text, a result without a call id) records nothing, so its breakpoint never
 * moves onto another item.
 */
function appendAnthropicContentBlocks(
  input: CanonicalInputItem[],
  role: 'user' | 'assistant',
  blocks: unknown[],
  model: string | null,
  inputBreakpoints: InputBreakpointCollector,
): void {
  let contentParts: CanonicalContentPart[] = [];
  let pendingPartIndices: number[] = [];
  let pendingPartTtls: Record<number, CanonicalCacheControlTtl> = {};
  // Thoughts the adapter made for this model ride on the text or call they led to; thoughts nothing
  // follows in the message are dropped (see normalizeOpenAIResponsesRequestBody).
  const reasoning = pendingReasoning();
  const recordPartMarker = (partIndex: number, marker: CanonicalCacheControl | undefined): void => {
    if (!marker) return;
    pendingPartIndices.push(partIndex);
    if (marker.ttl) pendingPartTtls[partIndex] = marker.ttl;
  };
  const appendItem = (
    item: CanonicalInputItem,
    marker: CanonicalCacheControl | undefined,
    markedPartIndices?: number[],
    markedPartTtls?: Record<number, CanonicalCacheControlTtl>,
  ): void => {
    input.push(item);
    const hasParts = Boolean(markedPartIndices && markedPartIndices.length > 0);
    if (!marker && !hasParts) return;
    const itemIndex = input.length - 1;
    inputBreakpoints.indices.push(itemIndex);
    if (marker?.ttl) inputBreakpoints.itemTtls[itemIndex] = marker.ttl;
    if (hasParts && markedPartIndices) {
      inputBreakpoints.partIndices[itemIndex] = markedPartIndices;
      if (markedPartTtls && Object.keys(markedPartTtls).length > 0) {
        inputBreakpoints.partTtls[itemIndex] = markedPartTtls;
      }
    }
  };
  const flushMessage = (): void => {
    if (contentParts.length === 0) {
      pendingPartIndices = [];
      pendingPartTtls = {};
      return;
    }
    appendItem(
      { type: 'message', role, content: contentParts, ...reasoning.take() },
      undefined,
      pendingPartIndices,
      pendingPartTtls,
    );
    contentParts = [];
    pendingPartIndices = [];
    pendingPartTtls = {};
  };

  for (const blockRaw of blocks) {
    if (!blockRaw || typeof blockRaw !== 'object') continue;
    const block = blockRaw as Record<string, unknown>;

    if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      if (role === 'assistant') reasoning.add(adapterThinkingTextFor(block, model));
      continue;
    }

    if (role === 'assistant' && block.type === 'tool_use') {
      flushMessage();
      appendItem({
        type: 'function_call',
        ...reasoning.take(),
        id: typeof block.id === 'string' && block.id.length > 0 ? block.id : `call_${input.length + 1}`,
        name: typeof block.name === 'string' && block.name.length > 0 ? block.name : 'tool',
        arguments: block.input && typeof block.input === 'object' && !Array.isArray(block.input)
          ? block.input as Record<string, unknown>
          : {},
      }, anthropicCacheControlOf(block));
      continue;
    }

    if (role === 'user' && block.type === 'tool_result') {
      flushMessage();
      const callId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
      if (callId.length > 0) {
        appendItem(
          { type: 'function_call_output', callId, output: toolResultOutput(canonicalContentFromAnthropicToolResult(block.content)) },
          anthropicCacheControlOf(block),
        );
      }
      continue;
    }

    if (role === 'user' && block.type === 'image') {
      const image = canonicalImageFromAnthropicSource(block.source);
      if (image) {
        contentParts.push(image);
        recordPartMarker(contentParts.length - 1, anthropicCacheControlOf(block));
      }
      continue;
    }

    const text = toStringContent(block);
    if (text.length > 0) {
      contentParts.push({ type: 'text', text });
      if (isMarkableText(text)) recordPartMarker(contentParts.length - 1, anthropicCacheControlOf(block));
    }
  }

  flushMessage();
}

function normalizeAnthropicTools(
  toolsRaw: unknown,
): {
  tools?: CanonicalFunctionTool[];
  markedToolIndices: number[];
  toolTtls?: Record<number, CanonicalCacheControlTtl>;
} {
  if (!Array.isArray(toolsRaw) || toolsRaw.length === 0) return { markedToolIndices: [] };
  const out: CanonicalFunctionTool[] = [];
  const markedToolIndices: number[] = [];
  const toolTtls: Record<number, CanonicalCacheControlTtl> = {};
  for (const toolRaw of toolsRaw) {
    if (!toolRaw || typeof toolRaw !== 'object' || Array.isArray(toolRaw)) continue;
    const tool = toolRaw as Record<string, unknown>;
    if (typeof tool.name !== 'string' || tool.name.length === 0) continue;
    const entry: CanonicalFunctionTool = {
      name: tool.name,
      parameters: toolParameters(tool.input_schema, tool.strict),
    };
    if (typeof tool.description === 'string' && tool.description.length > 0) entry.description = tool.description;
    if (tool.strict === true && fitsStrict(entry.parameters)) entry.strict = true;
    out.push(entry);
    const marker = anthropicCacheControlOf(tool);
    if (!marker) continue;
    const toolIndex = out.length - 1;
    markedToolIndices.push(toolIndex);
    if (marker.ttl) toolTtls[toolIndex] = marker.ttl;
  }
  return {
    ...(out.length > 0 ? { tools: out } : {}),
    markedToolIndices,
    ...(Object.keys(toolTtls).length > 0 ? { toolTtls } : {}),
  };
}

function normalizeOpenAIFunctionTool(
  fn: Record<string, unknown>,
  strictByDefault = false,
): CanonicalFunctionTool | undefined {
  if (typeof fn.name !== 'string' || fn.name.length === 0) return undefined;
  const parameters = toolParameters(fn.parameters, fn.strict);
  const entry: CanonicalFunctionTool = { name: fn.name, parameters };
  if (typeof fn.description === 'string' && fn.description.length > 0) entry.description = fn.description;
  // Responses defaults `strict` to on when omitted; keep implicit strictness only for schemas strict mode accepts,
  // so an open schema that relies on non-strict fallback is not rejected by Chat Completions.
  if (fn.strict === true || (strictByDefault && (fn.strict === undefined || fn.strict === null) && fitsStrict(parameters))) {
    entry.strict = true;
  }
  return entry;
}

function normalizeChatTools(tools: unknown[]): CanonicalFunctionTool[] | undefined {
  const out: CanonicalFunctionTool[] = [];
  for (const raw of tools) {
    if (!raw || typeof raw !== 'object') continue;
    const tool = raw as Record<string, unknown>;
    if (tool.type !== 'function' || !tool.function || typeof tool.function !== 'object') continue;
    const entry = normalizeOpenAIFunctionTool(tool.function as Record<string, unknown>);
    if (entry) out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

/** Which function a call, a tool choice or a definition names: a namespaced one, or a plain one without `namespace`. */
function toolKey({ namespace, name }: { namespace?: unknown; name?: unknown }): string {
  return JSON.stringify([namespace ?? '', name]);
}

function toolsByKey(tools: CanonicalFunctionTool[] | undefined): Map<string, CanonicalFunctionTool> {
  return new Map(tools?.map((tool) => [toolKey(tool.origin ?? { name: tool.name }), tool]));
}

// The longest function name OpenAI and Anthropic take.
const MAX_TOOL_NAME_CHARS = 64;

/** The function's own name, or when that is taken `<namespace>__<name>`, with a number behind it when that is taken too. */
function freeToolName(taken: ReadonlySet<string>, namespace: unknown, name: string): string {
  // Cut from the front: the function's own name is at the end.
  const full = typeof namespace === 'string' && namespace ? `${namespace}__${name}` : name;
  let free = taken.has(name) ? full.slice(-MAX_TOOL_NAME_CHARS) : name;
  for (let n = 2; taken.has(free); n++) free = `${full.slice(-MAX_TOOL_NAME_CHARS + `_${n}`.length)}_${n}`;
  return free;
}

/** What the client is told a call is to when the seller gave no name: one that is not `taken`. */
export function freeUnnamedToolName(taken: ReadonlySet<string>): string {
  return freeToolName(taken, '', 'tool');
}

/**
 * Names the earlier calls of one request: a call goes under its tool's name, or when its tool is gone under one
 * that no active tool, no other gone tool and none of `reserved` has, the same for each call to it. A plain
 * function's own name is its own, also when it is reserved. `goneTools` gets what each new name stands for.
 */
function createCalledToolNamer(
  tools: CanonicalFunctionTool[] | undefined,
  reserved: string[],
  goneTools: Map<string, NamespacedTool>,
): (call: Record<string, unknown>) => string {
  const sentNames = new Map([...toolsByKey(tools)].map(([key, tool]) => [key, tool.name]));
  const taken = new Set(sentNames.values());
  const notFree = new Set([...taken, ...reserved]);
  return (call) => {
    const name = typeof call.name === 'string' ? call.name : '';
    const namespace = typeof call.namespace === 'string' ? call.namespace : '';
    const key = toolKey({ namespace: call.namespace, name });
    let sent = sentNames.get(key);
    if (sent === undefined) {
      sent = !namespace && !taken.has(name) ? name : freeToolName(notFree, namespace, name);
      taken.add(sent);
      notFree.add(sent);
      sentNames.set(key, sent);
      if (namespace || sent !== name) goneTools.set(sent, { namespace, name });
    }
    return sent;
  };
}

function normalizeResponsesFunctionTool(raw: unknown): CanonicalFunctionTool | undefined {
  const tool = raw as Record<string, unknown> | null;
  return tool?.type === 'function' ? normalizeOpenAIFunctionTool(tool, true) : undefined;
}

/** A function as the client defined it, with its `namespace` (empty for a plain one). */
interface ResponsesFunction {
  tool: CanonicalFunctionTool;
  namespace: string;
}

/**
 * The tools a Responses request defines: in `tools`, and in what a tool search has loaded since. Codex groups some
 * in a `namespace` tool.
 */
function responsesTools(body: Record<string, unknown>): Array<{ raw: unknown; namespace: string }> {
  const loaded = (Array.isArray(body.input) ? body.input as unknown[] : []).flatMap((raw) => {
    const item = raw as Record<string, unknown> | null;
    return item?.type === 'tool_search_output' && Array.isArray(item.tools) ? item.tools as unknown[] : [];
  });
  return [...(Array.isArray(body.tools) ? body.tools as unknown[] : []), ...loaded].flatMap((raw) => {
    const group = raw as Record<string, unknown> | null;
    if (group?.type === 'namespace' && typeof group.name === 'string' && group.name && Array.isArray(group.tools)) {
      const namespace = group.name;
      return (group.tools as unknown[]).map((member) => ({ raw: member, namespace }));
    }
    return [{ raw, namespace: '' }];
  });
}

/**
 * The functions as another protocol can have them, without namespaces: each is named `<namespace>__<name>` when
 * another has its name (plain functions keep theirs), with a number behind it when that is taken too.
 */
function nameResponsesFunctions(functions: ResponsesFunction[]): CanonicalFunctionTool[] | undefined {
  const taken = new Set(functions.flatMap(({ tool, namespace }) => (namespace ? [] : [tool.name])));
  const out = new Map<string, CanonicalFunctionTool>();
  for (const { tool, namespace } of functions) {
    const origin = { namespace, name: tool.name };
    const key = toolKey(origin);
    // A tool search may load one that the request defines too.
    if (out.has(key)) continue;
    if (!namespace) {
      out.set(key, tool);
      continue;
    }
    const name = freeToolName(taken, namespace, tool.name);
    taken.add(name);
    out.set(key, { ...tool, name, origin });
  }
  return out.size > 0 ? [...out.values()] : undefined;
}

function renderCanonicalToolsToAnthropic(
  tools: CanonicalFunctionTool[] | undefined,
  strictToolIndices?: ReadonlySet<number>,
): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool, index) => ({
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    input_schema: tool.parameters,
    ...(strictToolIndices?.has(index) ? { strict: true } : {}),
  }));
}

function renderCanonicalToolsToOpenAIChat(tools: CanonicalFunctionTool[] | undefined): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parameters: tool.parameters,
      ...(tool.strict ? { strict: true } : {}),
    },
  }));
}

function renderCanonicalToolsToOpenAIResponses(tools: CanonicalFunctionTool[] | undefined): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    parameters: tool.parameters,
    // Always said: left out, Responses tries strict mode by itself.
    strict: tool.strict === true,
  }));
}

function normalizeAnthropicToolChoice(toolChoice: unknown): CanonicalToolChoice | undefined {
  if (typeof toolChoice === 'string') {
    if (toolChoice === 'auto' || toolChoice === 'none' || toolChoice === 'required') return toolChoice;
    return undefined;
  }
  if (!toolChoice || typeof toolChoice !== 'object' || Array.isArray(toolChoice)) return undefined;
  const choice = toolChoice as Record<string, unknown>;
  if (choice.type === 'auto') return 'auto';
  if (choice.type === 'none') return 'none';
  if (choice.type === 'any') return 'required';
  if (choice.type === 'tool' && typeof choice.name === 'string' && choice.name.length > 0) {
    return { type: 'function', name: choice.name };
  }
  return undefined;
}

function normalizeChatToolChoice(toolChoice: unknown): CanonicalToolChoice | undefined {
  if (typeof toolChoice === 'string') {
    if (toolChoice === 'auto' || toolChoice === 'none' || toolChoice === 'required') return toolChoice;
    return undefined;
  }
  if (!toolChoice || typeof toolChoice !== 'object' || Array.isArray(toolChoice)) return undefined;
  const choice = toolChoice as Record<string, unknown>;
  if (choice.type === 'function' && choice.function && typeof choice.function === 'object') {
    const fn = choice.function as Record<string, unknown>;
    if (typeof fn.name === 'string') return { type: 'function', name: fn.name };
  }
  return undefined;
}

/** Whether what the client sent has the fields that a tool choice, or an entry of its `allowed_tools`, is read by. */
function isResponsesToolChoice(raw: unknown): boolean {
  const { type, name, namespace, mode, tools } = (raw ?? {}) as Record<string, unknown>;
  if (!isNonEmptyString(type)) return false;
  if (type === 'function') return isNonEmptyString(name) && typeof (namespace ?? '') === 'string';
  if (type === 'namespace') return isNonEmptyString(name) && (tools === undefined || (Array.isArray(tools) && tools.every(isResponsesToolChoice)));
  if (type === 'allowed_tools') return (mode === undefined || mode === 'auto' || mode === 'required') && Array.isArray(tools) && tools.every(isResponsesToolChoice);
  return true;
}

/**
 * The functions of a Responses request and its tool choice. `allowed_tools` leaves functions out before they are
 * named, so a seller is never offered one the client excluded.
 */
export function normalizeResponsesToolUse(
  body: Record<string, unknown>,
): Pick<CanonicalLlmRequest, 'tools' | 'toolChoice' | 'clientToolNames' | 'onlyToolsAllowed'> {
  const defined = responsesTools(body);
  const clientToolNames = defined.flatMap(({ raw }) => {
    const name = (raw as Record<string, unknown> | null)?.name;
    return typeof name === 'string' ? [name] : [];
  });
  return { ...offeredResponsesTools(body, defined), clientToolNames };
}

function offeredResponsesTools(
  body: Record<string, unknown>,
  defined: ReturnType<typeof responsesTools>,
): Pick<CanonicalLlmRequest, 'tools' | 'toolChoice' | 'onlyToolsAllowed'> {
  // Tools the provider itself runs (`web_search`) have no counterpart and are left out.
  const functions = defined.flatMap(({ raw, namespace }): ResponsesFunction[] => {
    const tool = normalizeResponsesFunctionTool(raw);
    return tool ? [{ tool, namespace }] : [];
  });
  // A function may also be in what the request only points to, which a seller of its own protocol can look up.
  const translatedOnly = Boolean(body.previous_response_id ?? body.conversation ?? body.prompt);
  const missing = ({ namespace, name }: Record<string, unknown>): CanonicalToolChoice => ({
    type: 'refused', reason: `Tool choice '${namespace ? `${namespace}.` : ''}${name}' not found in 'tools' parameter.`, translatedOnly,
  });
  const given = body.tool_choice ?? 'auto';
  if (!['auto', 'none', 'required'].includes(given as string) && !isResponsesToolChoice(given)) {
    return { tools: nameResponsesFunctions(functions), toolChoice: { type: 'refused', reason: "Invalid value for 'tool_choice'.", translatedOnly: false } };
  }
  const choice = body.tool_choice as Record<string, unknown> | null | undefined;
  if (choice?.type !== 'allowed_tools') {
    const tools = nameResponsesFunctions(functions);
    return { tools, toolChoice: normalizeResponsesToolChoice(body.tool_choice, tools, missing, translatedOnly) };
  }

  const allowed = (choice.tools as Array<Record<string, unknown>>).flatMap((entry): Array<Record<string, unknown>> => {
    if (entry.type !== 'namespace' || !entry.tools) return [entry];
    return (entry.tools as Array<Record<string, unknown>>).map((member) => ({ ...member, namespace: entry.name }));
  });
  const keyOf = ({ tool, namespace }: ResponsesFunction): string => toolKey({ namespace, name: tool.name });
  const definedKeys = new Set(functions.map(keyOf));
  const allowedKeys = new Set(allowed.flatMap((entry) => (entry.type === 'function' ? [toolKey(entry)] : [])));
  const allowedNamespaces = new Set(allowed.flatMap((entry) => (entry.type === 'namespace' ? [entry.name] : [])));
  const gone = allowed.find((entry) => entry.type === 'function' && !definedKeys.has(toolKey(entry)));
  const tools = nameResponsesFunctions(functions.filter((fn) => allowedNamespaces.has(fn.namespace) || allowedKeys.has(keyOf(fn))));
  if (gone) return { tools, toolChoice: missing(gone) };
  if (choice.mode !== 'required') return { tools, toolChoice: 'auto', onlyToolsAllowed: true };
  if (tools) return { tools, toolChoice: 'required', onlyToolsAllowed: true };
  return { toolChoice: { type: 'refused', reason: "Tool choice 'allowed_tools' requires a call, but none of the tools it allows can be used with this seller's API.", translatedOnly: true } };
}

function normalizeResponsesToolChoice(
  toolChoice: unknown,
  tools: CanonicalFunctionTool[] | undefined,
  missing: (choice: Record<string, unknown>) => CanonicalToolChoice,
  mayBeElsewhere: boolean,
): CanonicalToolChoice | undefined {
  if (toolChoice === 'auto' || toolChoice === 'none' || toolChoice === 'required') return toolChoice;
  if (!toolChoice) return undefined;
  const choice = toolChoice as Record<string, unknown>;
  // A tool the provider itself runs, or a kind that other protocols don't have: without it the seller could call any function.
  if (choice.type !== 'function') {
    return { type: 'refused', reason: `Tool choice '${choice.type}' can't be used with this seller's API.`, translatedOnly: true };
  }
  const tool = toolsByKey(tools).get(toolKey(choice));
  if (tool) return { type: 'function', name: tool.name };
  // The function is not in the request. The seller can't be told: it knows no namespaces, the bare name may be how
  // another namespace's function is sent, and what the request only points to (`mayBeElsewhere`) doesn't reach it.
  // Any other name goes to the seller, which refuses it itself.
  if (mayBeElsewhere || choice.namespace || tools?.some(({ name }) => name === choice.name)) return missing(choice);
  return { type: 'function', name: choice.name as string };
}

function renderCanonicalToolChoiceToAnthropic(toolChoice: CanonicalToolChoice | undefined, parallelToolCalls?: false): unknown {
  if (toolChoice === 'none') return { type: 'none' };
  // Messages turns parallel calls off inside `tool_choice`, so the default choice is then written out.
  const oneCall = parallelToolCalls === false ? { disable_parallel_tool_use: true } : undefined;
  if (toolChoice === 'required') return { type: 'any', ...oneCall };
  if (toolChoice === 'auto' || (toolChoice === undefined && oneCall)) return { type: 'auto', ...oneCall };
  if (toolChoice?.type === 'function') return { type: 'tool', name: toolChoice.name, ...oneCall };
  return undefined;
}

function renderCanonicalToolChoiceToOpenAIChat(toolChoice: CanonicalToolChoice | undefined): unknown {
  if (typeof toolChoice === 'string') return toolChoice;
  if (toolChoice?.type === 'function') {
    return { type: 'function', function: { name: toolChoice.name } };
  }
  return undefined;
}

function renderCanonicalToolChoiceToOpenAIResponses(toolChoice: CanonicalToolChoice | undefined): unknown {
  if (typeof toolChoice === 'string') return toolChoice;
  if (toolChoice?.type === 'function') {
    return { type: 'function', name: toolChoice.name };
  }
  return undefined;
}
