import { estimateTokenCount } from 'tokenx';
import { sameCanonicalModel } from '@antseed/protocol';
import type { SerializedHttpResponse, SerializedHttpResponseChunk } from './types.js';
import { isSpeechAudio } from './speech-audio.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type StreamingResponseOutcome =
  | 'completed'
  | 'incomplete'
  | 'no_answer'
  | 'error'
  | 'cut_off';

export interface StreamingResponseAdapter {
  adaptStart(response: SerializedHttpResponse): SerializedHttpResponse;
  adaptChunk(chunk: SerializedHttpResponseChunk): SerializedHttpResponseChunk[];
  /**
   * Ends an unfinished translated stream with an explicit protocol-native error event carrying
   * `message` (and optional `code`). Returns `[]` if the stream already reached a terminal state.
   */
  failStream?(requestId: string, message: string, code?: string | null): SerializedHttpResponseChunk[];
  /**
   * Canonical terminal verdict of the translated stream, or `null` until the stream has ended.
   * For a Responses client `'no_answer'` ends the stream as `response.failed`; Messages and
   * Chat Completions clients still receive their normal closing frames.
   */
  outcome?(): StreamingResponseOutcome | null;
}

export interface ParsedSseEvent {
  event: string | null;
  data: string;
}

export function parseJsonObject(body: Uint8Array | string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(typeof body === 'string' ? body : decoder.decode(body)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function encodeJson(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

export function encodeText(text: string): Uint8Array {
  return encoder.encode(text);
}

export function openAIResponsesMessageId(responseId: string): string {
  return `msg_${responseId}_1`;
}

/**
 * Marks reasoning this adapter made from a chat model's reasoning: a Responses `reasoning` item's
 * `encrypted_content` and a Messages `thinking` block's `signature`, which a client keeps and sends
 * back unchanged. Both hold the marker and the model the request asked for (the seller's label only
 * when the request named none): the reasoning goes back only to a request for that model.
 */
export const ADAPTER_REASONING_TAG = 'antseed.reasoning.v1:';

/**
 * The `signature` of a `thinking` block this adapter made: the tag, the model, and after a `#` the
 * answer's id, so that no two blocks share one. Model ids hold `:` and `/`, so the id comes last.
 * The `.`, `:` and `#` keep it from reading as base64, the form of a real Messages signature.
 */
export function adapterThinkingSignature(model: string, responseId: string): string {
  return `${ADAPTER_REASONING_TAG}${model}#${responseId}`;
}

/**
 * The thoughts of a Messages history `thinking` block, when this adapter made the block for a
 * request for `model` (see `adapterThinkingSignature`). Any other block gives nothing: one with no
 * signature or another provider's, thoughts for another model (by `sameCanonicalModel`, as for
 * Responses items), sealed reasoning, and `redacted_thinking`. The model is what stands before the
 * last `#`, so a response id that itself holds a `#` reads as another model: that block never goes back,
 * and `withoutAdapterThinkingBlocks` still removes it.
 */
export function adapterThinkingTextFor(block: Record<string, unknown>, model: string | null): string {
  if (block.type !== 'thinking' || typeof block.thinking !== 'string' || model === null) return '';
  if (typeof block.signature !== 'string' || !block.signature.startsWith(ADAPTER_REASONING_TAG)) return '';
  const tagged = block.signature.slice(ADAPTER_REASONING_TAG.length);
  const idStart = tagged.lastIndexOf('#');
  if (idStart <= 0 || !sameCanonicalModel(tagged.slice(0, idStart), model)) return '';
  return isEncryptedReasoning(block, block.thinking) ? '' : block.thinking;
}

/**
 * A chat model's reasoning as a Responses `reasoning` item: the text as `reasoning_text` content,
 * which a Responses client keeps in its history and sends back, tagged with `model` (see the tag).
 */
export function openAIResponsesReasoningItem(responseId: string, text: string, model: string): Record<string, unknown> {
  return {
    type: 'reasoning',
    id: `rs_${responseId}_0`,
    summary: [],
    content: [{ type: 'reasoning_text', text }],
    encrypted_content: `${ADAPTER_REASONING_TAG}${model}`,
  };
}

/** Whether a Responses input item is a reasoning item this adapter made (see `openAIResponsesReasoningItem`). */
export function isAdapterReasoningItem(item: Record<string, unknown>): boolean {
  return item.type === 'reasoning'
    && typeof item.encrypted_content === 'string'
    && item.encrypted_content.startsWith(ADAPTER_REASONING_TAG);
}

/**
 * The reasoning text of a Responses input `reasoning` item, when this adapter made the item for a
 * request for `model`. Reasoning for another model, and any item the adapter did not make (a
 * summary, another provider's encrypted state), gives nothing: a model gets back only its own.
 *
 * "The same model" is the rule routing uses (`sameCanonicalModel`): sellers spell one model
 * `kimi-k3.1-pro`, `kimi-k3-1-pro` or `moonshotai/Kimi-K3.1-Pro`, and a thread can move between them.
 */
export function responsesReasoningTextFor(item: Record<string, unknown>, model: string | null): string {
  if (!isAdapterReasoningItem(item) || !Array.isArray(item.content) || model === null) return '';
  const author = (item.encrypted_content as string).slice(ADAPTER_REASONING_TAG.length);
  if (!sameCanonicalModel(author, model)) return '';
  return item.content
    .filter((part): part is Record<string, unknown> => Boolean(part) && typeof part === 'object')
    .filter((part) => part.type === 'reasoning_text' && typeof part.text === 'string')
    .map((part) => part.text as string)
    .join('');
}

export function openAIResponsesFunctionCallId(callId: string): string {
  return callId.startsWith('fc_') ? callId : `fc_${callId}`;
}

/** Whether an SSE event type or name reports a failure: an Anthropic `error` or an OpenAI Responses `response.failed`. */
export function isStreamErrorType(type: unknown): boolean {
  return type === 'error' || type === 'response.failed';
}

/** Whether a parsed stream event reports a failure: an error event in the OpenAI chat, OpenAI Responses or Anthropic Messages stream. */
export function isStreamError(event: Record<string, unknown>): boolean {
  const error = event.error;
  return isStreamErrorType(event.type) || (Boolean(error) && typeof error === 'object' && !Array.isArray(error));
}

/**
 * Splits streamed SSE text into line fragments across chunk boundaries,
 * handling LF (`\n`), bare CR (`\r`), and CRLF (`\r\n`) split across chunks.
 * Calls `onFragment(start, end, endsLine)` for each slice `text.slice(start, end)`
 * without its line terminator; `endsLine` is true when a line break ended it.
 * Empty input is a no-op so an empty chunk between `\r` and `\n` keeps them one break.
 */
export class SseLineScanner {
  private _pendingCr = false;

  push(text: string, onFragment: (start: number, end: number, endsLine: boolean) => void): void {
    if (text.length === 0) return;
    let i = 0;
    if (this._pendingCr) {
      this._pendingCr = false;
      if (text.charCodeAt(0) === 0x0a) i = 1;
    }
    while (i < text.length) {
      let end = i;
      while (end < text.length) {
        const code = text.charCodeAt(end);
        if (code === 0x0a || code === 0x0d) break;
        end += 1;
      }
      const endsLine = end < text.length;
      onFragment(i, end, endsLine);
      if (!endsLine) return;
      if (text.charCodeAt(end) === 0x0d) {
        if (end + 1 === text.length) this._pendingCr = true;
        else if (text.charCodeAt(end + 1) === 0x0a) end += 1;
      }
      i = end + 1;
    }
  }
}

export function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

export function toNonNegativeInt(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0;
  }
  return Math.floor(parsed);
}

export interface TokenUsage {
  /** Total logical input tokens, including cached input tokens when reported. */
  inputTokens: number;
  outputTokens: number;
  /** Fresh (non-cached) input tokens. Always independent of cachedInputTokens. */
  freshInputTokens: number;
  /** Cached input tokens (prompt cache hits). Independent count, never overlaps freshInputTokens. */
  cachedInputTokens: number;
  /**
   * How many of the fresh tokens the upstream wrote to its prompt cache. A part of
   * `freshInputTokens`, so a reader that ignores it still counts them. Absent when none were reported.
   */
  cacheWriteInputTokens?: number;
}

/**
 * A reply's usage as translation carries it: the counts billing reads, plus how many of the output
 * tokens were reasoning when the reply itemises that. Billing reads `TokenUsage` (`extractUsage`)
 * and never this.
 */
export interface ReportedUsage extends TokenUsage {
  /** Reasoning tokens, a part of `outputTokens`. A reported 0 is kept; absent when the reply itemises none. */
  reasoningTokens?: number;
}

/** Where each API itemises reasoning inside its usage object: `[details, count]`. */
const REASONING_TOKEN_FIELDS = {
  'openai-chat-completions': ['completion_tokens_details', 'reasoning_tokens'],
  'openai-responses': ['output_tokens_details', 'reasoning_tokens'],
  'anthropic-messages': ['output_tokens_details', 'thinking_tokens'],
} as const;

/** The usage object of a reply or stream event, wherever its API puts it (see `extractUsage`). */
function usageObjectOf(parsed: Record<string, unknown>): Record<string, unknown> {
  for (const holder of [parsed, parsed.response, parsed.message]) {
    if (!holder || typeof holder !== 'object') continue;
    const usage = (holder as Record<string, unknown>).usage;
    if (usage && typeof usage === 'object') return usage as Record<string, unknown>;
  }
  return {};
}

/** A protocol whose usage itemises reasoning. */
export type ReasoningUsageProtocol = keyof typeof REASONING_TOKEN_FIELDS;

/**
 * `extractUsage`, with the reasoning token count when the reply itemises one where `protocol`,
 * the reply's own, puts it. Another protocol's field in the same usage object is not read.
 */
export function extractReportedUsage(parsed: Record<string, unknown>, protocol: ReasoningUsageProtocol): ReportedUsage {
  const [detailsField, countField] = REASONING_TOKEN_FIELDS[protocol];
  const details = usageObjectOf(parsed)[detailsField];
  const count = details && typeof details === 'object' ? (details as Record<string, unknown>)[countField] : undefined;
  return typeof count === 'number' && Number.isFinite(count) && count >= 0
    ? { ...extractUsage(parsed), reasoningTokens: Math.floor(count) }
    : extractUsage(parsed);
}

/** The reasoning token count as `protocol` itemises it in a usage object; nothing when the reply reported none. */
export function reasoningUsageFields(
  usage: ReportedUsage,
  protocol: ReasoningUsageProtocol,
): Record<string, unknown> {
  if (usage.reasoningTokens === undefined) return {};
  const [detailsField, countField] = REASONING_TOKEN_FIELDS[protocol];
  return { [detailsField]: { [countField]: usage.reasoningTokens } };
}

/**
 * `end_turn` for a chat answer translated to Responses: the turn ends exactly when the answer
 * makes no tool call. Whether text is a finished answer is the model's to say, not the adapter's.
 */
export function responsesEndTurn(toolCallCount: number): boolean {
  return toolCallCount === 0;
}

/** Plain API-shape facts parsed from image generation requests. */
export interface ImageRequestFacts {
  model?: string;
  size?: string;
  quality?: string;
  resolution?: string;
  requestedImages?: number;
  /** Image files an edit sends (see parseMultipartForm); unset for a generation. */
  inputImages?: number;
  /** Estimated token count of the text prompt only — input images never contribute. */
  promptTokens?: number;
}

/** Plain API-shape usage facts parsed from provider responses. */
export interface ProviderResponseFacts {
  tokenUsage: TokenUsage;
  outputImages?: number;
}

export function extractUsage(parsed: Record<string, unknown>): TokenUsage {
  return readUsage(parsed, true);
}

/**
 * Usage as releases before this one read it: `prompt_tokens_details.cached_tokens` beside a
 * fresh-only `input_tokens` (no `prompt_tokens`, no `input_tokens_details.cached_tokens`) was
 * added on top of the input instead of read as part of it. Only the buyer uses it, to accept an
 * older seller's charge for that shape; nothing bills by it.
 */
export function extractUsageBeforeDetailsSubset(parsed: Record<string, unknown>): TokenUsage {
  return readUsage(parsed, false);
}

function readUsage(parsed: Record<string, unknown>, promptDetailsSelectSubset: boolean): TokenUsage {
  // Direct shape: { usage: {...} } (OpenAI Chat, Anthropic Messages non-streaming)
  // Nested shapes:
  //   - { response: { usage: {...} } } — OpenAI Responses SSE `response.completed`
  //     events from the Codex backend bury usage under `response`.
  //   - { message: { usage: {...} } } — Anthropic Messages streaming
  //     `message_start` event nests usage under `message`. This is where the
  //     full input + cache_read_input_tokens + cache_creation_input_tokens
  //     values live; without this unwrap, every cached Anthropic stream was
  //     metered at only the small "fresh" tail count from `message_delta`,
  //     making on-chain MetadataRecorded.inputTokens look absurdly low.
  let usage: Record<string, unknown> = {};
  if (parsed.usage && typeof parsed.usage === 'object') {
    usage = parsed.usage as Record<string, unknown>;
  } else if (parsed.response && typeof parsed.response === 'object') {
    const inner = parsed.response as Record<string, unknown>;
    if (inner.usage && typeof inner.usage === 'object') {
      usage = inner.usage as Record<string, unknown>;
    }
  } else if (parsed.message && typeof parsed.message === 'object') {
    const inner = parsed.message as Record<string, unknown>;
    if (inner.usage && typeof inner.usage === 'object') {
      usage = inner.usage as Record<string, unknown>;
    }
  }

  const hasPromptTokens = usage.prompt_tokens !== undefined && usage.prompt_tokens !== null;
  const baseInput = toNonNegativeInt(usage.prompt_tokens ?? usage.input_tokens);
  const cacheCreationInputTokens = toNonNegativeInt(usage.cache_creation_input_tokens);
  const outputTokens = toNonNegativeInt(usage.completion_tokens ?? usage.output_tokens);

  // Cache hits arrive in two competing shapes:
  //   - Subset shape (OpenAI Chat/Responses): cached_tokens is a subset of the
  //     total input count, found under prompt_tokens_details or
  //     input_tokens_details. fresh = total - cached.
  //   - Separate shape (Anthropic): cache_read_input_tokens is reported
  //     alongside input_tokens, where input_tokens is already fresh-only.
  //     fresh = input_tokens; total logical input = fresh + cached.
  // Some providers (e.g. Venice) emit BOTH fields for the same cache hit.
  // The input is read as a total (subset shape) when prompt_tokens is non-null,
  // or when either details object has a cached_tokens member, even one that is
  // null: a details object is how the subset shapes report their cache hits,
  // so its presence says the input count already holds them, whatever the
  // value. A top-level cache count (cache_read_input_tokens,
  // prompt_cache_hit_tokens) alone never selects the subset shape.
  const promptDetails = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
    ? (usage.prompt_tokens_details as Record<string, unknown>)
    : {};
  const inputDetails = usage.input_tokens_details && typeof usage.input_tokens_details === 'object'
    ? (usage.input_tokens_details as Record<string, unknown>)
    : {};
  const subsetCached = toNonNegativeInt(promptDetails.cached_tokens ?? inputDetails.cached_tokens);
  const separateCached = toNonNegativeInt(usage.cache_read_input_tokens ?? usage.prompt_cache_hit_tokens);

  const isSubsetShape = hasPromptTokens
    || (promptDetailsSelectSubset && promptDetails.cached_tokens !== undefined)
    || inputDetails.cached_tokens !== undefined;
  const reportedCached = Math.max(subsetCached, separateCached);
  const rawInput = isSubsetShape ? baseInput : baseInput + cacheCreationInputTokens;
  // In the subset shape the cache hits are part of the input count, so they
  // can never exceed it: fresh + cached always equals the input.
  const cachedInputTokens = isSubsetShape ? Math.min(reportedCached, rawInput) : reportedCached;
  const freshInputTokens = isSubsetShape
    ? rawInput - cachedInputTokens
    : rawInput;
  const inputTokens = isSubsetShape
    ? rawInput
    : rawInput + cachedInputTokens;

  // A write count says nothing about the shape: it only marks a part of the fresh input.
  const reportedWrites = promptDetails.cache_write_tokens ?? inputDetails.cache_write_tokens ?? (isSubsetShape ? undefined : usage.cache_creation_input_tokens);

  return {
    inputTokens,
    outputTokens,
    freshInputTokens,
    cachedInputTokens,
    ...(reportedWrites != null ? { cacheWriteInputTokens: Math.min(toNonNegativeInt(reportedWrites), freshInputTokens) } : {}),
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Reads one usage object: `extractUsage`, or an older release's reading of it. */
export type UsageReader = (parsed: Record<string, unknown>) => TokenUsage;

const emptyUsage = (): TokenUsage => ({ inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0 });

/**
 * Folds an answer's usage reports, one at a time, into the usage `streamUsage` reads from them: how a
 * seller bills a response. A colony worker's sealed answer, the clear copy its seller meters and the
 * buyer's check of the two are all read through this, so each counts the same tokens.
 *
 * A Messages stream may split its input over events, each naming some of the counts. With `mergeSplit` the
 * last value named for each count stands, 0 included, unless that leaves no input at all. Without it each
 * event is read alone, and the report with the most input counts: how flat prices are billed, since every released
 * buyer checks them that way. The last input report counts instead with `mergeSplit`, in every API's stream, and with
 * `lastInput`: what a client of a translated answer is shown.
 */
export class UsageTally {
  private readonly final = emptyUsage();
  private readonly estimated = emptyUsage();
  private finalReported = false;
  private reportedAny = false;
  private readonly finalFields: Record<string, unknown> = {};
  private readonly estimatedFields: Record<string, unknown> = {};

  constructor(private readonly mergeSplit = false, private readonly lastInput = false, private readonly read: UsageReader = extractUsage) {}

  /** Count one parsed event (or a buffered body): its usage, if it reports any tokens. */
  add(value: unknown): void {
    if (!isObject(value)) return;
    const reported = usageObjectOf(value);
    // Marked by the upstream as its own early estimate.
    const estimated = reported.estimated === true;
    const merge = this.mergeSplit && !isObject(value.response) && !('prompt_tokens' in reported);
    const fields = estimated ? this.estimatedFields : this.finalFields;
    const named = merge ? Object.entries(reported).filter(([, count]) => count != null) : [];
    const usage = this.read(merge ? { usage: { ...fields, ...Object.fromEntries(named) } } : value);
    const hasInput = usage.inputTokens > 0;
    if (!hasInput && usage.outputTokens <= 0) return;
    const total = estimated ? this.estimated : this.final;
    if (merge && hasInput) for (const [name, count] of named) fields[name] = count;
    this.reportedAny = true;
    if (!estimated) this.finalReported = true;
    if (hasInput && (this.mergeSplit || this.lastInput || usage.inputTokens >= total.inputTokens)) {
      // A report that repeats the input without naming its cache writes leaves the known count standing.
      const repeated = usage.inputTokens === total.inputTokens && usage.cachedInputTokens === total.cachedInputTokens;
      const cacheWrites = usage.cacheWriteInputTokens ?? (repeated ? total.cacheWriteInputTokens : undefined);
      total.inputTokens = usage.inputTokens;
      total.freshInputTokens = usage.freshInputTokens;
      total.cachedInputTokens = usage.cachedInputTokens;
      delete total.cacheWriteInputTokens;
      if (cacheWrites) total.cacheWriteInputTokens = cacheWrites;
    }
    total.outputTokens = Math.max(total.outputTokens, usage.outputTokens);
  }

  /** Whether any report counted tokens. */
  get reported(): boolean {
    return this.reportedAny;
  }

  get usage(): TokenUsage {
    return { ...(this.finalReported ? this.final : this.estimated) };
  }
}

/**
 * `usage`, as a stream reported it last, with the input counts the tally read, so a translated answer keeps
 * the cache hits and cache writes that a later report leaves out.
 */
export function withBilledInput(usage: ReportedUsage, tally: UsageTally): ReportedUsage {
  const { outputTokens: _last, ...input } = tally.usage;
  if (input.inputTokens === 0 && usage.inputTokens === 0) return usage;
  const { cacheWriteInputTokens: _replaced, ...reported } = usage;
  return { ...reported, ...input };
}

export function extractProviderResponseFacts(parsed: Record<string, unknown>): ProviderResponseFacts {
  const tokenUsage = extractUsage(parsed);
  const data = Array.isArray(parsed.data) ? parsed.data : undefined;
  const outputImages = data?.filter(isDeliveredImageOutput).length;

  return {
    tokenUsage,
    ...(outputImages !== undefined ? { outputImages } : {}),
  };
}

/** The text fields an image is priced by, beside its service and count. */
export const IMAGE_PRICE_ATTRIBUTES = ['size', 'quality', 'resolution'] as const;

/** Every request field `extractImageRequestFacts` reads. A seller checks each is spelled exactly. */
export const IMAGE_REQUEST_FIELDS: readonly string[] = ['model', 'service', ...IMAGE_PRICE_ATTRIBUTES, 'n', 'prompt'];

export function extractImageRequestFacts(input: {
  path?: string;
  method?: string;
  body?: Record<string, unknown>;
}): ImageRequestFacts {
  const body = input.body ?? {};
  const facts: ImageRequestFacts = {};
  // Any letter case, as protocol detection and providers read the path.
  const normalizedPath = input.path?.split('?')[0]?.toLowerCase();
  const isOpenAiImageEndpoint = normalizedPath === '/v1/images/generations'
    || normalizedPath === '/v1/images/edits';

  setStringAttr(facts, 'model', body.model ?? body.service);
  for (const key of IMAGE_PRICE_ATTRIBUTES) {
    setStringAttr(facts, key, body[key] ?? body[toCamelCase(key)]);
  }
  if (isOpenAiImageEndpoint) {
    facts.size ??= 'auto';
    facts.quality ??= 'auto';
  }
  // OpenAI image generation/edits default to one output image when `n` is omitted.
  const looksLikeOpenAiImageGeneration = isOpenAiImageEndpoint
    || hasImageOutputAttributes(facts);
  const requestedImages = toOptionalPositiveInt(body.n) ?? (looksLikeOpenAiImageGeneration ? 1 : undefined);

  if (requestedImages !== undefined) {
    facts.requestedImages = requestedImages;
  }
  if (typeof body.prompt === 'string' && body.prompt.length > 0) {
    facts.promptTokens = Math.max(1, estimateTokenCount(body.prompt));
  }
  return facts;
}

/** Every request field `extractSpeechRequestFacts` reads. A seller checks each is spelled exactly. */
export const SPEECH_REQUEST_FIELDS: readonly string[] = ['input', 'voice', 'response_format', 'stream_format'];

/** What an OpenAI `POST /v1/audio/speech` request asks for. */
export interface SpeechRequestFacts {
  /** Unicode code points of `input`: the text read aloud, which speech services bill by. */
  characters: number;
  voice?: string;
  responseFormat?: string;
  /** Set when `stream_format` asks for anything but plain audio, such as a stream of events. */
  eventStream?: true;
}

/** Speech request facts from a JSON body, or null when `input` is missing or not text. */
export function extractSpeechRequestFacts(body: Record<string, unknown> | null | undefined): SpeechRequestFacts | null {
  const input = body?.input;
  if (typeof input !== 'string' || input.length === 0) return null;
  let characters = 0;
  for (const _ of input) characters += 1;
  return {
    characters,
    ...(typeof body?.voice === 'string' ? { voice: body.voice } : {}),
    ...(typeof body?.response_format === 'string' ? { responseFormat: body.response_format } : {}),
    ...(body?.stream_format != null && body.stream_format !== 'audio' ? { eventStream: true as const } : {}),
  };
}

/** Case-insensitive header lookup (`name` in lowercase); '' when absent. */
export function headerValue(headers: Record<string, string>, name: string): string {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1] ?? '';
}

/**
 * Whether a speech response delivered audio: a 2xx answer, not labelled JSON,
 * SSE or text, whose bytes are audio a player can decode (see isSpeechAudio).
 * Some upstreams label JSON errors `audio/mpeg`, so the status and the bytes
 * decide, not the label. `responseFormat` is the request's, for headerless pcm.
 */
export function speechAudioDelivered(
  response: Pick<SerializedHttpResponse, 'statusCode' | 'headers' | 'body'>,
  responseFormat?: string,
): boolean {
  if (response.statusCode < 200 || response.statusCode >= 300) return false;
  const contentType = headerValue(response.headers, 'content-type').toLowerCase();
  if (contentType.includes('json') || contentType.includes('text/event-stream') || contentType.startsWith('text/')) return false;
  return isSpeechAudio(response.body, responseFormat);
}

/** Text fields larger than this are dropped — billing fields are all short. */
export const MAX_MULTIPART_TEXT_FIELD_BYTES = 4096;

/**
 * Extract the text (non-file) fields from a multipart/form-data body, e.g. the
 * model/prompt/n/size fields of an OpenAI `/v1/images/edits` request. File
 * parts (any part with a filename) are skipped, so image payloads are never
 * decoded. Returns null when the content type is not multipart or the boundary
 * is missing/malformed.
 */
export function parseMultipartFormFields(
  body: Uint8Array,
  contentType: string | undefined,
): Record<string, string> | null {
  return parseMultipartForm(body, contentType)?.fields ?? null;
}

/**
 * A multipart/form-data body's text fields (as parseMultipartFormFields reads
 * them) and, in the same pass, how many image files it sends for an OpenAI
 * `/v1/images/edits` request: file parts named `image`, `image[]` or `mask`.
 * Upstreams bill each as input, so the count prices the edit (the
 * `input_images` match key). Parts are named the way sellers read them
 * (parseFormDataDisposition), so buyer and seller count alike. Null when the
 * content type names no boundary.
 */
export function parseMultipartForm(
  body: Uint8Array,
  contentType: string | undefined,
): { fields: Record<string, string>; imageEditFiles: number } | null {
  const fields: Record<string, string> = {};
  let imageEditFiles = 0;
  const read = forEachMultipartPart(body, contentType, (part) => {
    if (part.isFile) {
      if (IMAGE_EDIT_FILE_FIELDS.includes(part.name)) imageEditFiles += 1;
      return;
    }
    // Latin-1 offsets are byte offsets: decode the field's own bytes as UTF-8.
    if (part.name && !(part.name in fields) && part.end - part.start <= MAX_MULTIPART_TEXT_FIELD_BYTES) {
      fields[part.name] = decoder.decode(body.subarray(part.start, part.end));
    }
  });
  return read ? { fields, imageEditFiles } : null;
}

/** The multipart file fields an OpenAI image edit sends images in: the images to edit and the mask. */
export const IMAGE_EDIT_FILE_FIELDS: readonly string[] = ['image', 'image[]', 'mask'];

/** Whether a content type is multipart/form-data. */
export function isMultipartFormData(contentType: string): boolean {
  return /^multipart\/form-data/i.test(contentType.trim());
}

/** Whether a request path is the OpenAI image edit endpoint, in any letter case (as protocol detection and providers read it). */
export function isImageEditPath(path: string): boolean {
  return path.split('?')[0]?.toLowerCase() === '/v1/images/edits';
}

export interface MultipartPart {
  name: string;
  /** Whether the part names a filename (a file part). */
  isFile: boolean;
  /** Byte offsets of the part's content in the body. */
  start: number;
  end: number;
}

/** Calls `visit` for each part of a multipart/form-data body; false when the content type names no boundary. */
export function forEachMultipartPart(
  body: Uint8Array,
  contentType: string | undefined,
  visit: (part: MultipartPart) => void,
): boolean {
  if (!contentType) return false;
  const boundaryMatch = /^multipart\/form-data\s*;.*?boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType.trim());
  const boundary = (boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? '').trim();
  if (!boundary) return false;

  // latin1 keeps a 1:1 byte-to-char mapping so offsets stay byte-accurate
  // even through binary file parts.
  const text = new TextDecoder('latin1').decode(body);
  const delimiter = `--${boundary}`;
  let index = text.indexOf(delimiter);
  while (index !== -1) {
    index += delimiter.length;
    if (text.startsWith('--', index)) break;
    const headerEnd = text.indexOf('\r\n\r\n', index);
    if (headerEnd === -1) break;
    const next = text.indexOf(`\r\n${delimiter}`, headerEnd + 4);
    if (next === -1) break;
    // The part's own Content-Disposition header line, read the way sellers read it.
    const disposition = text.slice(index, headerEnd).split('\r\n')
      .map((line) => /^content-disposition:(.*)$/i.exec(line)?.[1]?.trim())
      .find((value) => value !== undefined);
    const params = disposition === undefined ? undefined : parseFormDataDisposition(disposition);
    const name = params?.get('name');
    if (params && name !== undefined) {
      visit({ name, isFile: params.has('filename') || params.has('filename*'), start: headerEnd + 4, end: next });
    }
    index = next + 2;
  }
  return true;
}

/**
 * The parameters of a `form-data` disposition, keys in lower case; undefined unless every byte is
 * read and no key repeats. Written by hand so that no regex runs over buyer-controlled lengths.
 */
export function parseFormDataDisposition(value: string): Map<string, string> | undefined {
  if (!/^form-data(?:[ \t;]|$)/i.test(value)) return undefined;
  const params = new Map<string, string>();
  let i = 'form-data'.length;
  const skipBlanks = () => { while (value[i] === ' ' || value[i] === '\t') i += 1; };
  for (;;) {
    skipBlanks();
    if (i >= value.length) return params;
    if (value[i] !== ';') return undefined;
    i += 1;
    skipBlanks();
    if (i >= value.length) return params;
    const start = i;
    while (i < value.length && /[A-Za-z0-9*_-]/.test(value[i]!)) i += 1;
    const key = value.slice(start, i).toLowerCase();
    if (key === '' || value[i] !== '=' || params.has(key)) return undefined;
    i += 1;
    let text = '';
    if (value[i] === '"') {
      for (i += 1; ; i += 1) {
        if (i >= value.length) return undefined;
        if (value[i] === '\\' && (value[i + 1] === '"' || value[i + 1] === '\\')) i += 1;
        else if (value[i] === '"') break;
        text += value[i];
      }
      i += 1;
    } else {
      const from = i;
      while (i < value.length && value[i] !== ';' && value[i] !== ' ' && value[i] !== '\t') i += 1;
      text = value.slice(from, i);
      if (text === '' || /["\\]/.test(text)) return undefined;
    }
    params.set(key, text);
  }
}

/**
 * Parse the billing-relevant fields of a request body: JSON objects verbatim,
 * multipart/form-data reduced to its text fields. Returns null for anything
 * else (unparseable JSON, binary, unknown content types).
 */
export function extractRequestBodyFields(
  headers: Record<string, string>,
  body: Uint8Array,
): Record<string, unknown> | null {
  const contentType = headerValue(headers, 'content-type');
  if (contentType && isMultipartFormData(contentType)) {
    return parseMultipartFormFields(body, contentType);
  }
  return parseJsonObject(body);
}

function toOptionalPositiveInt(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
  return parsed;
}

function setStringAttr(target: ImageRequestFacts, key: keyof Omit<ImageRequestFacts, 'requestedImages' | 'inputImages' | 'promptTokens'>, value: unknown): void {
  if (typeof value === 'string' && value.trim().length > 0) {
    target[key] = value.trim();
  }
}

function toCamelCase(key: string): string {
  return key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function hasImageOutputAttributes(attrs: ImageRequestFacts): boolean {
  return attrs.size !== undefined
    || attrs.quality !== undefined
    || attrs.resolution !== undefined;
}

/** Whether an image item (a JSON `data` entry or a streamed completed event) carries an image: a non-empty `b64_json` or `url`. */
export function isDeliveredImageOutput(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return isNonEmptyString(item.b64_json) || isNonEmptyString(item.url);
}

/** Whether a value is a string that holds more than whitespace. */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function toStringContentBlock(block: Record<string, unknown>): string {
  if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') {
    return block.text;
  }
  if (block.type === 'output_text' && typeof block.text === 'string') {
    return block.text;
  }
  if (block.type === 'refusal' && typeof block.refusal === 'string') {
    return block.refusal;
  }
  if (block.type === 'tool_result') {
    return toStringContent(block.content);
  }
  return '';
}

/** Whether reasoning has anything to show: whitespace alone makes no thinking block or reasoning item. */
export function hasReasoningText(text: string): boolean {
  return text.trim().length > 0;
}

/**
 * The reasoning a Chat Completions message or stream delta carries. Kimi, DeepSeek and most
 * OpenAI-compatible servers name it `reasoning_content`; some relays name it `reasoning`. A server
 * that sends both sends the same text twice, so only one is read.
 */
export function chatReasoningText(message: Record<string, unknown>): string {
  const field = chatReasoningField(message);
  return isEncryptedReasoning(message, field) ? '' : field;
}

function chatReasoningField(message: Record<string, unknown>): string {
  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) return message.reasoning_content;
  return typeof message.reasoning === 'string' ? message.reasoning : '';
}

/** How a relay marks an encrypted reasoning item it passes in a chat reasoning field. */
const ENCRYPTED_REASONING_PREFIX = '__ENCRYPTED_REASONING__';

/**
 * Whether a chat message or delta's reasoning `field` holds an encrypted reasoning item instead of
 * text: the relay marks it `reasoning_encrypted: true` or prefixes it `__ENCRYPTED_REASONING__`.
 */
export function isEncryptedReasoning(message: Record<string, unknown>, field: unknown): boolean {
  return message.reasoning_encrypted === true || (typeof field === 'string' && field.includes(ENCRYPTED_REASONING_PREFIX));
}

/** How many characters at the end of `text` could be the start of the encrypted-reasoning marker. */
function possibleMarkerStartLength(text: string): number {
  for (let length = Math.min(text.length, ENCRYPTED_REASONING_PREFIX.length - 1); length > 0; length--) {
    if (ENCRYPTED_REASONING_PREFIX.startsWith(text.slice(text.length - length))) return length;
  }
  return 0;
}

export function toStringContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
      .map(toStringContentBlock)
      .filter((s) => s.length > 0)
      .join('\n');
  }
  if (typeof value === 'object') {
    return toStringContentBlock(value as Record<string, unknown>);
  }
  return String(value);
}

/** Canonical stop reason for an OpenAI Responses answer (streamed or buffered). */
export function openAIResponsesStopReason(
  response: Record<string, unknown>,
  hasToolCalls: boolean,
): string | null {
  if (response.status === 'incomplete') {
    const details = response.incomplete_details && typeof response.incomplete_details === 'object' && !Array.isArray(response.incomplete_details)
      ? response.incomplete_details as Record<string, unknown>
      : {};
    if (details.reason === 'max_output_tokens') return 'length';
    if (details.reason === 'content_filter') return 'content_filter';
    return typeof details.reason === 'string' && details.reason.length > 0 ? details.reason : null;
  }

  return hasToolCalls ? 'tool_calls' : 'stop';
}

/** How a Responses answer reports a canonical finish reason: one cut at a limit is `incomplete`, with the reason. */
export function openAIResponsesEnding(finishReason: string | null): {
  status: 'completed' | 'incomplete';
  incomplete_details?: { reason: string };
} {
  if (finishReason === 'length') return { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } };
  if (finishReason === 'content_filter') return { status: 'incomplete', incomplete_details: { reason: 'content_filter' } };
  // Messages gave up matching the client's schema: no finished answer, and Responses has no reason for it.
  if (finishReason === 'schema_enforcement_failed') return { status: 'incomplete' };
  return { status: 'completed' };
}

/**
 * The status of one item of a Responses answer, streamed or not. An answer cut at a limit was cut in the item it
 * was writing (`writtenLast`), and in any tool call whose arguments stop mid-value or never arrived (`toolClosed`
 * marks a closed no-argument Anthropic tool block whose empty streamed arguments are complete); the other items
 * are whole.
 */
export function openAIResponsesItemStatus(
  ending: { status: 'completed' | 'incomplete' },
  writtenLast: boolean,
  toolArguments?: unknown,
  toolClosed = false,
): 'completed' | 'incomplete' {
  if (ending.status === 'completed') return 'completed';
  return writtenLast || !toolArgumentsWhole(toolArguments, toolClosed) ? 'incomplete' : 'completed';
}

/** Whether a tool call's arguments end where they should: a structured object, a closed no-arg block, or one whole JSON value. */
function toolArgumentsWhole(args: unknown, allowEmpty = false): boolean {
  if (typeof args !== 'string') return true;
  if (args.trim() === '') return allowEmpty;
  try {
    JSON.parse(args);
    return true;
  } catch {
    return false;
  }
}

export function anthropicStopReasonToCanonical(stopReason: unknown): string | null {
  if (typeof stopReason !== 'string' || stopReason.length === 0) return null;
  if (stopReason === 'end_turn') return 'stop';
  if (stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded') return 'length';
  if (stopReason === 'tool_use') return 'tool_calls';
  return stopReason;
}

/** The cache hits and cache writes inside an OpenAI input count, under the details field of its API; nothing when there are none. */
function openAICacheDetails(usage: ReportedUsage, detailsField: 'prompt_tokens_details' | 'input_tokens_details'): Record<string, unknown> {
  const details = {
    ...(usage.cachedInputTokens > 0 ? { cached_tokens: usage.cachedInputTokens } : {}),
    ...(usage.cacheWriteInputTokens ? { cache_write_tokens: usage.cacheWriteInputTokens } : {}),
  };
  return Object.keys(details).length > 0 ? { [detailsField]: details } : {};
}

export function openAIResponsesUsage(usage: ReportedUsage): Record<string, unknown> {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    ...openAICacheDetails(usage, 'input_tokens_details'),
    ...reasoningUsageFields(usage, 'openai-responses'),
  };
}

export function openAIChatUsage(usage: ReportedUsage): Record<string, unknown> {
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    ...openAICacheDetails(usage, 'prompt_tokens_details'),
    ...reasoningUsageFields(usage, 'openai-chat-completions'),
  };
}

/** Messages usage: `input_tokens` is what is left beside the cache hits and the cache writes. */
export function anthropicUsage(usage: ReportedUsage): Record<string, unknown> {
  return {
    input_tokens: usage.freshInputTokens - (usage.cacheWriteInputTokens ?? 0),
    output_tokens: usage.outputTokens,
    ...(usage.cachedInputTokens > 0 ? { cache_read_input_tokens: usage.cachedInputTokens } : {}),
    ...(usage.cacheWriteInputTokens ? { cache_creation_input_tokens: usage.cacheWriteInputTokens } : {}),
    ...reasoningUsageFields(usage, 'anthropic-messages'),
  };
}

/** Extracts visible text and refusal text from a Responses message `content` array or string. */
export function textFromResponsesContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .filter((part): part is Record<string, unknown> => Boolean(part) && typeof part === 'object')
    .map((part) => (
      typeof part.text === 'string'
        ? part.text
        : typeof part.refusal === 'string'
          ? part.refusal
          : ''
    ))
    .filter((text) => text.length > 0)
    .join('\n');
}

export function openAIChatFinishReason(
  finishReason: string | null,
  incomplete: boolean,
  hasToolCalls = false,
): string | null {
  if (incomplete) return finishReason === 'length' || finishReason === 'content_filter' ? finishReason : null;
  if (finishReason === 'schema_enforcement_failed') return 'length';
  return finishReason ?? (hasToolCalls ? 'tool_calls' : 'stop');
}

export function mapFinishReasonToAnthropicStopReason(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value === 'stop') return 'end_turn';
  if (value === 'length') return 'max_tokens';
  if (value === 'tool_calls' || value === 'function_call') return 'tool_use';
  if (value === 'content_filter') return 'refusal';
  return value;
}

/**
 * Splits decoded SSE text pushed chunk by chunk into complete blocks (LF line
 * ends), supporting LF (`\n`) and CRLF (`\r\n`) line endings including CRLF
 * split across chunk boundaries.
 */
export class SseBlockScanner {
  private _partial = '';
  private _block: string[] = [];

  push(text: string): string[] {
    const blocks: string[] = [];
    let start = 0;
    for (;;) {
      const nl = text.indexOf('\n', start);
      if (nl === -1) break;
      const raw = this._partial.length > 0 ? this._partial + text.slice(start, nl) : text.slice(start, nl);
      this._partial = '';
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line.length === 0) {
        if (this._block.length > 0) {
          blocks.push(this._block.join('\n'));
          this._block = [];
        }
      } else {
        this._block.push(line);
      }
      start = nl + 1;
    }
    if (start < text.length) {
      this._partial += text.slice(start);
    }
    return blocks;
  }

  /** Returns any unfinished block at EOF (LF-joined, with no trailing line break), or null if empty. */
  flush(): string | null {
    if (this._partial.length > 0) {
      this._block.push(this._partial);
      this._partial = '';
    }
    if (this._block.length === 0) return null;
    const block = this._block.join('\n');
    this._block = [];
    return block;
  }
}

/** Reads one block's fields as the WHATWG standard defines them (LF or CRLF lines); null for a block with no data. */
export function parseSseBlock(block: string): ParsedSseEvent | null {
  let event: string | null = null;
  const dataLines: string[] = [];
  for (const rawLine of block.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    // The name ends at the first colon, and one space after the colon is not
    // part of the value. A line with no colon is a name with an empty value.
    // A comment has an empty name, so like `id` and `retry` it is not read.
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') {
      event = value || null;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }
  return dataLines.length > 0 ? { event, data: dataLines.join('\n') } : null;
}

/** Parses a complete SSE buffer into its events; `remainder` is any unfinished trailing block (LF-joined, not resumable across chunk boundaries). */
export function parseSseBuffer(buffer: string): { events: ParsedSseEvent[]; remainder: string } {
  const scanner = new SseBlockScanner();
  const events = scanner.push(buffer).flatMap((block) => parseSseBlock(block) ?? []);
  return { events, remainder: scanner.flush() ?? '' };
}

export function encodeSseEvents(events: Array<{ event?: string; data: unknown | string }>): Uint8Array {
  const chunks: string[] = [];
  for (const item of events) {
    if (item.event) {
      chunks.push(`event: ${item.event}\n`);
    }
    const data = typeof item.data === 'string' ? item.data : JSON.stringify(item.data);
    chunks.push(`data: ${data}\n\n`);
  }
  return encoder.encode(chunks.join(''));
}

/** The message of an error body in any of the standards, or a generic one. */
export function extractErrorMessage(parsed: Record<string, unknown>): string {
  const error = parsed.error;
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  if (typeof parsed.message === 'string' && parsed.message.length > 0) return parsed.message;
  if (typeof error === 'string' && error.length > 0) return error;
  return 'Upstream error';
}

/**
 * Whether an SSE event reports a failure, in any of the standards: an `event: error` frame (a seller's
 * relay sends plain text, a vendor JSON), an event of type `error`, or a chunk with an `error` field.
 */
export function isSseFailure(event: ParsedSseEvent, parsed: unknown): boolean {
  if (event.event === 'error') return true;
  if (!parsed || typeof parsed !== 'object') return false;
  const { type, error } = parsed as Record<string, unknown>;
  return type === 'error' || Boolean(error);
}

export function makeStreamingStartResponse(response: SerializedHttpResponse): SerializedHttpResponse {
  return {
    ...response,
    headers: { ...response.headers, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
    body: new Uint8Array(0),
  };
}

// ---------------------------------------------------------------------------
// Shared OpenAI Chat Completions parsing
// ---------------------------------------------------------------------------

export interface ParsedChatResponse {
  id: string;
  model: string;
  textContent: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  finishReason: string | null;
  inputTokens: number;
  outputTokens: number;
}

export function parseChatCompletionResponse(
  parsed: Record<string, unknown>,
  fallbacks: { id: string; model: string },
): ParsedChatResponse {
  const id = typeof parsed.id === 'string' && parsed.id.length > 0 ? parsed.id : fallbacks.id;
  const model = typeof parsed.model === 'string' && parsed.model.length > 0 ? parsed.model : fallbacks.model;

  const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
  const firstChoice = choices[0] && typeof choices[0] === 'object'
    ? (choices[0] as Record<string, unknown>) : null;
  const message = firstChoice?.message && typeof firstChoice.message === 'object'
    ? (firstChoice.message as Record<string, unknown>) : null;

  const textContent = toStringContent(message?.content);

  const toolCalls: ParsedChatResponse['toolCalls'] = [];
  const rawToolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  for (const [i, raw] of rawToolCalls.entries()) {
    if (!raw || typeof raw !== 'object') continue;
    const tc = raw as Record<string, unknown>;
    const fn = tc.function && typeof tc.function === 'object'
      ? (tc.function as Record<string, unknown>) : {};
    toolCalls.push({
      id: typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : `call_${i + 1}`,
      name: typeof fn.name === 'string' ? fn.name : '',
      arguments: typeof fn.arguments === 'string' ? fn.arguments : '{}',
    });
  }

  const finishReason = typeof firstChoice?.finish_reason === 'string' ? firstChoice.finish_reason : null;
  const { inputTokens, outputTokens } = extractUsage(parsed);

  return { id, model, textContent, toolCalls, finishReason, inputTokens, outputTokens };
}

// ---------------------------------------------------------------------------
// Shared OpenAI Chat Completions stream parser
// ---------------------------------------------------------------------------

export interface ChatStreamFinishInfo {
  id: string;
  model: string;
  usage: ReportedUsage;
  finishReason: string | null;
  toolCalls: Array<{ index: number; id: string; name: string; arguments: string }>;
}

export interface ChatStreamCallbacks {
  onText(delta: string): void;
  onReasoning?(delta: string): void;
  onToolCallStart(index: number, id: string, name: string): void;
  onToolCallDelta(index: number, id: string, argumentsDelta: string): void;
  /** The stream ended after saying so, with a `finish_reason` or `[DONE]`. */
  onFinish(info: ChatStreamFinishInfo): void;
  /** The stream reported a failure before saying it finished. `failure` is the event's parsed data. */
  onError(failure: unknown): void;
}

export interface ChatStreamParser {
  getId(): string;
  getModel(): string;
  feed(data: Uint8Array, done: boolean): void;
}

export function createChatStreamParser(
  callbacks: ChatStreamCallbacks,
  fallbacks?: { id?: string; model?: string },
): ChatStreamParser {
  const sseBlocks = new SseBlockScanner();
  const streamDecoder = new TextDecoder();
  let id = fallbacks?.id ?? '';
  let model = fallbacks?.model ?? 'unknown';
  const tally = new UsageTally(false, true);
  let usage: ReportedUsage = { inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0 };
  let finishReason: string | null = null;
  let sawDoneMarker = false;
  const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();
  // Upstream `index` -> our tool call slot. Some OpenAI-compatible upstreams
  // send parallel calls under one index (or none) and tell them apart only by
  // `id`: an id seen before resumes its call, a new one starts a new call
  // instead of appending to the last.
  const slotByIndex = new Map<number, number>();
  const slotById = new Map<string, number>();
  let lastSlot: number | null = null;
  // Once any reasoning is encrypted, the rest of this answer's reasoning is dropped: an encrypted
  // item continues in later deltas without its marker. Text that may be the start of the marker
  // (`__ENCRYPTED_` with `REASONING__…` in the next delta) is held back until the next delta decides.
  let reasoningEncrypted = false;
  let heldReasoning = '';
  const flushHeldReasoning = () => {
    if (heldReasoning.length > 0 && !reasoningEncrypted) callbacks.onReasoning?.(heldReasoning);
    heldReasoning = '';
  };
  const onReasoningDelta = (deltaFields: Record<string, unknown>, reasoningDelta: string) => {
    if (reasoningEncrypted) return;
    if (deltaFields.reasoning_encrypted === true) {
      reasoningEncrypted = true;
      heldReasoning = '';
      return;
    }
    const text = heldReasoning + reasoningDelta;
    const marker = text.indexOf(ENCRYPTED_REASONING_PREFIX);
    if (marker >= 0) {
      reasoningEncrypted = true;
      heldReasoning = '';
      if (marker > 0) callbacks.onReasoning?.(text.slice(0, marker));
      return;
    }
    const held = possibleMarkerStartLength(text);
    heldReasoning = text.slice(text.length - held);
    if (text.length > held) callbacks.onReasoning?.(text.slice(0, text.length - held));
  };

  return {
    getId: () => id,
    getModel: () => model,
    feed(data, done) {
      const decoded = data.length > 0 ? streamDecoder.decode(data, { stream: !done }) : '';

      for (const block of sseBlocks.push(decoded)) {
        const event = parseSseBlock(block);
        if (!event) continue;
        // [DONE] is the stream's last word: nothing after it is part of the answer.
        if (sawDoneMarker || event.data === '[DONE]') {
          sawDoneMarker = true;
          continue;
        }
        const parsed = parseJsonSafe(event.data);
        if (isSseFailure(event, parsed)) {
          if (finishReason === null) callbacks.onError(parsed);
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const p = parsed as Record<string, unknown>;

        if (typeof p.id === 'string' && p.id.length > 0) id = p.id;
        if (typeof p.model === 'string' && p.model.length > 0) model = p.model;

        if (p.usage && typeof p.usage === 'object') {
          tally.add(p);
          usage = withBilledInput(extractReportedUsage(p, 'openai-chat-completions'), tally);
        }

        // Once the first finish reason arrives, only trailing usage and [DONE] still matter.
        if (finishReason !== null) continue;

        const choices = Array.isArray(p.choices) ? p.choices : [];
        const firstChoice = choices[0] && typeof choices[0] === 'object'
          ? choices[0] as Record<string, unknown> : null;
        const delta = firstChoice?.delta && typeof firstChoice.delta === 'object'
          ? firstChoice.delta as Record<string, unknown> : null;

        if (typeof firstChoice?.finish_reason === 'string' && firstChoice.finish_reason.length > 0) {
          finishReason = firstChoice.finish_reason;
        }

        if (delta) {
          const reasoningDelta = chatReasoningField(delta);
          if (reasoningDelta.length > 0 || delta.reasoning_encrypted === true) onReasoningDelta(delta, reasoningDelta);
        }

        // A refusal is the model's answer: it is carried as text, as a refusal in a whole response is.
        const textDelta = (typeof delta?.content === 'string' ? delta.content : '')
          + (typeof delta?.refusal === 'string' ? delta.refusal : '');
        const deltaToolCalls = Array.isArray(delta?.tool_calls) ? delta.tool_calls : [];
        if (textDelta.length > 0 || deltaToolCalls.length > 0) flushHeldReasoning();
        if (textDelta.length > 0) {
          callbacks.onText(textDelta);
        }

        for (const tcRaw of deltaToolCalls) {
          if (!tcRaw || typeof tcRaw !== 'object') continue;
          const tc = tcRaw as Record<string, unknown>;
          const fn = tc.function && typeof tc.function === 'object'
            ? tc.function as Record<string, unknown> : {};
          const incomingId = typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : '';
          const hasIndex = typeof tc.index === 'number' && Number.isFinite(tc.index);
          const rawIdx = hasIndex ? Math.max(0, Math.floor(tc.index as number)) : null;
          let idx = incomingId ? slotById.get(incomingId) : undefined;
          if (idx === undefined) {
            idx = rawIdx !== null ? slotByIndex.get(rawIdx) : (lastSlot ?? undefined);
            const current = idx !== undefined ? toolCalls.get(idx) : undefined;
            if (idx === undefined || (incomingId && current?.id && incomingId !== current.id)) {
              idx = toolCalls.size;
            }
          }
          if (incomingId) slotById.set(incomingId, idx);
          if (rawIdx !== null) slotByIndex.set(rawIdx, idx);
          lastSlot = idx;
          const existing = toolCalls.get(idx);
          const tcId = incomingId || (existing?.id ?? '');
          const tcName = typeof fn.name === 'string' && fn.name.length > 0
            ? fn.name : (existing?.name ?? '');
          const argsDelta = typeof fn.arguments === 'string' ? fn.arguments : '';

          if (!existing) {
            callbacks.onToolCallStart(idx, tcId, tcName);
          }

          toolCalls.set(idx, {
            id: tcId,
            name: tcName,
            arguments: (existing?.arguments ?? '') + argsDelta,
          });

          if (argsDelta.length > 0) {
            callbacks.onToolCallDelta(idx, tcId, argsDelta);
          }
        }
      }

      if (done) {
        flushHeldReasoning();
        if (finishReason !== null || sawDoneMarker) {
          const sorted = [...toolCalls.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([index, tc]) => ({ index, ...tc }));
          callbacks.onFinish({ id, model, usage, finishReason, toolCalls: sorted });
        }
      }
    },
  };
}

/** The error a Responses `failed` carries when the model gave no answer. */
export const NO_ANSWER_ERROR = { code: 'server_error', message: 'The upstream sent no answer' } as const;

/**
 * True when a model stopped normally (`stop`, `tool_calls` or no reason) with no tool call and no
 * text but whitespace: nothing an agent can act on, though reasoning may have come before it. Any
 * other stop (the output limit, a refusal, a content filter, a pause) is the model's own outcome.
 */
export function endedWithoutAnswer(hasText: boolean, hasToolCalls: boolean, finishReason: string | null): boolean {
  return !hasText && !hasToolCalls
    && (finishReason === null || finishReason === 'stop' || finishReason === 'tool_calls');
}
