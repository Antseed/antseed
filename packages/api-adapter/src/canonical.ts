import {
  adapterThinkingSignature,
  anthropicStopReasonToCanonical,
  adapterThinkingTextFor,
  chatReasoningText,
  createUniqueIds,
  fitId,
  fnv1aHex,
  extractReportedUsage,
  hasReasoningText,
  chatFinishReason,
  mapFinishReasonToAnthropicStopReason,
  messagesToolId,
  openAIToolIdFromMessages,
  openAIResponsesItemStatus,
  openAIResponsesFunctionCallId,
  openAIResponsesCustomToolCallId,
  customToolInput,
  openAIResponsesMessageId,
  openAIResponsesReasoningItem,
  parseJsonSafe,
  reasoningUsageFields,
  responsesEndTurn,
  responsesFinishReason,
  responsesTerminalStatus,
  responsesReasoningTextFor,
  toStringContent,
  uniqueToolCallIds,
  chatTokenLogprobs,
  readTokenLogprobs,
  responsesTokenLogprobs,
  type ReportedUsage,
  type TokenLogprob,
} from './utils.js';
import {
  ANTHROPIC_STRICT_LIMITS,
  anthropicStrictSchemaCost,
  isAnthropicSupportedJsonSchema,
} from './anthropic-json-schema.js';
import { isPdfFileUrl } from './data-url.js';
import { isOpenAIStrictSchema } from './openai-json-schema.js';
import { requestsResponsesCachePrewarm } from './untranslatable.js';

export interface CanonicalFunctionTool {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
  /** Whether the model must keep to the schema exactly (`strict` in every API). */
  strict?: boolean;
  /**
   * The Responses tool this function stands for, when it is not a plain function: one inside a `namespace`
   * tool, or a `custom` tool. `name` is the flat name a target without namespaces or custom tools sees (see
   * normalizeResponsesTools); a call to it goes back as `origin`.
   */
  origin?: NamespacedToolName;
}

/**
 * The client's own name for a function the seller sees under another, and what kind of tool it is: a function
 * or custom tool inside a Responses `namespace` tool (Codex groups some tools so and expects calls back with the
 * namespace), a Responses `custom` tool (`custom`), whose calls go back as `custom_tool_call` items with a
 * plain-text `input`, or a Messages tool whose name is longer than an OpenAI function name may be (no
 * `namespace`).
 */
export interface NamespacedToolName {
  namespace?: string;
  name: string;
  custom?: true;
}

/** The functions a request made of its namespace and custom tools, by the flat name the seller sees. */
export type NamespacedToolNames = Record<string, NamespacedToolName>;

/** The function a seller's call to the flat `name` is for, when it was flattened out of a namespace. */
export function namespacedToolFor(namespacedTools: NamespacedToolNames | undefined, name: string): NamespacedToolName | undefined {
  return namespacedTools && Object.hasOwn(namespacedTools, name) ? namespacedTools[name] : undefined;
}

/** The flat names a request's tools were given, for mapping a seller's calls back (see `origin`). */
export function namespacedToolNames(request: CanonicalLlmRequest): NamespacedToolNames {
  // fromEntries, so a function named like an Object.prototype member is a key like any other.
  return Object.fromEntries((request.tools ?? []).flatMap((tool) => (tool.origin ? [[tool.name, { ...tool.origin }]] : [])));
}

export type CanonicalToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; name: string }
  /** Only `names` may be called: `auto` may answer without calling one, `required` must call one (OpenAI's allowed_tools). */
  | { type: 'allowed_tools'; mode: 'auto' | 'required'; names: string[] };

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

/**
 * An OpenAI explicit prompt-cache breakpoint (`prompt_cache_breakpoint`, mode `explicit`): the reusable prefix
 * ends after the part that carries it. `ttl` is its own minimum lifetime (`30m` or `12h`); without it, the
 * request's `prompt_cache_options.ttl` applies.
 */
export interface CanonicalPromptCacheBreakpoint {
  ttl?: string;
}

export type CanonicalContentPart =
  | { type: 'text'; text: string; cacheBreakpoint?: CanonicalPromptCacheBreakpoint }
  | {
    type: 'image';
    url?: string;
    mediaType?: string;
    data?: string;
    /** The OpenAI protocols' `detail` (`auto`, `low`, `high` or `original`), kept only when it is one of them; Messages has none. */
    detail?: string;
    cacheBreakpoint?: CanonicalPromptCacheBreakpoint;
  }
  | CanonicalPdfFile;

/**
 * A PDF sent inline (base64 `data`) or, from a Messages client, by `url`: the one file every protocol can
 * carry (Chat Completions takes PDFs only, and no `file_url`). A file sent by id is dropped, since only the
 * provider that stored it can resolve it, as is any file a target cannot carry.
 */
export interface CanonicalPdfFile {
  type: 'file';
  mediaType: 'application/pdf';
  data?: string;
  url?: string;
  /** The client's name for it: a Messages document's `title`, an OpenAI file's `filename`. */
  filename?: string;
  cacheBreakpoint?: CanonicalPromptCacheBreakpoint;
}

const PDF_MEDIA_TYPE = 'application/pdf';
/** The OpenAI protocols name an inline file; one from a Messages document without a title goes by this. */
const DEFAULT_PDF_FILENAME = 'document.pdf';
const MAX_ANTHROPIC_DOCUMENT_TITLE = 500;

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
  | { type: 'function_call_output'; callId: string; output: CanonicalToolOutput };

/**
 * A tool result: its text, or its parts when it carries more than text (an image or a file). Messages and Responses
 * hold the parts in the result; Chat Completions holds only text there (see renderCanonicalRequestToOpenAIChatBody).
 */
export type CanonicalToolOutput = string | CanonicalContentPart[];

/**
 * Where a Messages client's prompt prefix ends and may be cached by the seller's upstream (its `cache_control`
 * markers). Carrying the positions through canonical form lets an Anthropic client's own breakpoints survive a
 * round trip. An OpenAI client's explicit breakpoints are carried on their parts instead (see
 * CanonicalPromptCacheBreakpoint), and a request that arrived without any gets a standard set on the way out to
 * an Anthropic seller, which otherwise caches nothing (see resolveCachePlan).
 */
export interface CanonicalCacheBreakpoints {
  /** End the cacheable prefix after the system prompt. */
  instructions: boolean;
  /** End it after the tool definitions. */
  tools: boolean;
  /** Indices into `input` after which the prefix may be cached. */
  inputIndices: number[];
}

/**
 * Structured output: the answer is JSON matching `schema`, or (`json_object`, the OpenAI protocols' JSON mode)
 * any JSON. Chat Completions says it in `response_format`, Responses in `text.format`, Messages in
 * `output_config.format`, which holds only the schema: a name, a description and `strict` exist only in
 * the OpenAI protocols, and JSON mode has no Messages form, so it is dropped there.
 */
export type CanonicalResponseFormat =
  | { type: 'json_schema'; schema: Record<string, unknown>; name?: string; description?: string; strict?: boolean }
  | { type: 'json_object' };

/** The name the OpenAI protocols require of a schema, for one that came without (a Messages format). */
const DEFAULT_JSON_SCHEMA_NAME = 'response';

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
  responseFormat?: CanonicalResponseFormat;
  tools?: CanonicalFunctionTool[];
  toolChoice?: CanonicalToolChoice;
  /** Whether the model may call several tools in one answer (`parallel_tool_calls`); sent only with tools. */
  parallelToolCalls?: boolean;
  /** The client's own metadata (OpenAI protocols); each renderer copies only what its target declares. */
  metadata?: Record<string, unknown>;
  user?: string;
  promptCacheKey?: string;
  cacheBreakpoints?: CanonicalCacheBreakpoints;
  /**
   * Prewarm the prompt cache and generate nothing: a Responses `prompt_cache_options.prewarm`. Messages
   * renders it as `max_tokens: 0`; Chat Completions cannot express it (see `untranslatableRequest`).
   */
  cachePrewarm?: boolean;
  /**
   * The explicit breakpoints of the instructions (see CanonicalPromptCacheBreakpoint), each at the character
   * offset in `instructions` where the part that carried it ends, in order.
   */
  instructionBreakpoints?: Array<CanonicalPromptCacheBreakpoint & { end: number }>;
  /** The OpenAI APIs' `prompt_cache_options`: `mode` (`implicit` or `explicit`) and the request's `ttl`. */
  promptCacheOptions?: { mode?: string; ttl?: string };
  /** The OpenAI APIs' `prompt_cache_retention` (`in_memory` or `24h`), which Messages has no form for. */
  promptCacheRetention?: string;
  /** The OpenAI APIs' `moderation` settings, carried between them as the client sent them. */
  moderation?: Record<string, unknown>;
  /** A stable id of the client's end user (OpenAI's `safety_identifier`; a Messages `metadata.user_id`). */
  safetyIdentifier?: string;
  /** How long the answer should be (Chat's `verbosity`, Responses' `text.verbosity`). */
  verbosity?: string;
  /** The OpenAI APIs' `service_tier`. */
  serviceTier?: string;
  /** The answer's log probabilities were asked for (Chat's `logprobs`, Responses' `include`), with this many alternatives. */
  logprobs?: boolean;
  topLogprobs?: number;
}

/** The Responses `include` value that asks for the answer's log probabilities. */
const RESPONSES_LOGPROBS_INCLUDE = 'message.output_text.logprobs';

/** A string's length in characters (code points), as the APIs count their limits. */
function charLength(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/** OpenAI's `metadata` holds at most 16 pairs of strings, keys up to 64 characters and values up to 512. */
const OPENAI_METADATA_MAX_ENTRIES = 16;
const OPENAI_METADATA_MAX_KEY_LENGTH = 64;
const OPENAI_METADATA_MAX_VALUE_LENGTH = 512;
/** Messages' `metadata.user_id` is at most 512 characters. */
const MESSAGES_USER_ID_MAX_LENGTH = 512;
/** The OpenAI APIs' `safety_identifier` is at most 128 characters. */
const OPENAI_SAFETY_IDENTIFIER_MAX_LENGTH = 128;

/** The metadata entries an OpenAI target takes: string values that fit, in order, up to its limit. */
function openAIMetadata(metadata: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!metadata) return undefined;
  const entries = Object.entries(metadata)
    .filter((entry): entry is [string, string] => (
      charLength(entry[0]) <= OPENAI_METADATA_MAX_KEY_LENGTH
      && typeof entry[1] === 'string'
      && charLength(entry[1]) <= OPENAI_METADATA_MAX_VALUE_LENGTH
    ))
    .slice(0, OPENAI_METADATA_MAX_ENTRIES);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function openAIChatResponseFormat(format: CanonicalResponseFormat | undefined): Record<string, unknown> | undefined {
  if (!format) return undefined;
  if (format.type === 'json_object') return { type: 'json_object' };
  return { type: 'json_schema', json_schema: openAIJsonSchema(format) };
}

/**
 * The `text` object of a Responses request, or undefined when the request sets none of its fields. Every
 * field of `text` is written here, so one never overwrites another.
 */
function openAIResponsesText(request: CanonicalLlmRequest): Record<string, unknown> | undefined {
  const text: Record<string, unknown> = {};
  if (request.verbosity !== undefined) text.verbosity = request.verbosity;
  const format = request.responseFormat;
  if (format) text.format = format.type === 'json_object' ? { type: 'json_object' } : { type: 'json_schema', ...openAIJsonSchema(format) };
  return Object.keys(text).length > 0 ? text : undefined;
}

/** A schema's fields as both OpenAI protocols name them: in Chat's `json_schema` object, or flat in Responses' format. */
function openAIJsonSchema(format: Extract<CanonicalResponseFormat, { type: 'json_schema' }>): Record<string, unknown> {
  return {
    name: format.name ?? DEFAULT_JSON_SCHEMA_NAME,
    ...(format.description !== undefined ? { description: format.description } : {}),
    schema: format.schema,
    ...(format.strict !== undefined ? { strict: format.strict } : {}),
  };
}

/** The fields of a JSON schema format, wherever an OpenAI protocol holds them; json_object is JSON mode. */
function canonicalResponseFormat(type: unknown, schemaFields: unknown): CanonicalResponseFormat | undefined {
  if (type === 'json_object') return { type: 'json_object' };
  if (type !== 'json_schema' || !isPlainObject(schemaFields)) return undefined;
  const { name, description, schema, strict } = schemaFields;
  // Responses and Messages require the schema; a format without one is not carried.
  if (!isPlainObject(schema)) return undefined;
  return {
    type: 'json_schema',
    schema,
    ...(typeof name === 'string' && name.length > 0 ? { name } : {}),
    ...(typeof description === 'string' ? { description } : {}),
    ...(typeof strict === 'boolean' ? { strict } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assignToolsAndToolChoice(
  body: Record<string, unknown>,
  tools: unknown[] | undefined,
  toolChoice: unknown,
  parallelToolCalls?: boolean,
): void {
  if (!tools || tools.length === 0) return;
  body.tools = tools;
  if (toolChoice !== undefined) body.tool_choice = toolChoice;
  if (parallelToolCalls !== undefined) body.parallel_tool_calls = parallelToolCalls;
}

/** A URL the answer cites, over the characters `startIndex` to `endIndex` of its text item. */
export interface CanonicalUrlCitation {
  startIndex: number;
  endIndex: number;
  title: string;
  url: string;
}

/**
 * The Responses fields a Response repeats from the request it answers (its `tools`, `tool_choice`, ...), as the
 * client sent them. A translated answer takes them from here; without them each gets the API's default.
 */
export type ResponsesEcho = Record<string, unknown>;

export type CanonicalOutputItem =
  | {
    type: 'text';
    text: string;
    phase?: CanonicalResponseMessagePhase;
    annotations?: CanonicalUrlCitation[];
    /** The log probabilities of the text's tokens, when the client asked for them and the seller gave them. */
    logprobs?: TokenLogprob[];
  }
  // The model declined to answer: OpenAI's `refusal` (a Chat message's field, a Responses content part).
  | { type: 'refusal'; text: string }
  | {
    type: 'function_call';
    id: string;
    name: string;
    arguments: Record<string, unknown> | string;
    namespace?: string;
    /** A call to a Responses `custom` tool, which a Responses client gets as a `custom_tool_call`. */
    custom?: true;
  };

export interface CanonicalLlmResponse {
  id: string;
  model: string;
  output: CanonicalOutputItem[];
  stopReason: string | null;
  endTurn?: boolean;
  /** The model's reasoning beside its answer: a chat model's `reasoning_content`, or a Messages model's `thinking`. */
  reasoning?: string;
  /** The model the reasoning's tag names: the one the request asked for, else the seller's label. */
  reasoningModel?: string;
  usage: ReportedUsage;
  /** When the seller created the answer, in Unix seconds, when it said. */
  created?: number;
}

/** The Unix seconds a source answer names, when it names a whole number of them. */
function createdAt(value: unknown): { created?: number } {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? { created: value } : {};
}

/** The URL citations of an OpenAI text, Chat's (`{ url_citation: {...} }`) or Responses' (flat), moved by `offset` characters. */
function canonicalUrlCitations(annotations: unknown, offset = 0): CanonicalUrlCitation[] {
  if (!Array.isArray(annotations)) return [];
  return annotations.flatMap((raw): CanonicalUrlCitation[] => {
    if (!isPlainObject(raw) || raw.type !== 'url_citation') return [];
    const fields = isPlainObject(raw.url_citation) ? raw.url_citation : raw;
    const { start_index: start, end_index: end, title, url } = fields;
    if (typeof start !== 'number' || typeof end !== 'number' || typeof url !== 'string') return [];
    return [{ startIndex: start + offset, endIndex: end + offset, title: typeof title === 'string' ? title : '', url }];
  });
}

function withAnnotations(item: CanonicalOutputItem, citations: CanonicalUrlCitation[]): CanonicalOutputItem {
  if (item.type !== 'text' || citations.length === 0) return item;
  return { ...item, annotations: [...(item.annotations ?? []), ...citations] };
}

/**
 * The id of a call its seller gave none: the answer's id and the call's place in it, so no call of another
 * answer has it (a client keys tool results by id), with only the characters every API takes in an id.
 */
export function madeUpCallId(prefix: string, responseId: string, index: number): string {
  return `${prefix}_${responseId.replace(/[^a-zA-Z0-9_-]/g, '_')}_${index + 1}`;
}

/**
 * The ids a request's calls and their outputs get at a target that needs each call's id unique: a Responses
 * `call_id` is "The unique ID of the function tool call", a Messages `tool_use.id` "A unique identifier for this
 * particular tool use block". Chat Completions states no such rule for a tool call's id, so a client may reuse
 * one in a later turn (`functions.get_weather:0`). Each call gets its own id (`render`'s form of the client's,
 * made unique), and each output the id of the earliest call with its client id that no output answered yet.
 * A history whose ids are distinct keeps the ids `render` gives.
 */
function createCallIdPairing(
  render: (id: string) => string,
  take: (id: string) => string = createUniqueIds(),
): { call(id: string): string; output(id: string): string } {
  const unanswered = new Map<string, string[]>();
  const latest = new Map<string, string>();
  // An output that came before any call with its id: a call with that id later on is the one it answers.
  const early = new Map<string, string>();
  return {
    call(id) {
      const answered = early.get(id);
      early.delete(id);
      const assigned = answered ?? take(render(id));
      if (answered === undefined) unanswered.set(id, [...(unanswered.get(id) ?? []), assigned]);
      latest.set(id, assigned);
      return assigned;
    },
    output(id) {
      const open = unanswered.get(id)?.shift();
      if (open !== undefined) return open;
      const known = latest.get(id) ?? early.get(id);
      if (known !== undefined) return known;
      const assigned = take(render(id));
      early.set(id, assigned);
      return assigned;
    },
  };
}

/** The longest `call_id` a Responses request takes ("maxLength: 64", Responses create). */
const RESPONSES_CALL_ID_MAX_LENGTH = 64;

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

export function renderCanonicalRequestToOpenAIChatBody(
  request: CanonicalLlmRequest,
  options: {
    toolCallContent?: '' | null;
    groupAssistantToolCallsWithPreviousMessage?: boolean;
    /** Send an assistant turn's reasoning back as `reasoning_content`, as chat models that write it read it. */
    reasoningContent?: boolean;
  } = {},
): Record<string, unknown> {
  const messages: unknown[] = [];
  const reasoningOf = (item: { reasoning?: string }): string | undefined => (options.reasoningContent ? item.reasoning : undefined);
  if (request.instructions !== undefined && request.instructions.length > 0) {
    const parts = instructionParts(request);
    messages.push({ role: 'system', content: parts ? renderCanonicalContentToOpenAIChat(parts) : request.instructions });
  }

  // A Chat tool message holds only text. The images and files of a run of tool results follow it in one user
  // message, since no other message may come between an assistant's tool calls and their results. Each result's
  // parts are led by a line naming its call, so parallel results stay apart.
  let toolResultParts: CanonicalContentPart[] = [];
  // Parts Chat can't take (a file by URL) are dropped, and a user message left with nothing is not sent.
  const flushToolResultParts = (): void => {
    if (toolResultParts.length === 0) return;
    const content = renderCanonicalContentToOpenAIChat(toolResultParts);
    if (Array.isArray(content) && content.length > 0) messages.push({ role: 'user', content });
    toolResultParts = [];
  };

  for (const item of request.input) {
    if (item.type !== 'function_call_output') flushToolResultParts();
    if (item.type === 'message') {
      if (options.groupAssistantToolCallsWithPreviousMessage && item.role === 'assistant') {
        const previous = messages[messages.length - 1];
        const text = assistantText(item.content);
        if (isAssistantMessageWithToolCalls(previous)) {
          const existingContent = typeof previous.content === 'string' ? previous.content : '';
          previous.content = existingContent.length > 0 && text.length > 0 ? `${existingContent}\n${text}` : existingContent || text;
          addReasoningContent(previous, reasoningOf(item));
          continue;
        }
      }
      // An assistant message holds text (and refusal) only: its text parts are one answer, joined as they are.
      const content = item.role === 'assistant' ? assistantText(item.content) : renderCanonicalContentToOpenAIChat(item.content);
      // A user turn whose every part Chat can't take is not sent; one the client sent empty still is.
      if (item.role === 'user' && content === '' && item.content.some((part) => part.type !== 'text')) continue;
      messages.push({
        role: item.role,
        content,
        ...(item.role === 'assistant' && reasoningOf(item) ? { reasoning_content: item.reasoning } : {}),
      });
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
        continue;
      }
      messages.push({
        role: 'assistant',
        content: options.toolCallContent !== undefined ? options.toolCallContent : '',
        ...(reasoningOf(item) ? { reasoning_content: item.reasoning } : {}),
        tool_calls: [toolCall],
      });
      continue;
    }
    messages.push({ role: 'tool', tool_call_id: item.callId, content: toolOutputText(item.output) });
    const media = typeof item.output === 'string' ? [] : item.output.filter((part) => part.type !== 'text');
    if (media.length > 0) toolResultParts.push({ type: 'text', text: `The result of tool call ${item.callId}:` }, ...media);
  }
  flushToolResultParts();

  const body: Record<string, unknown> = {
    ...(request.model ? { model: request.model } : {}),
    messages,
    stream: request.stream,
    ...(request.stream ? { stream_options: { include_usage: true } } : {}),
  };
  // `max_tokens` on purpose, though deprecated: an upstream that refuses it says
  // so, while one that doesn't know `max_completion_tokens` can ignore the limit.
  if (typeof request.maxOutputTokens === 'number') body.max_tokens = request.maxOutputTokens;
  if (request.reasoningEffort !== undefined) body.reasoning_effort = request.reasoningEffort;
  if (typeof request.temperature === 'number') body.temperature = request.temperature;
  if (typeof request.topP === 'number') body.top_p = request.topP;
  // Chat's `stop` list has 1 to 4 items ("minItems: 1"): an empty list (a Messages `stop_sequences: []`) asks for no stop.
  if (request.stop !== undefined && !(Array.isArray(request.stop) && request.stop.length === 0)) body.stop = request.stop;
  const responseFormat = openAIChatResponseFormat(request.responseFormat);
  if (responseFormat) body.response_format = responseFormat;
  const tools = renderCanonicalToolsToOpenAIChat(request.tools);
  const toolChoice = renderCanonicalToolChoiceToOpenAIChat(request.toolChoice);
  assignToolsAndToolChoice(body, tools, toolChoice, request.parallelToolCalls);
  const metadata = openAIMetadata(request.metadata);
  if (metadata) body.metadata = metadata;
  assignOpenAIShared(body, request);
  // A tier Chat Completions does not name is left out, and the seller runs the request on its default tier.
  if (request.serviceTier && RESPONSES_ONLY_SERVICE_TIERS.has(request.serviceTier)) delete body.service_tier;
  if (request.verbosity !== undefined) body.verbosity = request.verbosity;
  // Chat takes top_logprobs only beside `logprobs: true`; a Responses top_logprobs without the logprobs include asks for nothing.
  if (request.logprobs) {
    body.logprobs = true;
    if (request.topLogprobs !== undefined) body.top_logprobs = request.topLogprobs;
  }
  if (request.user) body.user = request.user;
  // Routes the request to the cache that holds this conversation's prefix.
  // Anthropic clients have no such field, so their per-session `user_id`
  // stands in for it (see normalizeAnthropicMessagesRequestBody).
  if (request.promptCacheKey) body.prompt_cache_key = request.promptCacheKey;
  return body;
}

export function renderCanonicalRequestToOpenAIResponsesBody(
  request: CanonicalLlmRequest,
  options: { includeUser?: boolean } = {},
): Record<string, unknown> {
  const input: unknown[] = [];
  // Each of the client's calls gets one Responses call_id, the same for the call and its output, and no two
  // become one: `abc` and `fc_abc` would both be `fc_abc`, and a Chat history may reuse an id in a later turn.
  // A call_id has at most 64 characters (Responses create, `function_call_output.call_id`), and neither a Chat
  // tool call id nor a Messages tool_use id has a limit: a longer one is cut to fit, with a hash of the whole.
  const callIds = createCallIdPairing(responseFunctionCallId, createUniqueIds((id, suffix) => fitId(id, suffix, RESPONSES_CALL_ID_MAX_LENGTH)));

  for (const item of request.input) {
    if (item.type === 'message') {
      // An assistant turn goes back as an EasyInputMessage with its text as the content: the input content
      // list holds input parts only, and an output message needs an id and a status the request has none of.
      // Its text parts are one answer (a Messages reply splits at each citation), so they join with nothing between.
      input.push({
        type: 'message',
        role: item.role,
        content: item.role === 'assistant'
          ? item.content.map((part) => (part.type === 'text' ? part.text : '')).join('')
          : renderCanonicalContentToOpenAIResponses(item.content),
        ...(item.role === 'assistant' && item.phase ? { phase: item.phase } : {}),
      });
      continue;
    }
    if (item.type === 'function_call') {
      const id = callIds.call(item.id);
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
      call_id: callIds.output(item.callId),
      output: typeof item.output === 'string' ? item.output : renderCanonicalContentToOpenAIResponses(item.output),
    });
  }

  // Top-level instructions take no breakpoint (the prompt caching guide), so instructions that carry one lead the
  // input as a developer message, where the guide puts reusable instructions.
  const parts = instructionParts(request);
  if (parts) input.unshift({ type: 'message', role: 'developer', content: renderCanonicalContentToOpenAIResponses(parts) });
  const body: Record<string, unknown> = {
    ...(request.model ? { model: request.model } : {}),
    input,
    ...(request.instructions !== undefined && !parts ? { instructions: request.instructions } : {}),
    stream: request.stream,
    // A translated request carries its whole conversation and never refers back to a stored response, so
    // nothing is kept on the seller's upstream for it.
    store: false,
  };
  if (typeof request.maxOutputTokens === 'number') body.max_output_tokens = request.maxOutputTokens;
  if (request.reasoningEffort !== undefined) body.reasoning = { effort: request.reasoningEffort };
  if (typeof request.temperature === 'number') body.temperature = request.temperature;
  if (typeof request.topP === 'number') body.top_p = request.topP;
  // Responses has no stop sequences, so they are dropped here.
  const text = openAIResponsesText(request);
  if (text) body.text = text;
  const tools = renderCanonicalToolsToOpenAIResponses(request.tools);
  const toolChoice = renderCanonicalToolChoiceToOpenAIResponses(request.toolChoice);
  assignToolsAndToolChoice(body, tools, toolChoice, request.parallelToolCalls);
  // A Messages client's metadata never reaches here: its normalizer keeps only `user_id`, as `user`.
  const metadata = openAIMetadata(request.metadata);
  if (metadata) body.metadata = metadata;
  assignOpenAIShared(body, request);
  if (request.logprobs) body.include = [RESPONSES_LOGPROBS_INCLUDE];
  if (request.topLogprobs !== undefined) body.top_logprobs = request.topLogprobs;
  if (options.includeUser !== false && request.user) body.user = request.user;
  if (request.promptCacheKey) body.prompt_cache_key = request.promptCacheKey;
  return body;
}

/** The fields both OpenAI APIs name alike: moderation, the safety identifier, the service tier and prompt caching. */
function assignOpenAIShared(body: Record<string, unknown>, request: CanonicalLlmRequest): void {
  if (request.moderation) body.moderation = request.moderation;
  // A longer one (a Messages user_id may have 512 characters) is left out, as metadata that does not fit is.
  if (request.safetyIdentifier && charLength(request.safetyIdentifier) <= OPENAI_SAFETY_IDENTIFIER_MAX_LENGTH) {
    body.safety_identifier = request.safetyIdentifier;
  }
  if (request.serviceTier) body.service_tier = request.serviceTier;
  if (request.promptCacheOptions) body.prompt_cache_options = { ...request.promptCacheOptions };
  if (request.promptCacheRetention) body.prompt_cache_retention = request.promptCacheRetention;
}

/**
 * Service tiers only the Responses API names: Chat Completions' `service_tier` is `auto`, `default`, `flex`,
 * `scale`, `priority` or `fast`, and the Responses `ServiceTier` adds `ultrafast` (openai SDK types).
 */
const RESPONSES_ONLY_SERVICE_TIERS: ReadonlySet<string> = new Set(['ultrafast']);

/** An assistant turn's text for Chat Completions: its text parts, one answer, joined with nothing between them. */
function assistantText(content: CanonicalContentPart[]): string {
  return content.filter((part): part is Extract<CanonicalContentPart, { type: 'text' }> => part.type === 'text').map((part) => part.text).join('');
}

const EPHEMERAL_CACHE_CONTROL = { type: 'ephemeral' } as const;

/**
 * Below Anthropic's minimum cacheable prompt a breakpoint buys nothing, and a
 * cache write costs more than a plain read — so a synthesized breakpoint is
 * only worth placing on a prompt that is plausibly over it. Measured in
 * characters (~4 per token) against the 1024-token floor, with headroom.
 */
const MIN_SYNTHESIZED_CACHE_CHARS = 6_000;

/** A Messages `cache_control`: the default five-minute lifetime, or the one-hour one. */
type AnthropicCacheControl = { type: 'ephemeral'; ttl?: '1h' };

const ONE_HOUR_CACHE_CONTROL: AnthropicCacheControl = { type: 'ephemeral', ttl: '1h' };

/**
 * The Messages cache_control for an OpenAI breakpoint lifetime. Messages has five minutes (its default) and one
 * hour; an OpenAI lifetime (`30m`, `12h`) is a minimum, so it asks for the hour.
 */
function anthropicCacheControl(ttl: string | undefined): AnthropicCacheControl {
  return ttl !== undefined ? ONE_HOUR_CACHE_CONTROL : EPHEMERAL_CACHE_CONTROL;
}

/** A cache_control to place, held by reference so the order rule (see orderCacheLifetimes) can lengthen it. */
interface CacheMarker {
  control: AnthropicCacheControl;
}

/** Where a request to an Anthropic seller ends its cacheable prefixes, and with which lifetime. */
interface AnthropicCachePlan {
  /** Markers in the system prompt, at the character offset where each prefix ends. */
  instructions: Array<CacheMarker & { end: number }>;
  /** A marker after the tool definitions. */
  tools?: CacheMarker;
  /** Markers after the input items at these indices. */
  inputIndices: Map<number, CacheMarker>;
  /** Markers on the blocks these parts become (an OpenAI client's explicit breakpoints). */
  parts: Map<CanonicalContentPart, CacheMarker>;
}

/** OpenAI writes up to four breakpoints a request: the latest four explicit ones, or three and its implicit one. */
const OPENAI_MAX_CACHE_WRITES = 4;

/**
 * Breakpoints to render for an Anthropic seller. A request that carried its own Messages breakpoints is
 * reproduced verbatim: the client knows its prompt best. An OpenAI request's explicit breakpoints
 * (`prompt_cache_breakpoint`) go on the blocks their parts become, the latest four in `explicit` mode, or the
 * latest three and one at the end of the request (OpenAI's implicit breakpoint) in the default `implicit` mode.
 * One that carried none gets the standard pair in `implicit` mode (after the tools + system preamble, and after
 * the last turn, so the next turn reads back everything before its own input), and none in `explicit` mode:
 * "If there are no explicit breakpoints, the request does not use prompt caching" (prompt_cache_options.mode).
 */
function resolveCachePlan(request: CanonicalLlmRequest): AnthropicCachePlan {
  const plan: AnthropicCachePlan = { instructions: [], inputIndices: new Map(), parts: new Map() };
  const declared = request.cacheBreakpoints;
  if (declared && (declared.instructions || declared.tools || declared.inputIndices.length > 0)) {
    if (declared.instructions && request.instructions !== undefined) {
      plan.instructions.push({ end: request.instructions.length, control: EPHEMERAL_CACHE_CONTROL });
    }
    if (declared.tools) plan.tools = { control: EPHEMERAL_CACHE_CONTROL };
    for (const index of declared.inputIndices) plan.inputIndices.set(index, { control: EPHEMERAL_CACHE_CONTROL });
    return plan;
  }

  const requestTtl = request.promptCacheOptions?.ttl;
  const explicitMode = request.promptCacheOptions?.mode === 'explicit';
  const explicit: Array<{ end: number } | { part: CanonicalContentPart }> = [];
  const ttlOf = new Map<object, string | undefined>();
  for (const breakpoint of request.instructionBreakpoints ?? []) {
    const entry = { end: breakpoint.end };
    ttlOf.set(entry, breakpoint.ttl ?? requestTtl);
    explicit.push(entry);
  }
  for (const item of request.input) {
    if (item.type !== 'message') continue;
    for (const part of item.content) {
      if (!part.cacheBreakpoint || !rendersAnthropicBlock(part)) continue;
      const entry = { part };
      ttlOf.set(entry, part.cacheBreakpoint.ttl ?? requestTtl);
      explicit.push(entry);
    }
  }
  const kept = explicit.slice(-(explicitMode ? OPENAI_MAX_CACHE_WRITES : OPENAI_MAX_CACHE_WRITES - 1));
  for (const entry of kept) {
    const marker = { control: anthropicCacheControl(ttlOf.get(entry)) };
    if ('part' in entry) plan.parts.set(entry.part, marker);
    else plan.instructions.push({ ...marker, end: entry.end });
  }
  if (explicitMode) return orderCacheLifetimes(request, plan);

  const instructionsLength = request.instructions?.length ?? 0;
  const inputLength = request.input.reduce((total, item) => (
    total + (item.type === 'message' ? textFromCanonicalContent(item.content).length : item.type === 'function_call_output' ? toolOutputText(item.output).length : 0)
  ), 0);
  // A prewarm (max_tokens 0) is sent only to write the cache, which Messages writes only at a
  // breakpoint: it always gets one, whatever its length (tool definitions are not counted above).
  if (!request.cachePrewarm && instructionsLength + inputLength < MIN_SYNTHESIZED_CACHE_CHARS) return orderCacheLifetimes(request, plan);

  const last = request.input.length - 1;
  if (kept.length > 0) {
    if (last >= 0) plan.inputIndices.set(last, { control: anthropicCacheControl(requestTtl) });
    return orderCacheLifetimes(request, plan);
  }
  // Tools sit before the system prompt in Anthropic's prefix order, so one
  // marker after the system prompt already covers both.
  if (instructionsLength > 0) plan.instructions.push({ end: instructionsLength, control: anthropicCacheControl(requestTtl) });
  else if ((request.tools?.length ?? 0) > 0) plan.tools = { control: anthropicCacheControl(requestTtl) };
  if (last >= 0) plan.inputIndices.set(last, { control: anthropicCacheControl(requestTtl) });
  return orderCacheLifetimes(request, plan);
}

/**
 * Messages requires a longer-lived cache entry to come before a shorter one: "a 1-hour cache entry must appear
 * before any 5-minute cache entries" (prompt caching, mixing TTLs). Each marker before a one-hour marker gets the
 * hour too, in Messages' prefix order: tools, system, then the messages.
 */
function orderCacheLifetimes(request: CanonicalLlmRequest, plan: AnthropicCachePlan): AnthropicCachePlan {
  const ordered: CacheMarker[] = [
    ...(plan.tools ? [plan.tools] : []),
    ...[...plan.instructions].sort((a, b) => a.end - b.end),
  ];
  for (const [index, item] of request.input.entries()) {
    if (item.type === 'message') {
      for (const part of item.content) {
        const marker = plan.parts.get(part);
        if (marker) ordered.push(marker);
      }
    }
    const marker = plan.inputIndices.get(index);
    if (marker) ordered.push(marker);
  }
  let laterHour = false;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const marker = ordered[i]!;
    if (marker.control.ttl === '1h') laterHour = true;
    else if (laterHour) marker.control = ONE_HOUR_CACHE_CONTROL;
  }
  return plan;
}

/** Whether a part becomes a Messages block (see renderCanonicalContentToAnthropic), which can carry a cache_control. */
function rendersAnthropicBlock(part: CanonicalContentPart): boolean {
  if (part.type === 'text') return part.text.length > 0;
  if (part.type === 'file') return part.data !== undefined || part.url !== undefined;
  return Boolean(part.data && part.mediaType) || Boolean(part.url);
}

/**
 * The system prompt as Messages text blocks, split where its cache markers are, each block that ends at one
 * carrying it; the plain string when it has none.
 */
function anthropicSystem(instructions: string, markers: AnthropicCachePlan['instructions']): string | Array<Record<string, unknown>> {
  if (markers.length === 0) return instructions;
  const blocks: Array<Record<string, unknown>> = [];
  let start = 0;
  for (const { end, control } of [...markers].sort((a, b) => a.end - b.end)) {
    if (end > start && end <= instructions.length) {
      blocks.push({ type: 'text', text: instructions.slice(start, end), cache_control: control });
      start = end;
    } else if (end === start && blocks.length > 0) {
      blocks[blocks.length - 1]!.cache_control = control;
    }
  }
  if (start < instructions.length) blocks.push({ type: 'text', text: instructions.slice(start) });
  return blocks;
}

export function renderCanonicalRequestToAnthropicMessagesBody(source: CanonicalLlmRequest): Record<string, unknown> {
  let request = source;
  const messages: Array<{ role: 'user' | 'assistant'; content: unknown[] }> = [];
  const plan = resolveCachePlan(request);
  // Each call's tool_use id is its own, and each result names the call it answers (see createCallIdPairing).
  const toolIds = createCallIdPairing(messagesToolId);

  const appendBlock = (role: 'user' | 'assistant', block: Record<string, unknown>): void => {
    const previous = messages[messages.length - 1];
    if (previous?.role === role) {
      previous.content.push(block);
      return;
    }
    messages.push({ role, content: [block] });
  };

  const markLastBlock = (control: AnthropicCacheControl): void => {
    const lastMessage = messages[messages.length - 1];
    const lastBlock = lastMessage?.content[lastMessage.content.length - 1];
    if (lastBlock && typeof lastBlock === 'object') {
      (lastBlock as Record<string, unknown>).cache_control = control;
    }
  };

  for (const [index, item] of request.input.entries()) {
    if (item.type === 'message') {
      for (const part of renderCanonicalContentToAnthropic(item.content, plan.parts)) appendBlock(item.role, part);
    } else if (item.type === 'function_call') {
      appendBlock('assistant', {
        type: 'tool_use',
        id: toolIds.call(item.id),
        name: item.name,
        input: parseToolArguments(item.arguments),
      });
    } else {
      appendBlock('user', {
        type: 'tool_result',
        tool_use_id: toolIds.output(item.callId),
        content: typeof item.output === 'string' ? item.output : renderCanonicalContentToAnthropic(item.output),
      });
    }
    const marker = plan.inputIndices.get(index);
    if (marker) markLastBlock(marker.control);
  }

  // A request that is only instructions (a Responses `instructions` with no input) has them as its one turn:
  // Messages answers a user turn, and a request without one is refused.
  if (messages.length === 0 && request.instructions !== undefined && request.instructions.trim().length > 0) {
    const system = anthropicSystem(request.instructions, plan.instructions);
    messages.push({ role: 'user', content: typeof system === 'string' ? [{ type: 'text', text: system }] : system });
    request = { ...request, instructions: undefined };
  }
  const body: Record<string, unknown> = {
    ...(request.model ? { model: request.model } : {}),
    messages,
    stream: request.stream,
  };
  if (request.instructions !== undefined) body.system = anthropicSystem(request.instructions, plan.instructions);
  body.max_tokens = request.cachePrewarm
    ? 0
    : typeof request.maxOutputTokens === 'number'
      ? request.maxOutputTokens
      : DEFAULT_ANTHROPIC_MAX_TOKENS;
  // The effort and the format share `output_config`, so both go into one object.
  const outputConfig: Record<string, unknown> = {};
  if (request.reasoningEffort !== undefined) {
    const { output_config: effortConfig, ...effortFields } = anthropicReasoningEffortFields(request.reasoningEffort);
    Object.assign(body, effortFields);
    if (isPlainObject(effortConfig)) Object.assign(outputConfig, effortConfig);
  }
  // Only a schema Anthropic accepts, and never with a prefilled assistant turn, which Anthropic does not take
  // beside a format: either would turn an answerable request into a 400, so the format is dropped instead.
  let formatSchema: Record<string, unknown> | undefined;
  if (
    request.responseFormat?.type === 'json_schema'
    && messages[messages.length - 1]?.role !== 'assistant'
    && isAnthropicSupportedJsonSchema(request.responseFormat.schema)
  ) {
    formatSchema = request.responseFormat.schema;
    outputConfig.format = { type: 'json_schema', schema: formatSchema };
  }
  if (Object.keys(outputConfig).length > 0) body.output_config = outputConfig;
  if (typeof request.temperature === 'number') body.temperature = request.temperature;
  if (typeof request.topP === 'number') body.top_p = request.topP;
  if (request.stop !== undefined) body.stop_sequences = Array.isArray(request.stop) ? request.stop : [request.stop];
  // Allowed tools are the only tools a Messages seller is offered.
  const choice = request.toolChoice;
  const allowed = typeof choice === 'object' && choice.type === 'allowed_tools' ? new Set(choice.names) : null;
  const tools = renderCanonicalToolsToAnthropic(allowed ? request.tools?.filter((tool) => allowed.has(tool.name)) : request.tools, formatSchema);
  if (tools && plan.tools) {
    const lastTool = tools[tools.length - 1];
    if (lastTool) lastTool.cache_control = plan.tools.control;
  }
  const toolChoice = renderCanonicalToolChoiceToAnthropic(request.toolChoice, request.parallelToolCalls);
  assignToolsAndToolChoice(body, tools, toolChoice);
  // Messages metadata has one field, `user_id`; the client's other metadata has no place there.
  const userId = request.user ?? request.safetyIdentifier;
  if (userId && charLength(userId) <= MESSAGES_USER_ID_MAX_LENGTH) body.metadata = { user_id: userId };
  return body;
}

export function normalizeAnthropicMessagesRequestBody(body: Record<string, unknown>): CanonicalLlmRequest {
  const request: CanonicalLlmRequest = {
    model: modelFromBody(body),
    stream: body.stream === true,
    input: [],
  };

  const breakpoints: CanonicalCacheBreakpoints = { instructions: false, tools: false, inputIndices: [] };
  // The top-level prompt leads; system messages sent among the turns follow it (see placeInstructionMessages).
  const system = body.system !== undefined ? toStringContent(body.system) : '';
  if (system.length > 0) request.instructions = system;

  const instructionMessages: InstructionMessage[] = [];
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const rawMessage of messages) {
    if (!rawMessage || typeof rawMessage !== 'object') continue;
    const message = rawMessage as Record<string, unknown>;
    // The Messages API takes a system message among the turns too (mid-conversation system messages); it is an
    // instruction, as in the other protocols. Only its text is carried: its tool_addition and tool_removal blocks
    // would change the request's tools, and are dropped.
    if (message.role === 'system') {
      const text = toStringContent(message.content);
      instructionMessages.push({ itemsBefore: request.input.length, content: text.length > 0 ? [{ type: 'text', text }] : [] });
      continue;
    }
    const role = message.role === 'assistant' ? 'assistant' : 'user';

    if (Array.isArray(message.content)) {
      const cached = appendAnthropicContentBlocks(request.input, role, message.content, request.model);
      // Blocks coalesce into items, so the marker lands on the item the
      // message ends with — the position a client's breakpoint means.
      if (cached && request.input.length > 0) breakpoints.inputIndices.push(request.input.length - 1);
      continue;
    }

    const text = toStringContent(message.content);
    if (text.length > 0) {
      request.input.push({ type: 'message', role, content: [{ type: 'text', text }] });
    }
  }
  placeInstructionMessages(request, instructionMessages);

  breakpoints.instructions = hasAnthropicCacheControl(body.system);
  breakpoints.tools = hasAnthropicCacheControl(body.tools);
  if (breakpoints.instructions || breakpoints.tools || breakpoints.inputIndices.length > 0) {
    request.cacheBreakpoints = breakpoints;
  }
  if (typeof body.max_tokens === 'number') request.maxOutputTokens = body.max_tokens;
  const reasoningEffort = reasoningEffortFromAnthropic(body);
  if (reasoningEffort !== undefined) request.reasoningEffort = reasoningEffort;
  if (typeof body.temperature === 'number') request.temperature = body.temperature;
  if (typeof body.top_p === 'number') request.topP = body.top_p;
  if (Array.isArray(body.stop_sequences)) request.stop = body.stop_sequences as string[];
  // `output_format` is the deprecated name of `output_config.format`, which wins when both are there.
  const configFormat = isPlainObject(body.output_config) ? body.output_config.format : undefined;
  const outputFormat = configFormat !== undefined && configFormat !== null ? configFormat : body.output_format;
  // Only a schema is a Messages format; the OpenAI protocols get it under the default name. A Messages format is
  // a guarantee ("constrained decoding", the structured outputs guide), which OpenAI gives only with `strict: true`:
  // it goes strict wherever strict mode takes the schema (see isOpenAIStrictSchema), with strict unset elsewhere.
  const responseFormat = isPlainObject(outputFormat) && outputFormat.type === 'json_schema'
    ? canonicalResponseFormat('json_schema', {
      schema: outputFormat.schema,
      ...(isPlainObject(outputFormat.schema) && isOpenAIStrictSchema(outputFormat.schema) ? { strict: true } : {}),
    })
    : undefined;
  if (responseFormat) request.responseFormat = responseFormat;
  const tools = normalizeAnthropicTools(body.tools);
  if (tools) request.tools = tools;
  const toolChoice = normalizeAnthropicToolChoice(body.tool_choice);
  // A choice of a tool that was dropped (a typed tool, see normalizeAnthropicTools) would name no tool the seller has.
  if (toolChoice !== undefined && (typeof toolChoice === 'string' || (toolChoice.type === 'function' && tools?.some((tool) => tool.name === toolChoice.name)))) {
    request.toolChoice = toolChoice;
  }
  // Messages says "one tool call at a time" on its tool_choice; the other standards, with parallel_tool_calls.
  if ((body.tool_choice as Record<string, unknown> | null | undefined)?.disable_parallel_tool_use === true) request.parallelToolCalls = false;
  // Messages metadata has only `user_id`, which is the OpenAI protocols' `user`: nothing else in it is carried.
  if (isPlainObject(body.metadata) && typeof body.metadata.user_id === 'string') {
    request.user = body.metadata.user_id;
    // The Messages user id identifies the end user, as the OpenAI APIs' safety_identifier does.
    request.safetyIdentifier = body.metadata.user_id;
  }
  if (request.user === undefined && typeof body.user === 'string') request.user = body.user;
  if (request.user !== undefined) request.promptCacheKey = request.user;
  shortenLongToolNames(request);
  return request;
}

/**
 * Gives each function whose name is longer than an OpenAI function name may be (a Messages tool name may have
 * 128 characters, an OpenAI one 64) a short name of its own, everywhere the request names it: its tool, the
 * calls in its history and its tool choice. The tool keeps the client's name as its `origin`, so a seller's
 * call goes back under it.
 */
function shortenLongToolNames(request: CanonicalLlmRequest): void {
  const long = new Set<string>();
  for (const tool of request.tools ?? []) if (tool.name.length > MAX_FUNCTION_NAME_LENGTH) long.add(tool.name);
  for (const item of request.input) if (item.type === 'function_call' && item.name.length > MAX_FUNCTION_NAME_LENGTH) long.add(item.name);
  if (long.size === 0) return;
  const taken = new Set([...(request.tools ?? []).map((tool) => tool.name), ...request.input.flatMap((item) => (item.type === 'function_call' ? [item.name] : []))]);
  const short = new Map<string, string>();
  for (const name of long) {
    let candidate = shortToolName(name);
    for (let n = 2; taken.has(candidate); n++) candidate = shortToolName(name, `_${n}`);
    taken.add(candidate);
    short.set(name, candidate);
  }
  request.tools = request.tools?.map((tool) => (short.has(tool.name) ? { ...tool, name: short.get(tool.name)!, origin: { name: tool.name } } : tool));
  request.input = request.input.map((item) => (item.type === 'function_call' && short.has(item.name) ? { ...item, name: short.get(item.name)! } : item));
  const choice = request.toolChoice;
  if (choice && typeof choice === 'object' && choice.type === 'function' && short.has(choice.name)) {
    request.toolChoice = { ...choice, name: short.get(choice.name)! };
  }
}

/** A long function name cut to fit, with a hash of the whole name so two that share their start stay apart. */
function shortToolName(name: string, suffix = ''): string {
  const tail = `_${fnv1aHex(name)}${suffix}`;
  return name.slice(0, MAX_FUNCTION_NAME_LENGTH - tail.length) + tail;
}

export function normalizeOpenAIChatRequestBody(body: Record<string, unknown>): CanonicalLlmRequest {
  const request: CanonicalLlmRequest = {
    model: typeof body.model === 'string' && body.model.trim().length > 0 ? body.model.trim() : null,
    stream: body.stream === true,
    input: [],
  };

  const messages = Array.isArray(body.messages) ? body.messages : [];
  // Read first: a custom tool's call in the history goes to the seller under the function name its tool has here.
  // A plain function the history called keeps its name, so no custom tool takes it.
  const historyNames = chatFunctionCallNames(messages);
  if (Array.isArray(body.tools)) request.tools = normalizeChatTools(body.tools, historyNames);
  // The legacy `functions` are plain functions, offered when the request has no `tools`.
  else if (Array.isArray(body.functions)) request.tools = normalizeChatTools(body.functions.map((fn) => ({ type: 'function', function: fn })), historyNames);
  const flatName = flatToolNamer(request.tools, historyNames);

  const instructionMessages: InstructionMessage[] = [];
  // The legacy `function_call` turns carry no id: each gets one here, and a `function` message answers the
  // latest call of its name that has no answer yet.
  const legacyCalls: Array<{ id: string; name: string; answered: boolean }> = [];
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue;
    const msg = raw as Record<string, unknown>;
    const role = typeof msg.role === 'string' ? msg.role : '';

    if (role === 'function') {
      const name = typeof msg.name === 'string' ? msg.name : '';
      const call = [...legacyCalls].reverse().find((candidate) => !candidate.answered && candidate.name === name);
      if (call) call.answered = true;
      request.input.push({ type: 'function_call_output', callId: call?.id ?? `call_legacy_${name}`, output: textFromContent(msg.content) });
      continue;
    }

    if (role === 'assistant' && !Array.isArray(msg.tool_calls) && isPlainObject(msg.function_call)) {
      const text = textFromContent(msg.content) + (typeof msg.refusal === 'string' ? msg.refusal : '');
      if (text.length > 0) request.input.push({ type: 'message', role: 'assistant', content: [{ type: 'text', text }] });
      const fn = msg.function_call;
      const name = typeof fn.name === 'string' ? fn.name : '';
      const id = `call_legacy_${legacyCalls.length + 1}`;
      legacyCalls.push({ id, name, answered: false });
      request.input.push({ type: 'function_call', id, name, arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}) });
      continue;
    }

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
      const text = textFromContent(msg.content) + (typeof msg.refusal === 'string' ? msg.refusal : '');
      if (text.length > 0) request.input.push({ type: 'message', role: 'assistant', content: [{ type: 'text', text }] });
      for (const [index, rawToolCall] of (msg.tool_calls as unknown[]).entries()) {
        if (!rawToolCall || typeof rawToolCall !== 'object') continue;
        const toolCall = rawToolCall as Record<string, unknown>;
        const id = typeof toolCall.id === 'string' && toolCall.id.length > 0 ? toolCall.id : `call_${index + 1}`;
        // A call to a custom tool goes to the seller as a call to the function its tool is there: its plain-text
        // input becomes that function's one argument.
        if (toolCall.type === 'custom' && isPlainObject(toolCall.custom)) {
          const { name, input } = toolCall.custom;
          request.input.push({
            type: 'function_call',
            id,
            name: flatName(undefined, typeof name === 'string' ? name : '', true),
            arguments: JSON.stringify({ [CUSTOM_TOOL_INPUT]: typeof input === 'string' ? input : '' }),
          });
          continue;
        }
        const fn = toolCall.function && typeof toolCall.function === 'object'
          ? toolCall.function as Record<string, unknown>
          : {};
        request.input.push({
          type: 'function_call',
          id,
          name: typeof fn.name === 'string' ? fn.name : '',
          arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        });
      }
      continue;
    }

    if (role === 'user' || role === 'assistant') {
      const content = canonicalContentFromOpenAIChat(msg.content);
      // An assistant's refusal in the history stays in the conversation as what it said.
      if (role === 'assistant' && typeof msg.refusal === 'string' && msg.refusal.length > 0) content.push({ type: 'text', text: msg.refusal });
      request.input.push({ type: 'message', role, content });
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
  if (isPlainObject(body.response_format)) {
    const responseFormat = canonicalResponseFormat(body.response_format.type, body.response_format.json_schema);
    if (responseFormat) request.responseFormat = responseFormat;
  }
  const toolChoice = normalizeChatToolChoice(body.tool_choice !== undefined ? body.tool_choice : legacyFunctionChoice(body.function_call), flatName, request.tools);
  if (toolChoice !== undefined) request.toolChoice = toolChoice;
  if (typeof body.parallel_tool_calls === 'boolean') request.parallelToolCalls = body.parallel_tool_calls;
  if (body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)) {
    request.metadata = body.metadata as Record<string, unknown>;
  }
  if (typeof body.user === 'string') request.user = body.user;
  if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.length > 0) {
    request.promptCacheKey = body.prompt_cache_key;
  }
  readOpenAIShared(request, body);
  if (typeof body.verbosity === 'string') request.verbosity = body.verbosity;
  if (body.logprobs === true) request.logprobs = true;
  if (typeof body.top_logprobs === 'number') request.topLogprobs = body.top_logprobs;
  return request;
}

/** The fields both OpenAI APIs name alike (see assignOpenAIShared). */
function readOpenAIShared(request: CanonicalLlmRequest, body: Record<string, unknown>): void {
  if (isPlainObject(body.moderation)) request.moderation = body.moderation;
  if (typeof body.safety_identifier === 'string' && body.safety_identifier.length > 0) request.safetyIdentifier = body.safety_identifier;
  if (typeof body.service_tier === 'string' && body.service_tier.length > 0) request.serviceTier = body.service_tier;
  // Both APIs take `mode` and `ttl`; a Responses prewarm is read on its own (cachePrewarm), and a comparison
  // response id refers to a response its provider stores (see untranslatableRequest).
  if (isPlainObject(body.prompt_cache_options)) {
    const { mode, ttl } = body.prompt_cache_options;
    const options = {
      ...(typeof mode === 'string' && mode.length > 0 ? { mode } : {}),
      ...(typeof ttl === 'string' && ttl.length > 0 ? { ttl } : {}),
    };
    if (Object.keys(options).length > 0) request.promptCacheOptions = options;
  }
  if (typeof body.prompt_cache_retention === 'string' && body.prompt_cache_retention.length > 0) {
    request.promptCacheRetention = body.prompt_cache_retention;
  }
}

/** The legacy `function_call` choice as the `tool_choice` it stands for. */
function legacyFunctionChoice(choice: unknown): unknown {
  if (choice === 'auto' || choice === 'none') return choice;
  if (isPlainObject(choice) && typeof choice.name === 'string') return { type: 'function', function: { name: choice.name } };
  return undefined;
}

export function normalizeOpenAIResponsesRequestBody(body: Record<string, unknown>): CanonicalLlmRequest {
  const request: CanonicalLlmRequest = {
    model: typeof body.model === 'string' && body.model.trim().length > 0 ? body.model.trim() : null,
    stream: body.stream === true,
    input: [],
  };
  if (typeof body.instructions === 'string') appendInstructions(request, body.instructions);
  // Read first: a namespace call in the history goes to the seller under the flat name its tool has here. A plain
  // function the history called keeps its name, so no namespace function takes it, offered or retired.
  const historyNames = plainFunctionCallNames(body.input);
  if (Array.isArray(body.tools)) request.tools = normalizeResponsesTools(body.tools, historyNames);
  const flatName = flatToolNamer(request.tools, historyNames);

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
      if (type !== 'function_call' && type !== 'custom_tool_call' && typeof msg.role !== 'string') reasoning.take();

      // A custom tool's output is a tool result like a function's. One that names only its tool (call_id is
      // optional) answers the latest call of that name that has no answer yet.
      if (type === 'function_call_output' || type === 'custom_tool_call_output') {
        request.input.push({
          type: 'function_call_output',
          callId: typeof msg.call_id === 'string' && msg.call_id.length > 0 ? msg.call_id : callIdByName(request.input, msg.name, msg.namespace, flatName),
          output: typeof msg.output === 'string' ? msg.output : toolOutputFromParts(canonicalContentFromOpenAIResponses(msg.output)),
        });
        continue;
      }

      if (type === 'function_call') {
        const name = typeof msg.name === 'string' ? msg.name : '';
        request.input.push({
          type: 'function_call',
          id: typeof msg.call_id === 'string' && msg.call_id.length > 0
            ? msg.call_id : (typeof msg.id === 'string' ? msg.id : ''),
          name: typeof msg.namespace === 'string' && msg.namespace.length > 0
            ? flatName(msg.namespace, name)
            : name,
          arguments: typeof msg.arguments === 'string' ? msg.arguments : JSON.stringify(msg.arguments ?? {}),
          ...reasoning.take(),
        });
        continue;
      }

      // A call to a custom tool goes to the seller as a call to the function its tool is there: its plain-text
      // input becomes that function's one argument.
      if (type === 'custom_tool_call') {
        const name = typeof msg.name === 'string' ? msg.name : '';
        request.input.push({
          type: 'function_call',
          id: typeof msg.call_id === 'string' && msg.call_id.length > 0
            ? msg.call_id : (typeof msg.id === 'string' ? msg.id : ''),
          name: flatName(typeof msg.namespace === 'string' && msg.namespace.length > 0 ? msg.namespace : undefined, name, true),
          arguments: JSON.stringify({ [CUSTOM_TOOL_INPUT]: typeof msg.input === 'string' ? msg.input : '' }),
          ...reasoning.take(),
        });
        continue;
      }

      // Codex interleaves reasoning/local_shell_call items with messages. They
      // have no role, and turning them into empty messages would separate a
      // function_call from its output.
      if (type !== 'message' && typeof msg.role !== 'string') continue;

      if (isInstructionRole(msg.role)) {
        instructionMessages.push({ itemsBefore: request.input.length, content: canonicalContentFromOpenAIResponses(msg.content) });
        continue;
      }

      const role = msg.role === 'assistant' ? 'assistant' : 'user';
      const content = canonicalContentFromOpenAIResponses(msg.content);
      // An item with a role and no type is a message (EasyInputMessage's `type` is optional), kept when it
      // carries something, such as only an image. Other non-message items (reasoning, web_search_call, ...)
      // carry no renderable text — dropping them avoids injecting empty user messages mid-history.
      if (type === '' && !content.some(carriesContent)) continue;
      if (type !== 'message' && type !== '' && textFromCanonicalContent(content).length === 0) continue;
      const phase = role === 'assistant' ? normalizeResponseMessagePhase(msg.phase) : undefined;
      const turnReasoning = reasoning.take();
      request.input.push({ type: 'message', role, content, ...(phase ? { phase } : {}), ...(role === 'assistant' ? turnReasoning : {}) });
    }
  }
  placeInstructionMessages(request, instructionMessages);

  if (typeof body.max_output_tokens === 'number') request.maxOutputTokens = body.max_output_tokens;
  if (requestsResponsesCachePrewarm(body)) request.cachePrewarm = true;
  if (body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning)) {
    const effort = (body.reasoning as Record<string, unknown>).effort;
    if (typeof effort === 'string' && effort.length > 0) {
      request.reasoningEffort = effort;
    }
  }
  if (typeof body.temperature === 'number') request.temperature = body.temperature;
  if (typeof body.top_p === 'number') request.topP = body.top_p;
  if (typeof body.stop === 'string' || Array.isArray(body.stop)) request.stop = body.stop as string | string[];
  const textFormat = isPlainObject(body.text) ? body.text.format : undefined;
  if (isPlainObject(textFormat)) {
    const responseFormat = canonicalResponseFormat(textFormat.type, textFormat);
    if (responseFormat) request.responseFormat = responseFormat;
  }
  const toolChoice = normalizeResponsesToolChoice(body.tool_choice, flatName, request.tools);
  if (toolChoice !== undefined) request.toolChoice = toolChoice;
  if (typeof body.parallel_tool_calls === 'boolean') request.parallelToolCalls = body.parallel_tool_calls;
  if (body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)) {
    request.metadata = body.metadata as Record<string, unknown>;
  }
  if (typeof body.user === 'string') request.user = body.user;
  if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.length > 0) {
    request.promptCacheKey = body.prompt_cache_key;
  }
  readOpenAIShared(request, body);
  if (isPlainObject(body.text) && typeof body.text.verbosity === 'string') request.verbosity = body.text.verbosity;
  if (Array.isArray(body.include) && body.include.includes(RESPONSES_LOGPROBS_INCLUDE)) request.logprobs = true;
  if (typeof body.top_logprobs === 'number') request.topLogprobs = body.top_logprobs;
  return request;
}

/** The id of the latest call to the tool `name` (in `namespace`) that no output answers yet, or ''. */
function callIdByName(input: CanonicalInputItem[], name: unknown, namespace: unknown, flatName: FlatToolNamer): string {
  if (typeof name !== 'string' || name.length === 0) return '';
  const flat = typeof namespace === 'string' && namespace.length > 0 ? flatName(namespace, name) : name;
  const answered = new Set(input.flatMap((item) => (item.type === 'function_call_output' ? [item.callId] : [])));
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i]!;
    if (item.type === 'function_call' && item.name === flat && !answered.has(item.id)) return item.id;
  }
  return '';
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

  // A seller that sends the content as parts sends one answer in pieces: they join as they are, as a
  // Responses message's parts do, with no separator the model never wrote.
  const text = Array.isArray(message.content) ? textFromResponsesContent(message.content) : toStringContent(message.content);
  const reasoning = chatReasoningText(message);
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const output: CanonicalOutputItem[] = [];
  if (text.length > 0) {
    const logprobs = isPlainObject(firstChoice.logprobs) ? readTokenLogprobs(firstChoice.logprobs.content) : [];
    output.push(withAnnotations({
      type: 'text',
      text,
      phase: toolCalls.length > 0 ? 'commentary' : undefined,
      ...(logprobs.length > 0 ? { logprobs } : {}),
    }, canonicalUrlCitations(message.annotations)));
  }
  const refusal = (typeof message.refusal === 'string' ? message.refusal : '') + refusalFromResponsesContent(message.content);
  if (refusal.length > 0) output.push({ type: 'refusal', text: refusal });
  const sellerIdOf = (toolCall: unknown): string => {
    const id = toolCall && typeof toolCall === 'object' ? (toolCall as Record<string, unknown>).id : undefined;
    return typeof id === 'string' ? id : '';
  };
  // A call that came without an id gets a made-up one no other call of the answer has.
  const takeMadeUp = createUniqueIds();
  for (const toolCall of toolCalls) {
    const id = sellerIdOf(toolCall);
    if (id.length > 0) takeMadeUp(id);
  }
  for (const [index, rawToolCall] of toolCalls.entries()) {
    if (!rawToolCall || typeof rawToolCall !== 'object') continue;
    const toolCall = rawToolCall as Record<string, unknown>;
    const fn = toolCall.function && typeof toolCall.function === 'object'
      ? toolCall.function as Record<string, unknown>
      : {};
    const sellerId = sellerIdOf(toolCall);
    output.push({
      type: 'function_call',
      id: sellerId.length > 0 ? sellerId : takeMadeUp(madeUpCallId('call', id, index)),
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
    endTurn: responsesEndTurn(output.filter((item) => item.type === 'function_call').length, stopReason),
    ...(hasReasoningText(reasoning) ? { reasoning, reasoningModel: fallbacks.requestedModel || model } : {}),
    usage,
    ...createdAt(body.created),
  };
}

export function normalizeOpenAIResponsesResponseBody(
  body: Record<string, unknown>,
  fallbacks: { id: string; model: string; requestedModel?: string | null },
): CanonicalLlmResponse {
  const id = typeof body.id === 'string' && body.id.length > 0 ? body.id : fallbacks.id;
  const model = typeof body.model === 'string' && body.model.length > 0 ? body.model : fallbacks.model;
  const output: CanonicalOutputItem[] = [];

  const items = Array.isArray(body.output) ? body.output : [];
  const thoughts: string[] = [];
  // A call the seller marks incomplete was cut, whatever the answer's status says.
  let cutCall = false;
  for (const itemRaw of items) {
    if (!itemRaw || typeof itemRaw !== 'object') continue;
    const item = itemRaw as Record<string, unknown>;
    if (item.type === 'reasoning') {
      // The seller's own reasoning: its full text when it gives it, else its summary.
      const text = reasoningTextOfItem(item);
      if (hasReasoningText(text)) thoughts.push(text);
      continue;
    }
    if (item.type === 'message') {
      // Each part in the order the seller wrote it: adjacent text parts are one text, a refusal between them its own.
      const phase = normalizeResponseMessagePhase(item.phase);
      let current: CanonicalOutputItem | undefined;
      for (const part of Array.isArray(item.content) ? item.content : typeof item.content === 'string' ? [{ type: 'output_text', text: item.content }] : []) {
        if (!isPlainObject(part)) continue;
        if (part.type === 'refusal') {
          if (typeof part.refusal !== 'string' || part.refusal.length === 0) continue;
          if (current?.type === 'refusal') current.text += part.refusal;
          else output.push(current = { type: 'refusal', text: part.refusal });
          continue;
        }
        if (typeof part.text !== 'string') continue;
        const logprobs = readTokenLogprobs(part.logprobs);
        if (current?.type === 'text') {
          const joined = [...(current.logprobs ?? []), ...logprobs];
          const merged = withAnnotations({ ...current, text: current.text + part.text, ...(joined.length > 0 ? { logprobs: joined } : {}) }, canonicalUrlCitations(part.annotations, current.text.length));
          output[output.length - 1] = merged;
          current = merged;
        } else if (part.text.length > 0) {
          output.push(current = withAnnotations({ type: 'text', text: part.text, ...(phase ? { phase } : {}), ...(logprobs.length > 0 ? { logprobs } : {}) }, canonicalUrlCitations(part.annotations)));
        }
      }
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
      if (item.status === 'incomplete') cutCall = true;
    }
  }

  const usage = extractReportedUsage(body, 'openai-responses');
  const stopReason = cutCall
    ? 'length'
    : responsesFinishReason(body, output.some((item) => item.type === 'function_call'));
  const reasoning = thoughts.join('\n');
  return {
    id,
    model,
    output,
    stopReason,
    ...(reasoning.length > 0 ? { reasoning, reasoningModel: fallbacks.requestedModel || model } : {}),
    usage,
    ...createdAt(body.created_at),
  };
}

/** A Responses reasoning item's text: its `reasoning_text` content, else its summary. */
export function reasoningTextOfItem(item: Record<string, unknown>): string {
  const texts = (value: unknown, type: string): string => (Array.isArray(value) ? value : [])
    .filter((part): part is Record<string, unknown> => isPlainObject(part) && part.type === type && typeof part.text === 'string')
    .map((part) => part.text as string)
    .join('');
  const content = texts(item.content, 'reasoning_text');
  return content.length > 0 ? content : texts(item.summary, 'summary_text');
}

export function normalizeAnthropicMessagesResponseBody(
  body: Record<string, unknown>,
  fallbacks: { id: string; model: string; requestedModel?: string | null },
): CanonicalLlmResponse {
  const id = typeof body.id === 'string' && body.id.length > 0 ? body.id : fallbacks.id;
  const model = typeof body.model === 'string' && body.model.length > 0 ? body.model : fallbacks.model;
  const output: CanonicalOutputItem[] = [];
  const thoughts: string[] = [];

  const content = Array.isArray(body.content) ? body.content : [];
  for (const blockRaw of content) {
    if (!blockRaw || typeof blockRaw !== 'object') continue;
    const block = blockRaw as Record<string, unknown>;
    // A `redacted_thinking` block is opaque by design: there is nothing in it to translate.
    if (block.type === 'thinking') {
      // Thoughts after the answer began are dropped, as a stream drops them, never moved ahead of it.
      if (!output.some((item) => item.type !== 'text' || item.text.length > 0) && typeof block.thinking === 'string' && hasReasoningText(block.thinking)) thoughts.push(block.thinking);
      continue;
    }
    if (block.type === 'text') {
      // Kept even when empty: an answer cut at a limit can be cut in an empty block. Renderers leave out empty text.
      output.push({ type: 'text', text: typeof block.text === 'string' ? block.text : '' });
      continue;
    }
    if (block.type === 'tool_use') {
      output.push({
        type: 'function_call',
        id: typeof block.id === 'string' ? block.id : '',
        name: typeof block.name === 'string' ? block.name : '',
        // Input that is not an object (a cut stream's partial JSON) stays text, so it reads as no whole call.
        arguments: block.input && typeof block.input === 'object' && !Array.isArray(block.input)
          ? block.input as Record<string, unknown>
          : typeof block.input === 'string' ? block.input : {},
      });
    }
  }

  const usage = extractReportedUsage(body, 'anthropic-messages');
  const stopReason = anthropicStopReasonToCanonical(body.stop_reason);
  const reasoning = thoughts.join('\n');
  // A refusal's partial output is to be discarded (Anthropic's refusals guide); its explanation is the refusal.
  if (body.stop_reason === 'refusal') {
    const details = isPlainObject(body.stop_details) ? body.stop_details : {};
    output.splice(0, output.length);
    if (typeof details.explanation === 'string' && details.explanation.length > 0) output.push({ type: 'refusal', text: details.explanation });
  }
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
  const refusal = response.output
    .filter((item): item is Extract<CanonicalOutputItem, { type: 'refusal' }> => item.type === 'refusal')
    .map((item) => item.text)
    .join('');
  const calls = response.output
    .filter((item): item is Extract<CanonicalOutputItem, { type: 'function_call' }> => item.type === 'function_call');
  // No two calls of one answer share an id, even ones that differed only by an `fc_` prefix.
  const callIds = uniqueToolCallIds(calls.map((item) => chatFunctionCallId(item.id)), (index) => madeUpCallId('call', response.id, index));
  // A call to the client's custom tool goes back as the client defined the tool: its input is the plain text.
  const toolCalls = calls
    .map((item, index) => (item.custom
      ? { id: callIds[index]!, type: 'custom', custom: { name: item.name, input: customToolInput(item.arguments) } }
      : { id: callIds[index]!, type: 'function', function: { name: item.name, arguments: stringifyToolArguments(item.arguments) } }));
  const logprobs = response.output.flatMap((item) => (item.type === 'text' ? item.logprobs ?? [] : []));
  // The text items join into one content, so each one's citations move by the text before it.
  const annotations: unknown[] = [];
  let offset = 0;
  for (const item of response.output) {
    if (item.type !== 'text') continue;
    for (const citation of item.annotations ?? []) {
      annotations.push({ type: 'url_citation', url_citation: { start_index: citation.startIndex + offset, end_index: citation.endIndex + offset, title: citation.title, url: citation.url } });
    }
    offset += item.text.length;
  }

  return {
    id: response.id,
    object: 'chat.completion',
    model: response.model,
    created: response.created ?? Math.floor(Date.now() / 1000),
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: text.length > 0 ? text : null,
        // Every Chat answer message has a refusal, null unless the model refused.
        refusal: refusal.length > 0 ? refusal : null,
        ...(annotations.length > 0 ? { annotations } : {}),
        ...(response.reasoning ? { reasoning_content: response.reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: chatFinishReason(response.stopReason, toolCalls.length > 0),
      // Every Chat choice has its log probabilities, null when none were asked for (or the seller gave none).
      logprobs: logprobs.length > 0 ? { content: chatTokenLogprobs(logprobs), refusal: null } : null,
    }],
    ...(response.usage.unreported ? {} : { usage: openAIChatUsage(response.usage) }),
  };
}

export function renderCanonicalResponseToOpenAIResponsesBody(response: CanonicalLlmResponse, echo: ResponsesEcho = {}): Record<string, unknown> {
  type TextItem = Extract<CanonicalOutputItem, { type: 'text' }>;
  type RefusalItem = Extract<CanonicalOutputItem, { type: 'refusal' }>;
  const output: unknown[] = [];
  const text = response.output
    .filter((item): item is TextItem => item.type === 'text')
    .map((item) => item.text)
    .join('');
  // Text beside a tool call is commentary, as a streamed answer marks it, unless the seller labelled it.
  const hasToolCalls = response.output.some((item) => item.type === 'function_call');
  // A reply cut at its output limit, or by a content filter, is incomplete, as a Responses seller reports it.
  const terminal = responsesTerminalStatus(response.stopReason);
  // The item the answer was writing when it ended: a cut fell there, or in a tool call whose arguments stop mid-value.
  const last = response.output.at(-1);

  if (response.reasoning) {
    output.push(openAIResponsesReasoningItem(response.id, response.reasoning, response.reasoningModel ?? response.model));
  }

  // Each run of text or refusal between tool calls is its own message, in the order the seller wrote it, with
  // its text and its refusal each a content part.
  let segment: Array<TextItem | RefusalItem> = [];
  let messages = 0;
  const closeSegment = (): void => {
    const segmentText = segment.filter((item) => item.type === 'text').map((item) => item.text).join('');
    const segmentCitations: unknown[] = [];
    let offset = 0;
    for (const item of segment) {
      if (item.type !== 'text') continue;
      for (const citation of item.annotations ?? []) {
        segmentCitations.push({ type: 'url_citation', start_index: citation.startIndex + offset, end_index: citation.endIndex + offset, title: citation.title, url: citation.url });
      }
      offset += item.text.length;
    }
    const segmentRefusal = segment.filter((item) => item.type === 'refusal').map((item) => item.text).join('');
    const segmentLogprobs = segment.flatMap((item) => (item.type === 'text' ? item.logprobs ?? [] : []));
    const phase = segment.find((item): item is TextItem => item.type === 'text' && item.phase !== undefined)?.phase
      ?? (hasToolCalls ? 'commentary' : undefined);
    const writtenLast = last !== undefined && segment.includes(last as TextItem | RefusalItem);
    const textPart = segmentText.length > 0
      ? [{ type: 'output_text', text: segmentText, annotations: segmentCitations, ...(segmentLogprobs.length > 0 ? { logprobs: responsesTokenLogprobs(segmentLogprobs) } : {}) }]
      : [];
    const refusalPart = segmentRefusal.length > 0 ? [{ type: 'refusal', refusal: segmentRefusal }] : [];
    segment = [];
    if (textPart.length === 0 && refusalPart.length === 0) return;
    messages += 1;
    output.push({
      type: 'message',
      id: openAIResponsesMessageId(response.id, messages),
      role: 'assistant',
      status: openAIResponsesItemStatus(terminal, writtenLast),
      content: [...textPart, ...refusalPart],
      ...(phase ? { phase } : {}),
    });
  };

  // No two calls share a call_id, and no two items an id: `abc` and `fc_abc` would both be item `fc_abc`.
  const calls = response.output
    .filter((item): item is Extract<CanonicalOutputItem, { type: 'function_call' }> => item.type === 'function_call');
  const callIds = new Map(uniqueToolCallIds(calls.map((item) => item.id), (index) => madeUpCallId('call', response.id, index))
    .map((id, index) => [calls[index]!, id] as const));
  const takeItemId = createUniqueIds();
  for (const item of response.output) {
    if (item.type === 'text' || item.type === 'refusal') {
      segment.push(item);
      continue;
    }
    closeSegment();
    const callId = callIds.get(item)!;
    if (item.custom) {
      // A call to a custom tool goes back as the client defined the tool: its input is the plain text.
      output.push({
        type: 'custom_tool_call',
        id: takeItemId(openAIResponsesCustomToolCallId(callId)),
        call_id: callId,
        name: item.name,
        ...(item.namespace ? { namespace: item.namespace } : {}),
        input: customToolInput(item.arguments),
        status: openAIResponsesItemStatus(terminal, item === last, item.arguments),
      });
      continue;
    }
    output.push({
      type: 'function_call',
      id: takeItemId(openAIResponsesFunctionCallId(callId)),
      call_id: callId,
      name: item.name,
      ...(item.namespace ? { namespace: item.namespace } : {}),
      arguments: stringifyToolArguments(item.arguments),
      status: openAIResponsesItemStatus(terminal, item === last, item.arguments),
    });
  }
  closeSegment();

  return {
    id: response.id,
    object: 'response',
    model: response.model,
    ...terminal,
    // Every Response has an error, null unless it failed.
    error: null,
    created_at: response.created ?? Math.floor(Date.now() / 1000),
    ...responsesEchoFields(echo),
    output,
    output_text: text,
    ...(response.endTurn !== undefined ? { end_turn: response.endTurn } : {}),
    ...(response.usage.unreported ? {} : { usage: openAIResponsesUsage(response.usage) }),
  };
}

/**
 * The fields every Response repeats from its request, as the client sent them (see ResponsesEcho), each with
 * the API's default when the request left it out.
 */
export function responsesEchoFields(echo: ResponsesEcho): Record<string, unknown> {
  return {
    instructions: echo.instructions ?? null,
    metadata: echo.metadata ?? {},
    temperature: echo.temperature ?? null,
    top_p: echo.top_p ?? null,
    tools: echo.tools ?? [],
    tool_choice: echo.tool_choice ?? 'auto',
    parallel_tool_calls: echo.parallel_tool_calls ?? true,
  };
}

export function renderCanonicalResponseToAnthropicMessagesBody(response: CanonicalLlmResponse): Record<string, unknown> {
  const content: Record<string, unknown>[] = [];
  if (response.reasoning) {
    const signature = adapterThinkingSignature(response.reasoningModel ?? response.model, response.id);
    content.push({ type: 'thinking', thinking: response.reasoning, signature });
  }
  // No two tool_use blocks share an id, and none is empty: a client sends each back in its tool_result.
  const calls = response.output
    .filter((item): item is Extract<CanonicalOutputItem, { type: 'function_call' }> => item.type === 'function_call');
  const callIds = new Map(uniqueToolCallIds(calls.map((item) => item.id), (index) => madeUpCallId('toolu', response.id, index))
    .map((id, index) => [calls[index]!, id] as const));
  for (const item of response.output) {
    // Messages has no refusal block: the refusal is the answer's text, and its stop reason says it refused.
    if (item.type === 'text' || item.type === 'refusal') {
      // Every Messages text block has its citations, null when it cites nothing.
      content.push({ type: 'text', text: item.text, citations: null });
      continue;
    }
    content.push({
      type: 'tool_use',
      // The seller's id as a Messages client may send it back (see messagesToolId).
      id: messagesToolId(callIds.get(item)!),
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
    // Never null in a whole Messages answer: one that ended without saying why stopped on its own, or to call its tools.
    stop_reason: anthropicStopReasonFor(response, content.some((block) => block.type === 'tool_use')),
    stop_sequence: null,
    // Fields every Message has (the API reference's Returns), null with nothing to report: no container tool ran,
    // no diagnostics were asked for, and no other API gives a refusal's category or explanation.
    container: null,
    diagnostics: null,
    stop_details: null,
    usage: anthropicMessageUsage(response.usage),
  };
}

/**
 * The usage of a whole Messages answer, with every field the Messages API types it with: a count the seller
 * did not report, and a breakdown no other API has, are null.
 */
function anthropicMessageUsage(usage: ReportedUsage): Record<string, unknown> {
  return {
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    output_tokens_details: null,
    ...anthropicUsage(usage),
    cache_creation: null,
    inference_geo: null,
    server_tool_use: null,
    service_tier: null,
    speed: null,
  };
}

/** A Chat Completions usage object; the cache split is itemised when the answer read or wrote the cache. */
export function openAIChatUsage(usage: ReportedUsage): Record<string, unknown> {
  const cacheWrites = usage.cacheWriteTokens ?? 0;
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    ...(usage.cachedInputTokens > 0 || cacheWrites > 0
      ? { prompt_tokens_details: { cached_tokens: usage.cachedInputTokens, ...(cacheWrites > 0 ? { cache_write_tokens: cacheWrites } : {}) } }
      : {}),
    ...reasoningUsageFields(usage, 'openai-chat-completions'),
  };
}

/**
 * A Responses usage object. Both of its breakdowns are always there, as a Response's usage has them: the cache
 * reads and writes among the input, and the reasoning among the output, 0 when the seller reported none.
 */
export function openAIResponsesUsage(usage: ReportedUsage): Record<string, unknown> {
  return {
    input_tokens: usage.inputTokens,
    input_tokens_details: { cached_tokens: usage.cachedInputTokens, cache_write_tokens: usage.cacheWriteTokens ?? 0 },
    output_tokens: usage.outputTokens,
    output_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 },
    total_tokens: usage.inputTokens + usage.outputTokens,
  };
}

/** A Messages usage object: its `input_tokens` are the input that neither read nor wrote the cache. */
export function anthropicUsage(usage: ReportedUsage): Record<string, unknown> {
  const cacheWrites = usage.cacheWriteTokens ?? 0;
  return {
    input_tokens: Math.max(0, usage.freshInputTokens - cacheWrites),
    output_tokens: usage.outputTokens,
    ...(usage.cachedInputTokens > 0 ? { cache_read_input_tokens: usage.cachedInputTokens } : {}),
    ...(cacheWrites > 0 ? { cache_creation_input_tokens: cacheWrites } : {}),
    ...reasoningUsageFields(usage, 'anthropic-messages'),
  };
}

function stringifyToolArguments(args: Record<string, unknown> | string): string {
  return typeof args === 'string' ? args : JSON.stringify(args);
}

/**
 * A tool call's arguments as a Messages `tool_use` input, which is the tool's input object. Arguments that are
 * empty or not a JSON object give an empty object: the call stays a call, and no key the tool never declared
 * is made up for it.
 */
function parseToolArguments(args: Record<string, unknown> | string): Record<string, unknown> {
  if (typeof args !== 'string') return args;
  const parsed = parseJsonSafe(args);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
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
 * All three protocols can send instructions as messages among the turns: the
 * OpenAI ones anywhere, Messages only after a user turn (its mid-conversation
 * system messages). For every target the hub keeps them in one string, in the
 * order sent, at the head of the request, where every protocol takes them
 * without placement rules. An instruction added mid-session changes that head,
 * which costs a prompt-cache miss on everything after it; a Messages target
 * could keep the cached prefix with the instruction left in place, which is a
 * known follow-up.
 *
 * Instructions that end the request after an assistant turn, or make up all of
 * it, are what the model has to answer. Moved to the head, they would leave no
 * turn to answer, so they stay at the end as user turns. A message that carries
 * nothing, such as an empty user message, is no turn to answer.
 */
function placeInstructionMessages(request: CanonicalLlmRequest, messages: InstructionMessage[]): void {
  let end = request.input.length;
  while (end > 0 && isEmptyMessage(request.input[end - 1])) end -= 1;
  const last = request.input[end - 1];
  const answerable = last?.type === 'function_call_output' || (last?.type === 'message' && last.role === 'user');
  for (const { itemsBefore, content } of messages) {
    if (itemsBefore < end || answerable) {
      appendInstructionParts(request, content);
      continue;
    }
    const turn = content.filter(carriesContent);
    if (turn.length > 0) request.input.push({ type: 'message', role: 'user', content: turn });
  }
}

function isEmptyMessage(item: CanonicalInputItem | undefined): boolean {
  return item?.type === 'message' && !item.content.some(carriesContent);
}

/** Blank text, and an image or file without a source, carry nothing. */
function carriesContent(part: CanonicalContentPart): boolean {
  if (part.type === 'text') return part.text.trim().length > 0;
  if (part.type === 'file') return part.data !== undefined || part.url !== undefined;
  return imageUrlFromCanonicalPart(part) !== undefined;
}

function appendInstructions(request: CanonicalLlmRequest, text: string): void {
  if (text.trim().length === 0) return;
  request.instructions = request.instructions !== undefined ? `${request.instructions}\n\n${text}` : text;
}

/**
 * Appends an instruction message's text (see textFromCanonicalContent), keeping each explicit prompt-cache
 * breakpoint of its text parts at the offset in the instructions where its part ends.
 */
function appendInstructionParts(request: CanonicalLlmRequest, content: CanonicalContentPart[]): void {
  const text = textFromCanonicalContent(content);
  if (text.trim().length === 0) return;
  const breakpoints: Array<CanonicalPromptCacheBreakpoint & { end: number }> = [];
  let offset = request.instructions !== undefined ? request.instructions.length + 2 : 0;
  let first = true;
  for (const part of content) {
    if (part.type !== 'text' || part.text.length === 0) continue;
    // The parts join with a newline between them.
    if (!first) offset += 1;
    first = false;
    offset += part.text.length;
    if (part.cacheBreakpoint) breakpoints.push({ ...part.cacheBreakpoint, end: offset });
  }
  appendInstructions(request, text);
  if (breakpoints.length > 0) request.instructionBreakpoints = [...(request.instructionBreakpoints ?? []), ...breakpoints];
}

/**
 * The instructions as text parts that end where their explicit breakpoints are, each such part carrying its
 * breakpoint; undefined when they carry none, and are sent as one string.
 */
function instructionParts(request: CanonicalLlmRequest): Array<Extract<CanonicalContentPart, { type: 'text' }>> | undefined {
  const instructions = request.instructions;
  const breakpoints = request.instructionBreakpoints;
  if (instructions === undefined || !breakpoints || breakpoints.length === 0) return undefined;
  const parts: Array<Extract<CanonicalContentPart, { type: 'text' }>> = [];
  let start = 0;
  for (const { end, ...breakpoint } of breakpoints) {
    if (end <= start || end > instructions.length) continue;
    parts.push({ type: 'text', text: instructions.slice(start, end), cacheBreakpoint: breakpoint });
    start = end;
  }
  if (start < instructions.length) parts.push({ type: 'text', text: instructions.slice(start) });
  return parts;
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

function toolOutputText(output: CanonicalToolOutput): string {
  return typeof output === 'string' ? output : textFromCanonicalContent(output);
}

/** A tool result's parts, as its text when that is all they carry. */
function toolOutputFromParts(parts: CanonicalContentPart[]): CanonicalToolOutput {
  return parts.every((part) => part.type === 'text') ? textFromCanonicalContent(parts) : parts;
}

/** A Messages tool_result's content: its text, or its parts when it carries images or files. */
function anthropicToolOutput(content: unknown): CanonicalToolOutput {
  return Array.isArray(content) ? toolOutputFromParts(canonicalPartsFromAnthropicBlocks(content)) : toStringContent(content);
}

function renderCanonicalContentToOpenAIChat(content: CanonicalContentPart[]): string | unknown[] {
  const rendered: unknown[] = [];
  let carriesMoreThanText = false;
  for (const part of content) {
    // A breakpoint is a field of its part, so content that carries one is sent as parts.
    if (part.cacheBreakpoint) carriesMoreThanText = true;
    if (part.type === 'text') {
      if (part.text.length > 0) rendered.push({ type: 'text', text: part.text, ...openAIPromptCacheBreakpoint(part) });
      continue;
    }
    if (part.type === 'file') {
      // Chat Completions takes a file inline only, never by URL.
      if (part.data === undefined) continue;
      rendered.push({ type: 'file', file: { filename: part.filename ?? DEFAULT_PDF_FILENAME, file_data: pdfDataUrl(part.data) }, ...openAIPromptCacheBreakpoint(part) });
      carriesMoreThanText = true;
      continue;
    }
    const url = imageUrlFromCanonicalPart(part);
    if (!url) continue;
    rendered.push({ type: 'image_url', image_url: { url, ...(part.detail ? { detail: part.detail } : {}) }, ...openAIPromptCacheBreakpoint(part) });
    carriesMoreThanText = true;
  }
  // A content list has at least one part ("minItems: 1"): a breakpoint on empty text alone leaves the content text.
  return carriesMoreThanText && rendered.length > 0 ? rendered : textFromCanonicalContent(content);
}

function renderCanonicalContentToOpenAIResponses(content: CanonicalContentPart[]): unknown[] {
  const rendered: unknown[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text.length > 0) rendered.push({ type: 'input_text', text: part.text, ...openAIPromptCacheBreakpoint(part) });
      continue;
    }
    if (part.type === 'file') {
      if (part.data !== undefined) {
        rendered.push({ type: 'input_file', filename: part.filename ?? DEFAULT_PDF_FILENAME, file_data: pdfDataUrl(part.data), ...openAIPromptCacheBreakpoint(part) });
      } else if (part.url !== undefined) {
        rendered.push({ type: 'input_file', ...(part.filename ? { filename: part.filename } : {}), file_url: part.url, ...openAIPromptCacheBreakpoint(part) });
      }
      continue;
    }
    const url = imageUrlFromCanonicalPart(part);
    // `detail` is required on a Responses input_image; `auto` is its default.
    if (url) rendered.push({ type: 'input_image', image_url: url, detail: part.detail ?? 'auto', ...openAIPromptCacheBreakpoint(part) });
  }
  return rendered;
}

function renderCanonicalContentToAnthropic(
  content: CanonicalContentPart[],
  markers?: ReadonlyMap<CanonicalContentPart, CacheMarker>,
): Array<Record<string, unknown>> {
  const rendered: Array<Record<string, unknown>> = [];
  for (const part of content) {
    const marker = markers?.get(part);
    if (marker && rendersAnthropicBlock(part)) {
      const [block] = renderCanonicalContentToAnthropic([part]);
      rendered.push({ ...block, cache_control: marker.control });
      continue;
    }
    if (part.type === 'text') {
      if (part.text.length > 0) rendered.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'file') {
      const source = part.data !== undefined
        ? { type: 'base64', media_type: PDF_MEDIA_TYPE, data: part.data }
        : part.url !== undefined ? { type: 'url', url: part.url } : undefined;
      // A Messages title holds 1 to 500 characters, so a longer filename is left out.
      const title = part.filename !== undefined && charLength(part.filename) <= MAX_ANTHROPIC_DOCUMENT_TITLE ? part.filename : undefined;
      if (source) rendered.push({ type: 'document', source, ...(title ? { title } : {}) });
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

function canonicalContentFromOpenAIChat(value: unknown): CanonicalContentPart[] {
  if (typeof value === 'string') return value.length > 0 ? [{ type: 'text', text: value }] : [];
  if (!Array.isArray(value)) return textFromContent(value).length > 0 ? [{ type: 'text', text: textFromContent(value) }] : [];
  return value.flatMap((part): CanonicalContentPart[] => {
    if (!part || typeof part !== 'object') return [];
    const block = part as Record<string, unknown>;
    return canonicalPartOfOpenAIChat(block).map((canonical) => ({ ...canonical, ...promptCacheBreakpointOf(block) }));
  });
}

function canonicalPartOfOpenAIChat(block: Record<string, unknown>): CanonicalContentPart[] {
  if (typeof block.text === 'string') return [{ type: 'text', text: block.text }];
  // A refusal in the history stays in the conversation as what the assistant said.
  if (block.type === 'refusal' && typeof block.refusal === 'string') return block.refusal.length > 0 ? [{ type: 'text', text: block.refusal }] : [];
  if (block.type === 'image_url' && block.image_url && typeof block.image_url === 'object') {
    const { url, detail } = block.image_url as Record<string, unknown>;
    return typeof url === 'string' ? [canonicalImageFromUrl(url, detail)] : [];
  }
  if (block.type === 'input_image' && typeof block.image_url === 'string') return [canonicalImageFromUrl(block.image_url, block.detail)];
  if (block.type === 'file' && block.file && typeof block.file === 'object') {
    // Chat Completions takes PDFs only, so its base64 data is a PDF with or without a data URL around it.
    const { file_data: fileData, filename } = block.file as Record<string, unknown>;
    if (typeof fileData !== 'string' || fileData.length === 0) return [];
    const data = /^data:/i.test(fileData) ? pdfDataFromDataUrl(fileData) : fileData;
    return data !== undefined ? [canonicalPdf({ data }, filename)] : [];
  }
  return [];
}

/**
 * An OpenAI content part's explicit prompt-cache breakpoint (`prompt_cache_breakpoint`), as the field its
 * canonical part carries it in. Both OpenAI APIs define it alike on their text, image and file parts.
 */
function promptCacheBreakpointOf(block: Record<string, unknown>): { cacheBreakpoint?: CanonicalPromptCacheBreakpoint } {
  const breakpoint = block.prompt_cache_breakpoint;
  if (!isPlainObject(breakpoint)) return {};
  return { cacheBreakpoint: typeof breakpoint.ttl === 'string' && breakpoint.ttl.length > 0 ? { ttl: breakpoint.ttl } : {} };
}

/** A canonical part's breakpoint as both OpenAI APIs write it on a content part, or nothing. */
function openAIPromptCacheBreakpoint(part: CanonicalContentPart): Record<string, unknown> {
  const breakpoint = part.cacheBreakpoint;
  if (!breakpoint) return {};
  return { prompt_cache_breakpoint: { mode: 'explicit', ...(breakpoint.ttl !== undefined ? { ttl: breakpoint.ttl } : {}) } };
}

function canonicalContentFromOpenAIResponses(value: unknown): CanonicalContentPart[] {
  if (typeof value === 'string') return value.length > 0 ? [{ type: 'text', text: value }] : [];
  if (!Array.isArray(value)) return [];
  return value.flatMap((part): CanonicalContentPart[] => {
    if (!part || typeof part !== 'object') return [];
    const block = part as Record<string, unknown>;
    return canonicalPartOfOpenAIResponses(block).map((canonical) => ({ ...canonical, ...promptCacheBreakpointOf(block) }));
  });
}

function canonicalPartOfOpenAIResponses(block: Record<string, unknown>): CanonicalContentPart[] {
  if (typeof block.text === 'string') return [{ type: 'text', text: block.text }];
  // A refusal in the history stays in the conversation as what the assistant said.
  if (block.type === 'refusal' && typeof block.refusal === 'string') return block.refusal.length > 0 ? [{ type: 'text', text: block.refusal }] : [];
  if (block.type === 'input_image' && typeof block.image_url === 'string') return [canonicalImageFromUrl(block.image_url, block.detail)];
  if (block.type === 'input_file') {
    // Only a PDF, inline or by URL: a file of another type has no counterpart in every target, and one by id
    // is not translated at all (see untranslatable.ts).
    const data = typeof block.file_data === 'string' ? pdfDataFromFileData(block.file_data) : undefined;
    if (data !== undefined) return [canonicalPdf({ data }, block.filename)];
    if (typeof block.file_url === 'string' && isPdfFileUrl(block.file_url, block.filename)) return [canonicalPdf({ url: block.file_url }, block.filename)];
    return [];
  }
  return [];
}

function canonicalPdf(source: { data: string } | { url: string }, filename: unknown): CanonicalPdfFile {
  return {
    type: 'file',
    mediaType: PDF_MEDIA_TYPE,
    ...source,
    ...(typeof filename === 'string' && filename.length > 0 ? { filename } : {}),
  };
}

/** The base64 data of a `data:application/pdf;base64,` URL, or undefined for any other source or one with no data. */
function pdfDataFromDataUrl(url: string): string | undefined {
  const match = /^data:application\/pdf(?:;[^;,]*)*;base64,/i.exec(url.slice(0, 256));
  const data = match ? url.slice(match[0].length) : '';
  return data.length > 0 ? data : undefined;
}

/** The first bytes of every PDF (`%PDF-`), as base64 begins them. */
const PDF_BASE64_SIGNATURE = 'JVBERi0';

/**
 * The base64 data of a Responses `file_data` that holds a PDF: a `data:application/pdf;base64,` URL, or plain
 * base64 whose bytes begin as every PDF does. Undefined for anything else.
 */
function pdfDataFromFileData(fileData: string): string | undefined {
  const fromUrl = pdfDataFromDataUrl(fileData);
  if (fromUrl !== undefined) return fromUrl;
  return fileData.startsWith(PDF_BASE64_SIGNATURE) ? fileData : undefined;
}

function pdfDataUrl(data: string): string {
  return `data:${PDF_MEDIA_TYPE};base64,${data}`;
}

/**
 * The parts of a Messages `document` block: an inline or URL PDF as a file; a plain-text or content
 * document as its text (and a content document's images). A document by `file_id` is dropped.
 */
function canonicalPartsFromAnthropicDocument(block: Record<string, unknown>): CanonicalContentPart[] {
  const source = block.source;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return [];
  const src = source as Record<string, unknown>;
  if (src.type === 'base64' && src.media_type === PDF_MEDIA_TYPE && typeof src.data === 'string' && src.data.length > 0) {
    return [canonicalPdf({ data: src.data }, block.title)];
  }
  if (src.type === 'url' && typeof src.url === 'string' && src.url.length > 0) return [canonicalPdf({ url: src.url }, block.title)];
  if (src.type === 'text' && typeof src.data === 'string') return src.data.length > 0 ? [{ type: 'text', text: src.data }] : [];
  if (src.type === 'content') {
    if (typeof src.content === 'string') return src.content.length > 0 ? [{ type: 'text', text: src.content }] : [];
    if (Array.isArray(src.content)) return canonicalPartsFromAnthropicBlocks(src.content);
  }
  return [];
}

/** What a tool's result says when the tool reported an error (a Messages `is_error`). */
const TOOL_ERROR_PREFIX = 'The tool reported an error:';

function asToolError(output: CanonicalToolOutput): CanonicalToolOutput {
  return typeof output === 'string' ? `${TOOL_ERROR_PREFIX} ${output}` : [{ type: 'text', text: TOOL_ERROR_PREFIX }, ...output];
}

/** Text, image and document blocks as parts; a search result as its title, source and text; any other block by its text. */
function canonicalPartsFromAnthropicBlocks(blocks: unknown[]): CanonicalContentPart[] {
  return blocks.flatMap((blockRaw): CanonicalContentPart[] => {
    if (!blockRaw || typeof blockRaw !== 'object') return [];
    const block = blockRaw as Record<string, unknown>;
    if (block.type === 'search_result') {
      const text = [
        typeof block.title === 'string' ? block.title : '',
        typeof block.source === 'string' ? `Source: ${block.source}` : '',
        toStringContent(block.content),
      ].filter((line) => line.length > 0).join('\n');
      return text.length > 0 ? [{ type: 'text', text }] : [];
    }
    if (block.type === 'image') {
      const image = canonicalImageFromAnthropicSource(block.source);
      return image ? [image] : [];
    }
    if (block.type === 'document') return canonicalPartsFromAnthropicDocument(block);
    const text = toStringContent(block);
    return text.length > 0 ? [{ type: 'text', text }] : [];
  });
}

function canonicalImageFromUrl(url: string, detail?: unknown): CanonicalContentPart {
  // A data URL may carry parameters before `;base64` (`data:image/png;name=a.png;base64,...`).
  const data = url.match(/^data:([^;,]+)(?:;[^;,]*)*?;base64,(.*)$/s);
  const image: CanonicalContentPart = data ? { type: 'image', mediaType: data[1], data: data[2] } : { type: 'image', url };
  return typeof detail === 'string' && IMAGE_DETAILS.has(detail) ? { ...image, detail } : image;
}

/** The image `detail` values Chat Completions and Responses both define; any other value neither accepts. */
const IMAGE_DETAILS: ReadonlySet<string> = new Set(['auto', 'low', 'high', 'original']);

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

/** The text of one Responses output message: its parts as they are, joined as the OpenAI SDK's `output_text` joins them. */
function textFromResponsesContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .filter((part): part is Record<string, unknown> => Boolean(part) && typeof part === 'object')
    .map((part) => part.type !== 'refusal' && typeof part.text === 'string' ? part.text : '')
    .join('');
}

/** The refusal of one Responses output message: its `refusal` parts, joined as its text parts are. */
function refusalFromResponsesContent(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value
    .filter((part): part is Record<string, unknown> => Boolean(part) && typeof part === 'object')
    .map((part) => part.type === 'refusal' && typeof part.refusal === 'string' ? part.refusal : '')
    .join('');
}

/** A Messages answer's `stop_reason` when the model refused: a refusal that ended its turn is a `refusal`. */
function anthropicStopReasonFor(response: CanonicalLlmResponse, hasToolCalls: boolean): string {
  const stopReason = mapFinishReasonToAnthropicStopReason(response.stopReason, hasToolCalls);
  return stopReason === 'end_turn' && response.output.some((item) => item.type === 'refusal') ? 'refusal' : stopReason;
}

/** True when any block in this value carries a `cache_control` marker. */
function hasAnthropicCacheControl(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.some((block) => (
    block !== null
    && typeof block === 'object'
    && (block as Record<string, unknown>).cache_control !== undefined
  ));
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

/** Returns whether the message declared a cache breakpoint on any of its blocks. */
function appendAnthropicContentBlocks(
  input: CanonicalInputItem[],
  role: 'user' | 'assistant',
  blocks: unknown[],
  model: string | null,
): boolean {
  const startLength = input.length;
  let contentParts: CanonicalContentPart[] = [];
  // Thoughts the adapter made for this model ride on the text or call they led to; thoughts nothing
  // follows in the message are dropped (see normalizeOpenAIResponsesRequestBody).
  const reasoning = pendingReasoning();
  const flushMessage = (): void => {
    if (contentParts.length === 0) return;
    input.push({ type: 'message', role, content: contentParts, ...reasoning.take() });
    contentParts = [];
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
      input.push({
        type: 'function_call',
        ...reasoning.take(),
        // An id this adapter encoded for Messages (see messagesToolId) goes back as the seller wrote it.
        id: typeof block.id === 'string' && block.id.length > 0 ? openAIToolIdFromMessages(block.id) : `call_${input.length + 1}`,
        name: typeof block.name === 'string' && block.name.length > 0 ? block.name : 'tool',
        arguments: block.input && typeof block.input === 'object' && !Array.isArray(block.input)
          ? block.input as Record<string, unknown>
          : {},
      });
      continue;
    }

    if (role === 'user' && block.type === 'tool_result') {
      flushMessage();
      const callId = typeof block.tool_use_id === 'string' ? openAIToolIdFromMessages(block.tool_use_id) : '';
      if (callId.length > 0) {
        const output = anthropicToolOutput(block.content);
        // The other APIs have no error flag on a tool's result: the result says it in its text.
        input.push({ type: 'function_call_output', callId, output: block.is_error === true ? asToolError(output) : output });
      }
      continue;
    }

    if (role === 'user' && block.type === 'search_result') {
      contentParts.push(...canonicalPartsFromAnthropicBlocks([block]));
      continue;
    }

    if (role === 'user' && block.type === 'image') {
      const image = canonicalImageFromAnthropicSource(block.source);
      if (image) contentParts.push(image);
      continue;
    }

    if (role === 'user' && block.type === 'document') {
      contentParts.push(...canonicalPartsFromAnthropicDocument(block));
      continue;
    }

    const text = toStringContent(block);
    if (text.length > 0) contentParts.push({ type: 'text', text });
  }

  flushMessage();
  return input.length > startLength && hasAnthropicCacheControl(blocks);
}

/**
 * A Messages tool the client defines: no `type`, or `custom`. Every other type is a tool Anthropic defines:
 * a server tool Anthropic runs (`web_search_*`, `web_fetch_*`, `code_execution_*`, ...) or a client tool with
 * an Anthropic-defined schema that the client runs (`bash_*`, `text_editor_*`, `computer_*`, `memory_*`, ...).
 * Neither kind carries an `input_schema`, so an OpenAI seller can offer none of them as a function without one
 * being made up, and they are dropped.
 */
function isAnthropicCustomTool(tool: Record<string, unknown>): boolean {
  return tool.type === undefined || tool.type === null || tool.type === 'custom';
}

function normalizeAnthropicTools(toolsRaw: unknown): CanonicalFunctionTool[] | undefined {
  if (!Array.isArray(toolsRaw) || toolsRaw.length === 0) return undefined;
  const out: CanonicalFunctionTool[] = [];
  for (const toolRaw of toolsRaw) {
    if (!toolRaw || typeof toolRaw !== 'object') continue;
    const tool = toolRaw as Record<string, unknown>;
    if (typeof tool.name !== 'string' || tool.name.length === 0) continue;
    if (!isAnthropicCustomTool(tool)) continue;
    const entry: CanonicalFunctionTool = {
      name: tool.name,
      parameters: toolParameters(tool.input_schema),
    };
    if (typeof tool.description === 'string' && tool.description.length > 0) entry.description = tool.description;
    // A strict Messages tool may leave parameters optional or use `allOf`, which OpenAI's strict mode refuses: it
    // goes non-strict then (see isOpenAIStrictSchema).
    if (typeof tool.strict === 'boolean') entry.strict = tool.strict && isOpenAIStrictSchema(entry.parameters);
    out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * A Chat Completions request's function and custom tools, as functions any target can offer. A `custom` tool
 * (ChatCompletionCustomTool) becomes a function of one string, `input`, as a Responses custom tool does (see
 * normalizeResponsesTools): under its own name as a function name may have it, with `_2`, `_3`, ... when a function
 * (offered, or called in the history) has that name, and `origin` marking it custom, so the seller's call goes back
 * as a custom tool call.
 */
function normalizeChatTools(tools: unknown[], reserved: ReadonlySet<string> = new Set()): CanonicalFunctionTool[] | undefined {
  const objects = tools.filter((raw): raw is Record<string, unknown> => Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw));
  const taken = new Set([...reserved, ...objects.flatMap((tool) => (
    tool.type === 'function' && isPlainObject(tool.function) && typeof tool.function.name === 'string' && tool.function.name.length > 0 ? [tool.function.name] : []
  ))]);
  const out: CanonicalFunctionTool[] = [];
  for (const tool of objects) {
    if (tool.type === 'custom' && isPlainObject(tool.custom)) {
      const custom = customFunctionTool(responsesCustomToolOfChat(tool.custom));
      if (!custom) continue;
      const name = unusedName(flatFunctionName(custom.name), taken);
      taken.add(name);
      out.push({ ...custom, name, origin: { name: custom.name, custom: true } });
      continue;
    }
    if (tool.type !== 'function' || !tool.function || typeof tool.function !== 'object') continue;
    const fn = tool.function as Record<string, unknown>;
    if (typeof fn.name !== 'string' || fn.name.length === 0) continue;
    const entry: CanonicalFunctionTool = { name: fn.name, parameters: toolParameters(fn.parameters) };
    if (typeof fn.description === 'string' && fn.description.length > 0) entry.description = fn.description;
    if (typeof fn.strict === 'boolean') entry.strict = fn.strict;
    out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * A Responses request's function and custom tools, as functions any target can offer.
 *
 * - A `custom` tool (Codex's `apply_patch`) becomes a function of one string, `input` (see customFunctionTool),
 *   under its own name as a function name may have it (see flatFunctionName), with `_2`, `_3`, ... when a plain
 *   function or an earlier custom tool has that name. `origin` marks it custom, so the seller's call goes back as
 *   a `custom_tool_call` with that string as its input.
 * - A `namespace` tool's functions and custom tools become plain functions where the namespace was. Each keeps
 *   its own name, which the client's instructions use, unless a plain function, a custom tool or an earlier
 *   namespace has it; then it is `<namespace>__<name>` (see prefixedToolName). Either way the flat name keeps only
 *   what a Chat Completions or Messages function name may have (see flatFunctionName). `origin` keeps the
 *   namespace and the name, so a call goes back as the client defined the tool.
 * - Built-in tools the provider runs (`web_search`, `file_search`, `code_interpreter`, `image_generation`,
 *   `computer_use_preview`, `mcp`, `local_shell`, ...) are dropped: a Chat Completions or Messages seller can
 *   run none of them, and an unknown tool type would fail the request.
 */
function normalizeResponsesTools(tools: unknown[], reserved: ReadonlySet<string>): CanonicalFunctionTool[] | undefined {
  const functionTool = (tool: Record<string, unknown>): CanonicalFunctionTool | null => {
    if (tool.type !== 'function' || typeof tool.name !== 'string' || tool.name.length === 0) return null;
    const entry: CanonicalFunctionTool = { name: tool.name, parameters: toolParameters(tool.parameters) };
    if (typeof tool.description === 'string' && tool.description.length > 0) entry.description = tool.description;
    if (typeof tool.strict === 'boolean') entry.strict = tool.strict;
    // Left out, Responses runs the function strict when its schema allows strict mode (see isOpenAIStrictSchema),
    // while Chat Completions and Messages run a function without `strict` non-strict: it goes as strict there.
    else if (isOpenAIStrictSchema(entry.parameters)) entry.strict = true;
    return entry;
  };
  const objects = tools.filter((raw): raw is Record<string, unknown> => Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw));
  // Plain functions keep their names whatever comes first, as do plain functions the history called; custom
  // tools take theirs next, and namespaced ones take what is left.
  const taken = new Set([...reserved, ...objects
    .filter((tool) => tool.type === 'function' && typeof tool.name === 'string' && tool.name.length > 0)
    .map((tool) => tool.name as string)]);
  const customNames = new Map<Record<string, unknown>, string>();
  for (const tool of objects) {
    if (!customFunctionTool(tool)) continue;
    const name = unusedName(flatFunctionName(tool.name as string), taken);
    taken.add(name);
    customNames.set(tool, name);
  }

  const out: CanonicalFunctionTool[] = [];
  for (const tool of objects) {
    const plain = functionTool(tool);
    if (plain) {
      out.push(plain);
      continue;
    }
    const custom = customFunctionTool(tool);
    if (custom) {
      out.push({ ...custom, name: customNames.get(tool)!, origin: { name: custom.name, custom: true } });
      continue;
    }
    if (tool.type !== 'namespace' || typeof tool.name !== 'string' || tool.name.length === 0 || !Array.isArray(tool.tools)) continue;
    for (const raw of tool.tools) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const innerCustom = customFunctionTool(raw as Record<string, unknown>);
      const inner = functionTool(raw as Record<string, unknown>) ?? innerCustom;
      if (!inner) continue;
      const origin: NamespacedToolName = { namespace: tool.name, name: inner.name, ...(innerCustom ? { custom: true as const } : {}) };
      // A Chat or Messages function stands alone, so each one carries what its namespace's description says of it.
      const description = [tool.description, inner.description]
        .filter((text): text is string => typeof text === 'string' && text.length > 0)
        .join('\n\n');
      if (description.length > 0) inner.description = description;
      const own = flatFunctionName(inner.name);
      let name = taken.has(own) ? prefixedToolName(tool.name, inner.name) : own;
      for (let n = 2; taken.has(name); n++) name = prefixedToolName(tool.name, inner.name, `_${n}`);
      taken.add(name);
      out.push({ ...inner, name, origin });
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * A Chat custom tool's properties as the Responses custom tool they describe: Chat nests a grammar's definition and
 * syntax in `format.grammar`, Responses has them in `format`.
 */
function responsesCustomToolOfChat(custom: Record<string, unknown>): Record<string, unknown> {
  const format = isPlainObject(custom.format) ? custom.format : undefined;
  const grammar = format?.type === 'grammar' && isPlainObject(format.grammar) ? format.grammar : undefined;
  return {
    type: 'custom',
    name: custom.name,
    ...(typeof custom.description === 'string' ? { description: custom.description } : {}),
    ...(grammar ? { format: { type: 'grammar', definition: grammar.definition, syntax: grammar.syntax } } : format ? { format } : {}),
  };
}

/** The names of the functions (not custom tools) a Chat request's history called. */
function chatFunctionCallNames(messages: unknown[]): Set<string> {
  const names = new Set<string>();
  for (const message of messages) {
    if (!isPlainObject(message) || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (!isPlainObject(call) || call.type === 'custom' || !isPlainObject(call.function)) continue;
      if (typeof call.function.name === 'string' && call.function.name.length > 0) names.add(call.function.name);
    }
  }
  return names;
}

/** The one argument of the function a custom tool becomes: the tool's plain-text input. */
const CUSTOM_TOOL_INPUT = 'input';

/**
 * A Responses `custom` tool as a function a Chat Completions or Messages seller can offer: one required string,
 * `input`, which is the text the tool takes. A custom tool's input may follow a grammar (Lark or a regex) that
 * the Responses API holds the model to; no function schema can, so the grammar goes in the description for the
 * model to follow, and the tool checks the input as it does any.
 */
function customFunctionTool(tool: Record<string, unknown>): CanonicalFunctionTool | null {
  if (tool.type !== 'custom' || typeof tool.name !== 'string' || tool.name.length === 0) return null;
  const format = isPlainObject(tool.format) ? tool.format : undefined;
  const grammar = format?.type === 'grammar' && typeof format.definition === 'string' && format.definition.length > 0
    ? format
    : undefined;
  const syntax = grammar && typeof grammar.syntax === 'string' && grammar.syntax.length > 0 ? grammar.syntax : 'given';
  const inputRule = grammar
    ? `Write the input as raw text that matches this ${syntax} grammar exactly, with nothing around it:\n${grammar.definition as string}`
    : 'The input is free-form text, passed to the tool as written.';
  const description = [typeof tool.description === 'string' ? tool.description : '', inputRule]
    .filter((part) => part.length > 0)
    .join('\n\n');
  return {
    name: tool.name,
    description,
    parameters: {
      type: 'object',
      properties: {
        [CUSTOM_TOOL_INPUT]: { type: 'string', description: grammar ? `The tool's input, in the ${syntax} grammar the tool's description gives.` : 'The tool\'s input, as free-form text.' },
      },
      required: [CUSTOM_TOOL_INPUT],
      additionalProperties: false,
    },
  };
}

/** `name`, or the first of `name_2`, `name_3`, ... no tool has, as a function name may have it. */
function unusedName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const candidate = name.slice(0, MAX_FUNCTION_NAME_LENGTH - suffix.length) + suffix;
    if (!taken.has(candidate)) return candidate;
  }
}

/** The names of the plain functions (no namespace) a Responses request's history called. */
function plainFunctionCallNames(input: unknown): Set<string> {
  const names = new Set<string>();
  if (!Array.isArray(input)) return names;
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { type, name, namespace } = item as Record<string, unknown>;
    if (type !== 'function_call' || typeof name !== 'string' || name.length === 0) continue;
    if (typeof namespace === 'string' && namespace.length > 0) continue;
    names.add(name);
  }
  return names;
}

/**
 * The flat name of the tool `name`, of `namespace` when it has one: a namespace function, or a custom tool
 * (`custom`) in a namespace or not.
 */
type FlatToolNamer = (namespace: string | undefined, name: string, custom?: boolean) => string;

/**
 * Names namespace functions and custom tools as a request's tools have them. One the request no longer offers (a
 * call in its history) gets a name no offered tool has (prefixed with its namespace, if it has one), the same
 * each time, so the seller never reads an old call and its result as a call of an unrelated tool offered now.
 */
function flatToolNamer(tools: CanonicalFunctionTool[] | undefined, reserved: ReadonlySet<string>): FlatToolNamer {
  const taken = new Set([...reserved, ...(tools ?? []).map((tool) => tool.name)]);
  const retired = new Map<string, string>();
  return (namespace, name, custom = false) => {
    const tool = tools?.find((candidate) => candidate.origin !== undefined
      && candidate.origin.namespace === namespace
      && candidate.origin.name === name
      && (candidate.origin.custom === true) === custom);
    if (tool) return tool.name;
    const key = `${custom ? 'custom' : 'function'}\u0000${namespace ?? ''}\u0000${name}`;
    const known = retired.get(key);
    if (known !== undefined) return known;
    let flat: string;
    if (namespace === undefined) {
      flat = unusedName(flatFunctionName(name), taken);
    } else {
      flat = prefixedToolName(namespace, name);
      for (let n = 2; taken.has(flat); n++) flat = prefixedToolName(namespace, name, `_${n}`);
    }
    taken.add(flat);
    retired.set(key, flat);
    return flat;
  };
}

/** The longest function name Chat Completions accepts (Messages takes 128). */
const MAX_FUNCTION_NAME_LENGTH = 64;
/** What a Chat Completions or Messages function name may not have: either takes letters, digits, `_` and `-`. */
const NOT_IN_FUNCTION_NAME = /[^a-zA-Z0-9_-]/g;

/**
 * A namespace function's own name as a Chat Completions or Messages function may have it: each other character
 * (Responses allows `.` in it) becomes `_`, and it is cut to 64 characters.
 */
function flatFunctionName(name: string): string {
  return name.replace(NOT_IN_FUNCTION_NAME, '_').slice(0, MAX_FUNCTION_NAME_LENGTH);
}

/**
 * `<namespace>__<name><suffix>` as a function name may have it: each character a name can't have becomes `_`
 * (a namespace's name may have any), and the front is cut off when it is longer than a function name may be.
 */
function prefixedToolName(namespace: string, name: string, suffix = ''): string {
  return `${namespace}__${name}`.replace(NOT_IN_FUNCTION_NAME, '_').slice(-(MAX_FUNCTION_NAME_LENGTH - suffix.length)) + suffix;
}

/**
 * A request's functions as Messages tools. A strict function stays strict only when Anthropic takes it so: its
 * schema keeps to the subset strict tools share with structured outputs ("If you use an unsupported feature,
 * you'll receive a 400 error"), and it fits, after the output format's schema and the strict tools before it,
 * within the limits on strict tools, optional parameters and union-typed parameters. Any other goes as a plain
 * tool, which Messages tools are unless they say otherwise.
 */
function renderCanonicalToolsToAnthropic(
  tools: CanonicalFunctionTool[] | undefined,
  formatSchema?: Record<string, unknown>,
): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  const used = { strictTools: 0, ...(formatSchema ? anthropicStrictSchemaCost(formatSchema) : { optionalParameters: 0, unionParameters: 0 }) };
  return tools.map((tool) => {
    // A Messages input schema is an object schema; an OpenAI function may leave its `type` out (`parameters: {}`).
    const inputSchema = tool.parameters.type === undefined ? { type: 'object', ...tool.parameters } : tool.parameters;
    let strict = tool.strict;
    if (strict === true) {
      const cost = isAnthropicSupportedJsonSchema(inputSchema) ? anthropicStrictSchemaCost(inputSchema) : undefined;
      if (
        cost
        && used.strictTools + 1 <= ANTHROPIC_STRICT_LIMITS.strictTools
        && used.optionalParameters + cost.optionalParameters <= ANTHROPIC_STRICT_LIMITS.optionalParameters
        && used.unionParameters + cost.unionParameters <= ANTHROPIC_STRICT_LIMITS.unionParameters
      ) {
        used.strictTools += 1;
        used.optionalParameters += cost.optionalParameters;
        used.unionParameters += cost.unionParameters;
      } else {
        strict = undefined;
      }
    }
    return {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      input_schema: inputSchema,
      ...(strict !== undefined ? { strict } : {}),
    };
  });
}

function renderCanonicalToolsToOpenAIChat(tools: CanonicalFunctionTool[] | undefined): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parameters: tool.parameters,
      ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
    },
  }));
}

/**
 * A request's functions as Responses tools. A function that left `strict` unset is sent with `strict: false`: Chat
 * Completions and Messages functions are non-strict unless they say so, while Responses makes a function strict
 * when it leaves `strict` out (the function calling guide: "explicitly set `strict: false`" to opt out).
 */
function renderCanonicalToolsToOpenAIResponses(tools: CanonicalFunctionTool[] | undefined): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    parameters: tool.parameters,
    strict: tool.strict ?? false,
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

function normalizeChatToolChoice(
  toolChoice: unknown,
  flatName: FlatToolNamer,
  tools: CanonicalFunctionTool[] | undefined,
): CanonicalToolChoice | undefined {
  // A custom tool is the function it became (see normalizeChatTools).
  const customName = (name: string): string => tools?.find((tool) => tool.origin?.custom === true && tool.origin.name === name)?.name
    ?? flatName(undefined, name, true);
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
  if (choice.type === 'custom' && isPlainObject(choice.custom) && typeof choice.custom.name === 'string' && choice.custom.name.length > 0) {
    return { type: 'function', name: customName(choice.custom.name) };
  }
  if (choice.type === 'allowed_tools' && isPlainObject(choice.allowed_tools)) {
    const { mode, tools: allowed } = choice.allowed_tools;
    const names = (Array.isArray(allowed) ? allowed : []).flatMap((tool) => {
      if (!isPlainObject(tool)) return [];
      if (tool.type === 'custom' && isPlainObject(tool.custom)) return typeof tool.custom.name === 'string' ? [customName(tool.custom.name)] : [];
      const named = isPlainObject(tool.function) ? tool.function : tool;
      return typeof named.name === 'string' ? [named.name] : [];
    });
    return { type: 'allowed_tools', mode: mode === 'required' ? 'required' : 'auto', names };
  }
  return undefined;
}

function normalizeResponsesToolChoice(
  toolChoice: unknown,
  flatName: FlatToolNamer,
  tools: CanonicalFunctionTool[] | undefined,
): CanonicalToolChoice | undefined {
  if (typeof toolChoice === 'string') {
    if (toolChoice === 'auto' || toolChoice === 'none' || toolChoice === 'required') return toolChoice;
    return undefined;
  }
  if (!toolChoice || typeof toolChoice !== 'object' || Array.isArray(toolChoice)) return undefined;
  const choice = toolChoice as Record<string, unknown>;
  if (choice.type === 'function' && typeof choice.name === 'string') {
    // A namespace function goes by the flat name its tool has in this request.
    const name = typeof choice.namespace === 'string' && choice.namespace.length > 0
      ? flatName(choice.namespace, choice.name)
      : choice.name;
    return { type: 'function', name };
  }
  // A custom tool (ToolChoiceCustom names no namespace) is the function it became: the top-level one of that
  // name, else one in a namespace.
  if (choice.type === 'custom' && typeof choice.name === 'string' && choice.name.length > 0) {
    const customs = (tools ?? []).filter((tool) => tool.origin?.custom === true && tool.origin.name === choice.name);
    const tool = customs.find((candidate) => candidate.origin?.namespace === undefined) ?? customs[0];
    return { type: 'function', name: tool ? tool.name : flatName(undefined, choice.name, true) };
  }
  if (choice.type === 'allowed_tools') {
    // Each allowed tool by the flat name it has here; a hosted tool has none and is left out.
    const names = (Array.isArray(choice.tools) ? choice.tools : []).flatMap((tool) => {
      if (!isPlainObject(tool) || typeof tool.name !== 'string') return [];
      if (tool.type === 'function') return [typeof tool.namespace === 'string' && tool.namespace.length > 0 ? flatName(tool.namespace, tool.name) : tool.name];
      if (tool.type === 'custom') {
        const custom = (tools ?? []).find((candidate) => candidate.origin?.custom === true && candidate.origin.name === tool.name);
        return [custom ? custom.name : flatName(undefined, tool.name, true)];
      }
      return [];
    });
    return { type: 'allowed_tools', mode: choice.mode === 'required' ? 'required' : 'auto', names };
  }
  return undefined;
}

function renderCanonicalToolChoiceToAnthropic(toolChoice: CanonicalToolChoice | undefined, parallelToolCalls?: boolean): unknown {
  let choice: Record<string, unknown> | undefined;
  if (toolChoice === 'required') choice = { type: 'any' };
  else if (toolChoice === 'auto' || toolChoice === 'none') choice = { type: toolChoice };
  else if (toolChoice?.type === 'function') choice = { type: 'tool', name: toolChoice.name };
  // Messages has no allowed tools: the seller is offered only those (see the renderer), and must call one or may.
  else if (toolChoice?.type === 'allowed_tools') choice = { type: toolChoice.mode === 'required' ? 'any' : 'auto' };
  // `parallel_tool_calls: false` is Messages' `disable_parallel_tool_use`, which every tool_choice but `none` takes.
  if (parallelToolCalls !== false) return choice;
  if (choice?.type === 'none') return choice;
  return { ...(choice ?? { type: 'auto' }), disable_parallel_tool_use: true };
}

function renderCanonicalToolChoiceToOpenAIChat(toolChoice: CanonicalToolChoice | undefined): unknown {
  if (typeof toolChoice === 'string') return toolChoice;
  if (toolChoice?.type === 'function') {
    return { type: 'function', function: { name: toolChoice.name } };
  }
  if (toolChoice?.type === 'allowed_tools') {
    return { type: 'allowed_tools', allowed_tools: { mode: toolChoice.mode, tools: toolChoice.names.map((name) => ({ type: 'function', function: { name } })) } };
  }
  return undefined;
}

function renderCanonicalToolChoiceToOpenAIResponses(toolChoice: CanonicalToolChoice | undefined): unknown {
  if (typeof toolChoice === 'string') return toolChoice;
  if (toolChoice?.type === 'function') {
    return { type: 'function', name: toolChoice.name };
  }
  if (toolChoice?.type === 'allowed_tools') {
    return { type: 'allowed_tools', mode: toolChoice.mode, tools: toolChoice.names.map((name) => ({ type: 'function', name })) };
  }
  return undefined;
}
