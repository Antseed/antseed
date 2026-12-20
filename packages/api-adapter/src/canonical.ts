import {
  adapterThinkingSignature,
  adapterThinkingTextFor,
  anthropicStopReasonToCanonical,
  chatReasoningText,
  extractReportedUsage,
  hasReasoningText,
  isNonEmptyString,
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
}

export type CanonicalToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; name: string };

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
  | { type: 'image'; url?: string; mediaType?: string; data?: string; detail?: string }
  | { type: 'pdf'; data: string; filename?: string };

/** Keep plain results as strings; only mixed or media results need ordered parts. */
type CanonicalToolOutput = string | CanonicalContentPart[];

export type CanonicalResponseMessagePhase = 'commentary' | 'final_answer';

export type CanonicalInputItem =
  | {
    type: 'message';
    role: 'user' | 'assistant';
    content: CanonicalContentPart[];
    phase?: CanonicalResponseMessagePhase;
    /** The model's reasoning for this assistant turn, as a chat model returned it. */
    reasoning?: string;
    /** Split out of a Messages user turn that also held a tool result. */
    sameMessageAsToolResult?: boolean;
  }
  | { type: 'function_call'; id: string; name: string; arguments: Record<string, unknown> | string; reasoning?: string }
  | { type: 'function_call_output'; callId: string; output: CanonicalToolOutput };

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
  toolChoice?: CanonicalToolChoice;
  metadata?: Record<string, unknown>;
  user?: string;
  promptCacheKey?: string;
  cacheBreakpoints?: CanonicalCacheBreakpoints;
}

function assignToolsAndToolChoice(
  body: Record<string, unknown>,
  tools: unknown[] | undefined,
  toolChoice: unknown,
): void {
  if (!tools || tools.length === 0) return;
  body.tools = tools;
  if (toolChoice !== undefined) body.tool_choice = toolChoice;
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

function toolParameters(parameters: unknown): Record<string, unknown> {
  return parameters && typeof parameters === 'object' && !Array.isArray(parameters)
    ? parameters as Record<string, unknown>
    : { type: 'object', properties: {} };
}

/**
 * The request with only the media the target announces (`'text'`, `'image'`, `'pdf'`); undefined keeps
 * everything. Breakpoints of an omitted item are dropped and the rest shift to the kept items.
 */
export function keepAcceptedTargetMedia(
  request: CanonicalLlmRequest,
  targetInputModalities?: readonly string[],
): CanonicalLlmRequest {
  if (targetInputModalities === undefined) return request;
  const allowed = new Set(targetInputModalities.map((modality) => modality.trim().toLowerCase()));
  const breakpoints = request.cacheBreakpoints;
  // Only a target without PDF input can omit an item.
  const indexMap = breakpoints && breakpoints.inputIndices.length > 0 && !allowed.has('pdf')
    ? new Map<number, number>()
    : undefined;
  const input: CanonicalInputItem[] = [];
  for (const [oldIndex, item] of request.input.entries()) {
    const kept = filterTargetMediaItem(item, allowed);
    if (kept === undefined) continue;
    indexMap?.set(oldIndex, input.length);
    input.push(kept);
  }
  if (input.length === request.input.length || !breakpoints || !indexMap) return { ...request, input };
  return { ...request, input, cacheBreakpoints: remapInputBreakpoints(breakpoints, indexMap) };
}

/**
 * A tool result keeps its text and accepted attachments. Without `'pdf'`, a user turn's PDF becomes empty
 * text (keeping marked part indices aligned) when the turn holds other content; a PDF-only fragment of a
 * Messages user turn with a tool result is omitted, while a PDF-only turn of its own is kept so the upstream
 * answers with its own error. User images are never filtered.
 */
function filterTargetMediaItem(item: CanonicalInputItem, allowed: ReadonlySet<string>): CanonicalInputItem | undefined {
  if (item.type === 'function_call_output') {
    if (typeof item.output === 'string') return item;
    return { ...item, output: toolOutputFromParts(item.output.filter((part) => part.type === 'text' || allowed.has(part.type))) };
  }
  if (item.type !== 'message' || allowed.has('pdf')) return item;
  const disposition = pdfDispositionWithoutSupport(item);
  if (disposition === 'keep') return item;
  if (disposition === 'omit-item') return undefined;
  return { ...item, content: item.content.map((part) => (part.type === 'pdf' ? { type: 'text', text: '' } : part)) };
}

/**
 * What a target without `'pdf'` does with a message: strips its PDFs when it holds other content, omits a
 * PDF-only fragment of a tool result's turn, and keeps anything else.
 */
function pdfDispositionWithoutSupport(
  item: Extract<CanonicalInputItem, { type: 'message' }>,
): 'keep' | 'strip-parts' | 'omit-item' {
  if (!item.content.some((part) => part.type === 'pdf')) return 'keep';
  if (item.content.some((part) => part.type !== 'pdf' && carriesContent(part))) return 'strip-parts';
  return item.role === 'user' && item.sameMessageAsToolResult === true ? 'omit-item' : 'keep';
}

/**
 * Attachment modalities (`'image'`, `'pdf'`) routing prefers a target to accept: tool-result attachments and
 * any message PDF, including a standalone PDF-only turn that `keepAcceptedTargetMedia` still forwards.
 */
export function canonicalAttachmentModalities(request: CanonicalLlmRequest): ('image' | 'pdf')[] {
  const found = new Set<'image' | 'pdf'>();
  for (const item of request.input) {
    if (item.type === 'function_call_output' && typeof item.output !== 'string') {
      for (const part of item.output) if (part.type !== 'text') found.add(part.type);
    } else if (item.type === 'message' && item.content.some((part) => part.type === 'pdf')) {
      found.add('pdf');
    }
  }
  return [...found];
}

/** Input breakpoints moved to the new indices of kept items; those of omitted items are dropped. */
function remapInputBreakpoints(
  breakpoints: CanonicalCacheBreakpoints,
  indexMap: ReadonlyMap<number, number>,
): CanonicalCacheBreakpoints {
  const remapRecord = <T>(record: Record<number, T> | undefined): Record<number, T> | undefined => {
    if (record === undefined) return undefined;
    const remapped: Record<number, T> = {};
    for (const [key, value] of Object.entries(record)) {
      const next = indexMap.get(Number(key));
      if (next !== undefined) remapped[next] = value;
    }
    return Object.keys(remapped).length > 0 ? remapped : undefined;
  };
  const { inputTtls, inputPartIndices, inputPartTtls, ...rest } = breakpoints;
  const remapped: CanonicalCacheBreakpoints = {
    ...rest,
    inputIndices: breakpoints.inputIndices.flatMap((index) => {
      const next = indexMap.get(index);
      return next === undefined ? [] : [next];
    }),
  };
  const ttls = remapRecord(inputTtls);
  if (ttls !== undefined) remapped.inputTtls = ttls;
  const partIndices = remapRecord(inputPartIndices);
  if (partIndices !== undefined) remapped.inputPartIndices = partIndices;
  const partTtls = remapRecord(inputPartTtls);
  if (partTtls !== undefined) remapped.inputPartTtls = partTtls;
  return remapped;
}

/** Maps each `function_call` input index to the index of its next matching `function_call_output`. */
function toolCallReplyIndices(input: readonly CanonicalInputItem[]): Map<number, number> {
  const replyByCall = new Map<number, number>();
  const nextOutputById = new Map<string, number>();
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const item = input[i];
    if (item?.type === 'function_call_output') {
      nextOutputById.set(item.callId, i);
    } else if (item?.type === 'function_call') {
      const outputIndex = nextOutputById.get(item.id);
      if (outputIndex !== undefined) {
        replyByCall.set(i, outputIndex);
        nextOutputById.delete(item.id);
      }
    }
  }
  return replyByCall;
}

/** The tool results still owed to the calls added since the last reset: input before the last of them is pending. */
function trackToolReplies(input: readonly CanonicalInputItem[]): {
  addCall(index: number): void;
  isPendingAt(index: number): boolean;
  reset(): void;
} {
  const replyByCall = toolCallReplyIndices(input);
  let pendingUntil = -1;
  return {
    addCall(index) {
      const replyIndex = replyByCall.get(index);
      if (replyIndex !== undefined && replyIndex > pendingUntil) pendingUntil = replyIndex;
    },
    isPendingAt: (index) => index < pendingUntil,
    reset() {
      pendingUntil = -1;
    },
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
     * A marker on a tool result with media, or on a message moved after tool replies, is omitted. Off by
     * default for standalone callers: a strict OpenAI upstream may reject the unknown field or that shape,
     * and nothing here sends the request again without them. Breakpoints are only kept, never synthesized.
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

  // Chat tool messages take text only. Keep the run of results adjacent to the assistant's calls,
  // then send their media in one user message, labelled by the result's position in the run: call
  // ids and tool names come from the seller and never go into user text. Any other message sent
  // before the last of those results waits until after them too.
  const resultMedia: CanonicalContentPart[] = [];
  const deferredMessages: Array<Record<string, unknown>> = [];
  const toolReplies = trackToolReplies(request.input);
  let toolResultNumber = 0;
  const endToolReplies = (): void => {
    if (resultMedia.length > 0) messages.push({ role: 'user', content: renderCanonicalContentToOpenAIChat(resultMedia) });
    for (const message of deferredMessages) messages.push(message);
    resultMedia.length = 0;
    deferredMessages.length = 0;
    toolReplies.reset();
    toolResultNumber = 0;
  };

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
          if (markedPartIndices === undefined && item.content.some((part) => part.type === 'text' && isNonEmptyString(part.text))) {
            markIfBreakpoint(previous, index);
          }
          continue;
        }
      }
      // A deferred message is moved after tool replies, so it keeps no cache marker.
      const deferred = toolReplies.isPendingAt(index);
      if (!deferred) endToolReplies();
      const message: Record<string, unknown> = {
        role: item.role,
        content: renderCanonicalContentToOpenAIChat(
          item.content,
          deferred ? undefined : markedPartIndices,
          deferred ? undefined : markedPartTtls,
          item.role === 'assistant' ? { textOnly: true } : undefined,
        ),
      };
      if (item.role === 'assistant') addReasoningContent(message, reasoningOf(item));
      if (deferred) {
        deferredMessages.push(message);
        continue;
      }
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
        toolReplies.addCall(index);
        addReasoningContent(previous, reasoningOf(item));
        markIfBreakpoint(previous, index);
        continue;
      }
      endToolReplies();
      toolReplies.addCall(index);
      messages.push({
        role: 'assistant',
        content: options.toolCallContent !== undefined ? options.toolCallContent : '',
        ...(reasoningOf(item) ? { reasoning_content: item.reasoning } : {}),
        tool_calls: [toolCall],
      });
      // No marker here: this message's content is '' or null, and an empty text part is invalid.
      continue;
    }
    const toolMessage = { role: 'tool', tool_call_id: item.callId, content: toolOutputText(item.output) };
    messages.push(toolMessage);
    toolResultNumber += 1;
    const media = typeof item.output === 'string'
      ? []
      : item.output.filter((part) => part.type !== 'text' && carriesContent(part));
    if (media.length === 0) {
      markIfBreakpoint(toolMessage, index);
      continue;
    }
    resultMedia.push({ type: 'text', text: `Media from tool result ${toolResultNumber}:` });
    for (const part of media) resultMedia.push(part);
  }
  endToolReplies();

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
  assignToolsAndToolChoice(body, tools, toolChoice);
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
  assignToolsAndToolChoice(body, tools, toolChoice);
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
    const hasMarkable = breakpoints.instructionBlocks.some((text, index) => marked.has(index) && isNonEmptyString(text));
    if (!hasMarkable) return instructions;
    const parts: Array<Record<string, unknown>> = [];
    for (const [index, text] of breakpoints.instructionBlocks.entries()) {
      if (text.length > 0) {
        const isMarked = marked.has(index) && isNonEmptyString(text);
        parts.push(chatTextPart(text, isMarked, isMarked ? markerTtlAt(breakpoints.instructionBlockTtls, index) : undefined));
      }
    }
    return parts;
  }
  return isNonEmptyString(instructions)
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
    if (isNonEmptyString(message.content)) {
      message.content = [chatTextPart(message.content, true, ttl)];
    }
    return;
  }
  if (!Array.isArray(message.content)) return;
  for (let index = message.content.length - 1; index >= 0; index -= 1) {
    const part: unknown = message.content[index];
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    const record = part as Record<string, unknown>;
    if (record.type === 'text' && isNonEmptyString(record.text)) {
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
function resolveCacheBreakpoints(request: CanonicalLlmRequest): {
  breakpoints: CanonicalCacheBreakpoints;
  /** A synthesized end-of-request marker, put on the last block sent. */
  markFinalBlock: boolean;
} {
  const declared = request.cacheBreakpoints;
  if (declared && (
    parseAnthropicCacheControl(declared.root) !== undefined
    || declared.instructions
    || declared.tools
    || declared.inputIndices.length > 0
  )) {
    return { breakpoints: declared, markFinalBlock: false };
  }

  const instructionsLength = request.instructions?.length ?? 0;
  const inputLength = request.input.reduce((total, item) => {
    if (item.type === 'message') return total + canonicalTextLength(item.content);
    if (item.type === 'function_call_output') {
      return total + (typeof item.output === 'string' ? item.output.length : canonicalTextLength(item.output));
    }
    return total;
  }, 0);
  if (instructionsLength + inputLength < MIN_SYNTHESIZED_CACHE_CHARS) {
    return { breakpoints: { instructions: false, tools: false, inputIndices: [] }, markFinalBlock: false };
  }

  return {
    breakpoints: {
      // Tools sit before the system prompt in Anthropic's prefix order, so one
      // marker after the system prompt already covers both.
      instructions: instructionsLength > 0,
      tools: instructionsLength === 0 && (request.tools?.length ?? 0) > 0,
      inputIndices: [],
    },
    markFinalBlock: request.input.length > 0,
  };
}

export function renderCanonicalRequestToAnthropicMessagesBody(request: CanonicalLlmRequest): Record<string, unknown> {
  const messages: Array<{ role: 'user' | 'assistant'; content: unknown[] }> = [];
  const { breakpoints, markFinalBlock } = resolveCacheBreakpoints(request);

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

  // Messages needs every tool result at the start of the user turn after its call, so other
  // content sent before the last of those results waits until after them. Assistant text sent
  // before the first result stays in the call's own turn.
  const toolReplies = trackToolReplies(request.input);
  const deferredBlocks: Array<{ role: 'user' | 'assistant'; blocks: Array<Record<string, unknown>> }> = [];
  const flushDeferredBlocks = (): void => {
    for (const entry of deferredBlocks) {
      for (const block of entry.blocks) appendBlock(entry.role, block);
    }
    deferredBlocks.length = 0;
    toolReplies.reset();
  };

  for (const [index, item] of request.input.entries()) {
    if (item.type === 'message') {
      const joinsAssistantTurn = item.role === 'assistant' && messages.at(-1)?.role === 'assistant';
      if (!joinsAssistantTurn) {
        if (toolReplies.isPendingAt(index)) {
          deferredBlocks.push({ role: item.role, blocks: renderCanonicalContentToAnthropic(item.content) });
          continue;
        }
        flushDeferredBlocks();
      }
      for (const part of renderCanonicalContentToAnthropic(item.content)) appendBlock(item.role, part);
    } else if (item.type === 'function_call') {
      if (messages.at(-1)?.role !== 'assistant') flushDeferredBlocks();
      toolReplies.addCall(index);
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
  flushDeferredBlocks();
  // A synthesized end-of-request marker goes on the last block sent, after any deferred content.
  if (markFinalBlock) markLastBlock();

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
  if (typeof request.temperature === 'number') body.temperature = request.temperature;
  if (typeof request.topP === 'number') body.top_p = request.topP;
  if (request.stop !== undefined) body.stop_sequences = Array.isArray(request.stop) ? request.stop : [request.stop];
  const tools = renderCanonicalToolsToAnthropic(request.tools);
  if (breakpoints.tools) {
    markLastToolCacheControl(tools, lastMarkerTtl(breakpoints.toolIndices, breakpoints.toolTtls));
  }
  const toolChoice = renderCanonicalToolChoiceToAnthropic(request.toolChoice);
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

    if (message.content && typeof message.content === 'object') {
      const blocks = Array.isArray(message.content) ? message.content : [message.content];
      appendAnthropicContentBlocks(request.input, role, blocks, request.model, inputBreakpoints);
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
      instructionMessages.push({ itemsBefore: request.input.length, content: canonicalContentFromOpenAIChat(msg.content) });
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
      request.input.push({ type: 'message', role, content: canonicalContentFromOpenAIChat(msg.content) });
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
          output: typeof msg.output === 'string' ? msg.output : toolOutputFromParts(canonicalContentFromOpenAIResponses(msg.output)),
        });
        continue;
      }

      if (type === 'function_call') {
        request.input.push({
          type: 'function_call',
          id: typeof msg.call_id === 'string' && msg.call_id.length > 0
            ? msg.call_id : (typeof msg.id === 'string' ? msg.id : ''),
          name: typeof msg.name === 'string' ? msg.name : '',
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
        instructionMessages.push({ itemsBefore: request.input.length, content: canonicalContentFromOpenAIResponses(msg.content) });
        continue;
      }

      const role = msg.role === 'assistant' ? 'assistant' : 'user';
      const content = canonicalContentFromOpenAIResponses(msg.content);
      if (!shouldKeepResponsesMessage(type, role, content)) continue;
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
  if (Array.isArray(body.tools)) request.tools = normalizeResponsesTools(body.tools);
  const toolChoice = normalizeResponsesToolChoice(body.tool_choice);
  if (toolChoice !== undefined) request.toolChoice = toolChoice;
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

  // A refusal is the model's answer: it is carried as text, as a streamed one is.
  const text = toStringContent(message.content) + (typeof message.refusal === 'string' ? message.refusal : '');
  const reasoning = chatReasoningText(message);
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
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

export function renderCanonicalResponseToOpenAIResponsesBody(response: CanonicalLlmResponse): Record<string, unknown> {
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
      name: item.name,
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

export function renderCanonicalResponseToAnthropicMessagesBody(response: CanonicalLlmResponse): Record<string, unknown> {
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
      name: item.name || 'tool',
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

/**
 * Whether a Responses input item becomes a message. A typed `message` always does, and another typed item
 * needs text. EasyInputMessage can omit type: a shorthand item with nothing in it would sit between a function
 * call and its result, so a user turn needs content (media-only is fine) and an assistant turn, which renders
 * text only, needs non-blank text.
 */
function shouldKeepResponsesMessage(type: string, role: 'user' | 'assistant', content: CanonicalContentPart[]): boolean {
  if (type === 'message') return true;
  if (type !== '') return content.some((part) => part.type === 'text' && part.text.length > 0);
  if (role === 'assistant') return content.some((part) => part.type === 'text' && isNonEmptyString(part.text));
  return content.some(carriesContent);
}

/** Blank text and an image without a source carry nothing. */
function carriesContent(part: CanonicalContentPart): boolean {
  if (part.type === 'pdf') return isNonEmptyString(part.data);
  if (part.type === 'text') return isNonEmptyString(part.text);
  return isNonEmptyString(part.url) || hasInlineImageSource(part);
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

function textFromCanonicalContent(content: CanonicalContentPart[]): string {
  return content
    .filter((part): part is Extract<CanonicalContentPart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .filter((text) => text.length > 0)
    .join('\n');
}

/** The length `textFromCanonicalContent` would return, without building the string. */
function canonicalTextLength(parts: CanonicalContentPart[]): number {
  let length = 0;
  for (const part of parts) {
    if (part.type !== 'text' || part.text.length === 0) continue;
    length += part.text.length + (length > 0 ? 1 : 0);
  }
  return length;
}

function toolOutputText(output: CanonicalToolOutput): string {
  return typeof output === 'string' ? output : textFromCanonicalContent(output);
}

function toolOutputFromParts(parts: CanonicalContentPart[]): CanonicalToolOutput {
  return parts.every((part) => part.type === 'text') ? textFromCanonicalContent(parts) : parts;
}

/**
 * Renders message content for Chat Completions: a string when nothing needs parts, otherwise content parts
 * that keep marked text boundaries. With `textOnly`, media are left out and only a marked text part makes
 * parts, for assistant turns, which take text only.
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
    part.type === 'text' && marked.has(index) && isNonEmptyString(part.text)
  ));
  if (!hasMarkableText && (textOnly || content.every((part) => part.type === 'text'))) {
    return textFromCanonicalContent(content);
  }
  const rendered: Array<Record<string, unknown>> = [];
  for (const [index, part] of content.entries()) {
    if (part.type === 'text') {
      if (part.text.length > 0) {
        const isMarked = marked?.has(index) === true && isNonEmptyString(part.text);
        rendered.push(chatTextPart(part.text, isMarked, isMarked ? markerTtlAt(markedPartTtls, index) : undefined));
      }
      continue;
    }
    if (textOnly) continue;
    if (part.type === 'pdf') {
      rendered.push({ type: 'file', file: openAIPdf(part) });
      continue;
    }
    const url = imageUrlFromCanonicalPart(part);
    const detail = part.detail && CHAT_IMAGE_DETAILS.has(part.detail) ? { detail: part.detail } : {};
    if (url) rendered.push({ type: 'image_url', image_url: { url, ...detail } });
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
    if (part.type === 'pdf') {
      rendered.push({ type: 'input_file', ...openAIPdf(part) });
      continue;
    }
    const url = imageUrlFromCanonicalPart(part);
    if (url) rendered.push({ type: 'input_image', image_url: url, detail: part.detail ?? 'auto' });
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
    if (part.type === 'pdf') {
      // A Messages document title is limited to 500 characters.
      const title = part.filename && Array.from(part.filename).length <= 500 ? part.filename : undefined;
      rendered.push({
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: part.data },
        ...(title ? { title } : {}),
      });
      continue;
    }
    if (hasInlineImageSource(part)) {
      rendered.push({ type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } });
      continue;
    }
    if (isNonEmptyString(part.url)) rendered.push({ type: 'image', source: { type: 'url', url: part.url } });
  }
  return rendered;
}

type CanonicalImagePart = Extract<CanonicalContentPart, { type: 'image' }>;

function hasInlineImageSource(part: CanonicalImagePart): part is CanonicalImagePart & { data: string; mediaType: string } {
  return isNonEmptyString(part.data) && isNonEmptyString(part.mediaType);
}

function imageUrlFromCanonicalPart(part: CanonicalImagePart): string | undefined {
  if (isNonEmptyString(part.url)) return part.url;
  if (hasInlineImageSource(part)) return `data:${part.mediaType};base64,${part.data}`;
  return undefined;
}

function canonicalContentFromOpenAIChat(value: unknown): CanonicalContentPart[] {
  if (typeof value === 'string') return value.length > 0 ? [{ type: 'text', text: value }] : [];
  if (!Array.isArray(value)) {
    const text = textFromContent(value);
    return text.length > 0 ? [{ type: 'text', text }] : [];
  }
  return decodeOpenAIContentParts(value, (block) => {
    if (block.type === 'image_url' && block.image_url && typeof block.image_url === 'object') {
      const { url, detail } = block.image_url as Record<string, unknown>;
      return canonicalImageFromUrl(url, detail);
    }
    if (block.type === 'file' && block.file && typeof block.file === 'object') {
      return inlinePdfFromOpenAI(block.file as Record<string, unknown>);
    }
    return undefined;
  });
}

function canonicalContentFromOpenAIResponses(value: unknown): CanonicalContentPart[] {
  if (typeof value === 'string') return value.length > 0 ? [{ type: 'text', text: value }] : [];
  if (!Array.isArray(value)) return [];
  return decodeOpenAIContentParts(value, (block) => (block.type === 'input_file' ? inlinePdfFromOpenAI(block) : undefined));
}

/** Text and `input_image` parts read the same in Chat Completions and Responses; `decodeSpecific` reads the rest. */
function decodeOpenAIContentParts(
  parts: unknown[],
  decodeSpecific: (block: Record<string, unknown>) => CanonicalContentPart | undefined,
): CanonicalContentPart[] {
  const decoded: CanonicalContentPart[] = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const block = part as Record<string, unknown>;
    let content: CanonicalContentPart | undefined;
    if (typeof block.text === 'string') content = { type: 'text', text: block.text };
    else if (block.type === 'input_image') content = canonicalImageFromUrl(block.image_url, block.detail);
    else content = decodeSpecific(block);
    if (content) decoded.push(content);
  }
  return decoded;
}

/** `original` is Responses-only; Chat Completions accepts these. */
const CHAT_IMAGE_DETAILS = new Set(['auto', 'low', 'high']);
const IMAGE_DETAILS = new Set([...CHAT_IMAGE_DETAILS, 'original']);

/** Only the header is matched, so a multi-megabyte payload never runs through a regex. */
const DATA_URL_HEADER_CHARS = 256;
const BASE64_DATA_URL_HEADER = /^data:([^;,]+)(?:;[^;,]*)*;base64,/i;

/**
 * Splits the header off a base64 `data:` URL and returns its media type in lower case and its payload
 * without whitespace, as Messages expects them. Undefined when the header is not base64 or either part is
 * empty. The payload's base64 alphabet and padding are not checked.
 */
function inlineBase64FromDataUrl(url: string): { mediaType: string; data: string } | undefined {
  const header = BASE64_DATA_URL_HEADER.exec(url.slice(0, DATA_URL_HEADER_CHARS));
  if (!header) return undefined;
  return normalizeInlineBase64(header[1], url.slice(header[0].length));
}

function normalizeInlineBase64(mediaType: unknown, data: unknown): { mediaType: string; data: string } | undefined {
  if (typeof mediaType !== 'string' || typeof data !== 'string') return undefined;
  const type = mediaType.trim().toLowerCase();
  const payload = stripWhitespace(data);
  return type.length > 0 && payload.length > 0 ? { mediaType: type, data: payload } : undefined;
}

function stripWhitespace(value: string): string {
  return value.replace(/\s+/g, '');
}

function canonicalImageFromUrl(url: unknown, detail: unknown): CanonicalContentPart | undefined {
  if (typeof url !== 'string') return undefined;
  const trimmed = url.trim();
  if (trimmed.length === 0) return undefined;
  // A `data:` URL is never sent on as a link: Messages accepts only http(s) image URLs.
  const source = /^data:/i.test(trimmed) ? inlineBase64FromDataUrl(trimmed) : { url: trimmed };
  if (!source) return undefined;
  const quality = typeof detail === 'string' && IMAGE_DETAILS.has(detail) ? { detail } : {};
  return { type: 'image', ...source, ...quality };
}

/** OpenAI file inputs need a `.pdf` filename; a Messages title is free text. */
function openAIPdf(part: Extract<CanonicalContentPart, { type: 'pdf' }>): { filename: string; file_data: string } {
  const name = part.filename?.trim() ?? '';
  const filename = name.length === 0 ? 'document.pdf' : /\.pdf$/i.test(name) ? name : `${name}.pdf`;
  return { filename, file_data: `data:application/pdf;base64,${part.data}` };
}

/** `data` is non-empty base64 already stripped of whitespace. */
function canonicalPdf(data: string, filename: unknown): CanonicalContentPart {
  const name = typeof filename === 'string' ? filename.trim() : '';
  return { type: 'pdf', data, ...(name.length > 0 ? { filename: name } : {}) };
}

function canonicalInlinePdf(inline: ReturnType<typeof normalizeInlineBase64>, filename: unknown): CanonicalContentPart | undefined {
  return inline?.mediaType === 'application/pdf' ? canonicalPdf(inline.data, filename) : undefined;
}

/** The encoded `%PDF-` header. */
const RAW_PDF_BASE64_PREFIX = 'JVBERi0';

function inlinePdfFromOpenAI(file: Record<string, unknown>): CanonicalContentPart | undefined {
  if (typeof file.file_data !== 'string') return undefined;
  const data = file.file_data.trim();
  if (/^data:/i.test(data)) return canonicalInlinePdf(inlineBase64FromDataUrl(data), file.filename);
  // Plain base64 has no media type. Check the encoded PDF header before treating it as a PDF.
  const raw = stripWhitespace(data);
  return raw.startsWith(RAW_PDF_BASE64_PREFIX) ? canonicalPdf(raw, file.filename) : undefined;
}

function canonicalImageFromAnthropicSource(source: unknown): CanonicalContentPart | undefined {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const src = source as Record<string, unknown>;
  if (src.type === 'base64') {
    const inline = normalizeInlineBase64(src.media_type, src.data);
    return inline ? { type: 'image', ...inline } : undefined;
  }
  if (src.type === 'url' && typeof src.url === 'string' && src.url.trim()) return { type: 'image', url: src.url.trim() };
  return undefined;
}

/** Messages uses the same text and media blocks in user turns and tool results. */
function anthropicContentParts(raw: unknown): CanonicalContentPart[] {
  if (!raw || typeof raw !== 'object') return [];
  const block = raw as Record<string, unknown>;
  if (block.type === 'document' && block.source && typeof block.source === 'object') {
    const source = block.source as Record<string, unknown>;
    if (source.type === 'base64') {
      const pdf = canonicalInlinePdf(normalizeInlineBase64(source.media_type, source.data), block.title);
      return pdf ? [pdf] : [];
    }
    if (source.type === 'content' && Array.isArray(source.content)) {
      return source.content.flatMap(anthropicLeafParts);
    }
    const text = source.type === 'text' ? source.data : source.type === 'content' ? source.content : undefined;
    return typeof text === 'string' && text.length > 0 ? [{ type: 'text', text }] : [];
  }
  return anthropicLeafParts(raw);
}

/** A text or image block: what a document's `content` source may hold. */
function anthropicLeafParts(raw: unknown): CanonicalContentPart[] {
  if (!raw || typeof raw !== 'object') return [];
  const block = raw as Record<string, unknown>;
  if (block.type === 'image') {
    const image = canonicalImageFromAnthropicSource(block.source);
    return image ? [image] : [];
  }
  const text = toStringContent(block);
  return text.length > 0 ? [{ type: 'text', text }] : [];
}

function anthropicToolOutput(content: unknown): CanonicalToolOutput {
  if (Array.isArray(content)) return toolOutputFromParts(content.flatMap(anthropicContentParts));
  if (content && typeof content === 'object') return toolOutputFromParts(anthropicContentParts(content));
  return toStringContent(content);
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
    if (!isNonEmptyString(text)) continue;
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

/** The call a Messages `tool_result` block answers; empty for any other block or a missing id. */
function anthropicToolResultId(raw: unknown): string {
  const block = raw as Record<string, unknown> | null | undefined;
  return block?.type === 'tool_result' && typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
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
  const hasToolResult = role === 'user' && blocks.some((raw) => anthropicToolResultId(raw).length > 0);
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
      { type: 'message', role, content: contentParts, ...reasoning.take(), ...(hasToolResult ? { sameMessageAsToolResult: true } : {}) },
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
      const callId = anthropicToolResultId(block);
      if (callId.length > 0) {
        appendItem(
          { type: 'function_call_output', callId, output: anthropicToolOutput(block.content) },
          anthropicCacheControlOf(block),
        );
      }
      continue;
    }

    if (role === 'assistant' && (block.type === 'image' || block.type === 'document')) continue;
    const parts = anthropicContentParts(block);
    for (const part of parts) contentParts.push(part);
    // A document can expand into several parts. Its breakpoint follows the last one.
    const last = parts.at(-1);
    if (last && carriesContent(last)) {
      recordPartMarker(contentParts.length - 1, anthropicCacheControlOf(block));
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
      parameters: toolParameters(tool.input_schema),
    };
    if (typeof tool.description === 'string' && tool.description.length > 0) entry.description = tool.description;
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

function normalizeChatTools(tools: unknown[]): CanonicalFunctionTool[] | undefined {
  const out: CanonicalFunctionTool[] = [];
  for (const raw of tools) {
    if (!raw || typeof raw !== 'object') continue;
    const tool = raw as Record<string, unknown>;
    if (tool.type !== 'function' || !tool.function || typeof tool.function !== 'object') continue;
    const fn = tool.function as Record<string, unknown>;
    if (typeof fn.name !== 'string' || fn.name.length === 0) continue;
    const entry: CanonicalFunctionTool = { name: fn.name, parameters: toolParameters(fn.parameters) };
    if (typeof fn.description === 'string' && fn.description.length > 0) entry.description = fn.description;
    out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

function normalizeResponsesTools(tools: unknown[]): CanonicalFunctionTool[] | undefined {
  const out: CanonicalFunctionTool[] = [];
  for (const raw of tools) {
    if (!raw || typeof raw !== 'object') continue;
    const tool = raw as Record<string, unknown>;
    if (tool.type !== 'function' || typeof tool.name !== 'string' || tool.name.length === 0) continue;
    const entry: CanonicalFunctionTool = { name: tool.name, parameters: toolParameters(tool.parameters) };
    if (typeof tool.description === 'string' && tool.description.length > 0) entry.description = tool.description;
    out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

function renderCanonicalToolsToAnthropic(
  tools: CanonicalFunctionTool[] | undefined,
): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    input_schema: tool.parameters,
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

function normalizeResponsesToolChoice(toolChoice: unknown): CanonicalToolChoice | undefined {
  if (typeof toolChoice === 'string') {
    if (toolChoice === 'auto' || toolChoice === 'none' || toolChoice === 'required') return toolChoice;
    return undefined;
  }
  if (!toolChoice || typeof toolChoice !== 'object' || Array.isArray(toolChoice)) return undefined;
  const choice = toolChoice as Record<string, unknown>;
  if (choice.type === 'function' && typeof choice.name === 'string') {
    return { type: 'function', name: choice.name };
  }
  return undefined;
}

function renderCanonicalToolChoiceToAnthropic(toolChoice: CanonicalToolChoice | undefined): unknown {
  if (toolChoice === 'required') return { type: 'any' };
  if (toolChoice === 'auto' || toolChoice === 'none') return { type: toolChoice };
  if (toolChoice?.type === 'function') return { type: 'tool', name: toolChoice.name };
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
