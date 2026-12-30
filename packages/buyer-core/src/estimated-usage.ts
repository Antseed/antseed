import { extractUsage, extractUsageBeforeDetailsSubset, isEncryptedReasoning, isStreamError, parseJsonObject } from '@antseed/api-adapter';
import { estimateTokensFromBytes, estimateTokensFromBytesSampled } from './pricing.js';
import { readStreamEvents, UsageTally, type ResponseUsage, type StreamEvent, type UsageReader } from './response-usage.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The fields of a chat message or delta that hold what the model wrote. */
const GENERATED_FIELDS = new Set(['content', 'text', 'reasoning_content', 'reasoning', 'refusal', 'tool_calls', 'function_call', 'function', 'name', 'arguments']);
/**
 * Content part types that hold an attachment: OpenAI Chat (`image_url`, `input_audio`, `file`),
 * OpenAI Responses (`input_image`, `input_file`) and Anthropic Messages (`image`, `document`).
 * Their encoded size says nothing about their tokens: a base64 screenshot is hundreds of KB.
 */
const ATTACHMENT_PARTS = new Set(['image_url', 'input_audio', 'file', 'input_image', 'input_file', 'image', 'document']);
/** What one attachment counts as: roughly what chat upstreams bill for an image. */
const ATTACHMENT_TOKENS = 1_290;
/** The reasoning fields of a chat message or delta, which some upstreams fill with an encrypted item instead of text. */
const REASONING_FIELDS = new Set(['reasoning_content', 'reasoning']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export { isStreamError } from '@antseed/api-adapter';

/** Every string the model wrote in a chat message or delta: content, reasoning, tool names and arguments. */
function generatedText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(generatedText).join('');
  if (!isRecord(value)) return '';
  return Object.entries(value)
    // An encrypted reasoning item's size says nothing about the tokens the model reasoned.
    .filter(([key, field]) => GENERATED_FIELDS.has(key) && !(REASONING_FIELDS.has(key) && isEncryptedReasoning(value, field)))
    .map(([, field]) => generatedText(field))
    .join('');
}

/** The text of the choices in a chat response or stream event; null when it has no choices. */
function choicesText(event: Record<string, unknown>): string | null {
  if (!Array.isArray(event.choices)) return null;
  return event.choices.map((choice: Record<string, unknown> | null) => generatedText(choice?.delta ?? choice?.message ?? choice?.text)).join('');
}

/**
 * What a buyer learns when a seller's provider throws. A stream that had started ends in an `error`
 * event with this text, which tells it from an error the upstream reported (`usageForBilling`).
 */
export const PROVIDER_FAILURE_MESSAGE = 'The seller could not complete the request upstream';

const reportsFailure = (event: StreamEvent): boolean =>
  event.names.includes('error') || event.values.some((value) => isRecord(value) && isStreamError(value));

/** The text of a chat answer, sent whole or as an event stream; null for any other body or a stream that failed. */
function chatAnswerText(body: Uint8Array): string | null {
  const whole = parseJsonObject(body);
  if (whole) return choicesText(whole);
  let answer: string | null = null;
  for (const event of readStreamEvents(decoder.decode(body))) {
    if (reportsFailure(event)) return null;
    for (const value of event.values) {
      if (!isRecord(value)) continue;
      const text = choicesText(value);
      if (text !== null) answer = (answer ?? '') + text;
    }
  }
  return answer;
}

/** The tokens of a chat request: its text, with a flat allowance in place of each attachment. */
export function estimatePromptTokens(requestBody: Uint8Array): number {
  return promptTokens(parseJsonObject(requestBody), requestBody);
}

function promptTokens(request: Record<string, unknown> | null, requestBody: Uint8Array): number {
  if (!request) return estimateTokensFromBytes(requestBody);
  let attachments = 0;
  const text = JSON.stringify(request, function (key: string, value: unknown) {
    if (key === '' || !isRecord(value) || typeof value.type !== 'string' || !ATTACHMENT_PARTS.has(value.type)) return value;
    attachments += 1;
    return { type: value.type };
  });
  return estimateTokensFromBytes(encoder.encode(text)) + attachments * ATTACHMENT_TOKENS;
}

const isString = (value: unknown): value is string => typeof value === 'string';

/**
 * Whether a content part is an image in the form its API defines: OpenAI Chat `image_url` (a URL
 * string or `{ url }`), OpenAI Responses `input_image` (`image_url` or `file_id`) or Anthropic
 * Messages `image` (a `source` of a known type). An upstream resizes an image before it reads it, so
 * its tokens stay near the flat allowance however large its encoding is.
 */
function isImagePart(part: Record<string, unknown>): boolean {
  switch (part.type) {
    case 'image_url': return isString(part.image_url) || (isRecord(part.image_url) && isString(part.image_url.url));
    case 'input_image': return isString(part.image_url) || isString(part.file_id);
    case 'image': return isRecord(part.source) && ['base64', 'url', 'file'].includes(part.source.type as string);
    default: return false;
  }
}

/**
 * The image parts of a chat request, found only where the APIs put content: the parts of each message
 * (`messages[].content[]`, Responses `input[].content[]`), of an Anthropic tool result inside them,
 * and of a Responses tool output (`input[].output[]`). An object shaped like an image anywhere else
 * (a tool's input or schema, a default, application data) is text the model reads, and counts as text.
 */
function imageParts(request: Record<string, unknown>): Set<object> {
  const found = new Set<object>();
  const addFrom = (parts: unknown, nested: boolean): void => {
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (!isRecord(part)) continue;
      if (isImagePart(part)) found.add(part);
      else if (nested && part.type === 'tool_result') addFrom(part.content, false);
    }
  };
  for (const list of [request.messages, request.input]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!isRecord(item)) continue;
      addFrom(item.content, true);
      if (item.type === 'function_call_output') addFrom(item.output, false);
    }
  }
  return found;
}

/**
 * The prompt tokens of a chat request, for checks before it goes upstream (buyer limits, whether a
 * reserve covers it): `request` is `body` parsed. Each image part counts the flat allowance, never its
 * base64, which is megabytes of body but not of tokens. Everything else, audio, files, documents and
 * anything image-shaped outside a content part, counts by its bytes as before, so the estimate never
 * drops below what those can cost. The text is sampled (`estimateTokensFromBytesSampled`), and a body
 * without image parts is not written again.
 */
export function estimatePromptTokensForChecks(request: Record<string, unknown>, body: Uint8Array): number {
  const images = imageParts(request);
  if (images.size === 0) return estimateTokensFromBytesSampled(body);
  const text = JSON.stringify(request, (_key: string, value: unknown) => (
    isRecord(value) && images.has(value) ? { type: value.type } : value
  ));
  return estimateTokensFromBytesSampled(encoder.encode(text)) + images.size * ATTACHMENT_TOKENS;
}

const positive = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

/**
 * The most output a chat request allows over all its answers, or 0 for no limit: the larger of its
 * two limit fields (an upstream may read only one) for each of its `n` answers.
 */
export function chatOutputLimit(request: Record<string, unknown> | null): number {
  return Math.max(positive(request?.max_completion_tokens), positive(request?.max_tokens)) * Math.max(1, positive(request?.n));
}

/**
 * What a chat answer that arrived with no usage figure is billed as: the
 * prompt's estimated tokens plus the tokens of the text the model wrote,
 * without the JSON or SSE framing around it, and never more output than the
 * request allowed (the upstream stops there). Counted in full, not sampled:
 * the buyer writes the prompt, and a sample reads only windows it can see. Null for a body that is not a
 * chat answer, and for a stream that reports it failed: neither is billed.
 */
export function estimateChatAnswerUsage(requestBody: Uint8Array, responseBody: Uint8Array): ResponseUsage | null {
  const text = chatAnswerText(responseBody);
  if (text === null) return null;
  const request = parseJsonObject(requestBody);
  const inputTokens = promptTokens(request, requestBody);
  const outputTokens = estimateTokensFromBytes(encoder.encode(text));
  const maxOutputTokens = chatOutputLimit(request);
  return {
    inputTokens,
    freshInputTokens: inputTokens,
    cachedInputTokens: 0,
    outputTokens: maxOutputTokens > 0 ? Math.min(outputTokens, maxOutputTokens) : outputTokens,
  };
}

/** Upstream calls a seller-side agent may make for one request, each up to the request's output limit. */
const AGENT_OUTPUT_MULTIPLIER = 4;
/** The output limit of a request that sets none: above what any current model writes in one answer. */
const DEFAULT_OUTPUT_LIMIT = 128_000;
/** Output tokens any answer may report, however fast it came. */
const OUTPUT_TOKEN_ALLOWANCE = 32_768;
/** Input tokens a seller may add to any request, however fast it answered, before the per-second allowance. */
const ADDED_INPUT_TOKEN_ALLOWANCE = 32_768;
/** Output tokens per second of the answer's time, above any model's generation speed. */
const MAX_OUTPUT_TOKENS_PER_SECOND = 20_000;
/** Input tokens per second a seller-side agent may add to the request's own, above any prefill speed. */
const MAX_ADDED_INPUT_TOKENS_PER_SECOND = 200_000;
/**
 * The most input tokens the buyer counts on top of a request's own: a
 * conversation stored upstream the size of a 1M-token context window, with an
 * agent's turns on top.
 */
const MAX_ADDED_INPUT_TOKENS = 2_000_000;

/**
 * Usage no answer could honestly report, cut to what the buyer agreed to pay
 * for: output up to the limit the request set (`requestedOutputLimit`, or
 * DEFAULT_OUTPUT_LIMIT when it sets none), a few times over for a seller-side
 * agent's several calls. A second bound, by the time the buyer waited
 * (`elapsedMs`), cuts output no model could write in that time, and input
 * beyond the request's own bytes plus what the seller could add to it (its
 * system prompt, an agent's turns) in that time, never more than
 * MAX_ADDED_INPUT_TOKENS. Cached and fresh input are always parts of the
 * input, never more than it. So a seller's usage figure alone can never make
 * the buyer owe more. Usage already within every bound comes back as the same
 * object.
 */
export function boundedUsage(
  usage: ResponseUsage,
  requestBytes: number,
  elapsedMs: number | undefined,
  requestedOutputLimit = 0,
): ResponseUsage {
  const seconds = elapsedMs === undefined ? Infinity : Math.max(0, elapsedMs) / 1000;
  const timeLimit = Math.ceil(OUTPUT_TOKEN_ALLOWANCE + seconds * MAX_OUTPUT_TOKENS_PER_SECOND);
  const requestLimit = (requestedOutputLimit > 0 ? requestedOutputLimit : DEFAULT_OUTPUT_LIMIT) * AGENT_OUTPUT_MULTIPLIER;
  const maxOutput = Math.min(timeLimit, requestLimit);
  const maxInput = Math.ceil(requestBytes + Math.min(ADDED_INPUT_TOKEN_ALLOWANCE + seconds * MAX_ADDED_INPUT_TOKENS_PER_SECOND, MAX_ADDED_INPUT_TOKENS));
  const withinBounds = usage.outputTokens <= maxOutput
    && usage.inputTokens <= maxInput
    && usage.cachedInputTokens <= usage.inputTokens
    && usage.freshInputTokens + usage.cachedInputTokens <= usage.inputTokens;
  if (withinBounds) return usage;
  const inputTokens = Math.min(usage.inputTokens, maxInput);
  const cachedInputTokens = Math.min(usage.cachedInputTokens, inputTokens);
  return {
    inputTokens,
    cachedInputTokens,
    freshInputTokens: Math.min(usage.freshInputTokens, inputTokens - cachedInputTokens),
    outputTokens: Math.min(usage.outputTokens, maxOutput),
  };
}

/** The usage an answer reports, whether it is a stream that reported it failed, and whether its seller cut it, read in one pass. */
function readAnswer(body: Uint8Array, read: UsageReader = extractUsage): { usage: ResponseUsage; failed: boolean; cutBySeller: boolean } {
  const whole = parseJsonObject(body);
  if (whole) return { usage: read(whole), failed: false, cutBySeller: false };
  const tally = new UsageTally(read);
  let failed = false;
  let last: StreamEvent | undefined;
  for (const event of readStreamEvents(decoder.decode(body))) {
    for (const value of event.values) tally.add(value);
    failed ||= reportsFailure(event);
    last = event;
  }
  const cutBySeller = last !== undefined && last.names.includes('error') && last.data === PROVIDER_FAILURE_MESSAGE;
  return { usage: tally.usage, failed, cutBySeller };
}

const reportsTokens = (usage: ResponseUsage): boolean => usage.inputTokens + usage.outputTokens > 0;

/** A carriage return with no line feed after it: a line end to some stream readers and not to others. */
const LONE_CARRIAGE_RETURN = /\r(?!\n)/;

/**
 * Whether `body`, all the seller sent, is a failed stream no seller can charge for, so asking another
 * seller cannot pay twice. Stricter than `usageForBilling`: usage counts also as an older seller reads it,
 * and before the seller cut the stream (a colony-pool worker is paid by its own usage), and a stream whose
 * lines two readers may split differently is never one.
 */
export function failedStreamOwesNothing(body: Uint8Array): boolean {
  const { usage, failed } = readAnswer(body);
  return failed && !reportsTokens(usage)
    && !reportsTokens(readAnswer(body, extractUsageBeforeDetailsSubset).usage)
    && !LONE_CARRIAGE_RETURN.test(decoder.decode(body));
}

/**
 * The usage a paid answer is billed by. The buyer and the seller both call it
 * on the same request and answer bytes, so they agree on the charge: the
 * answer's own usage figure, or, for a delivered chat answer whose figure is
 * missing or all zeros, the estimate (`estimated` is then true). A stream that
 * failed is billed the usage the upstream reported, wherever in the stream it
 * came, and nothing (`owesNothing`) when it reported none or the seller's
 * provider threw.
 */
export function usageForBilling(
  requestBody: Uint8Array | undefined,
  response: { statusCode: number; body: Uint8Array },
  /** How the answer's usage figure is read; only the buyer's check of an older seller's charge passes another. */
  read?: UsageReader,
): { usage: ResponseUsage; estimated: boolean; owesNothing: boolean } {
  const { usage: reported, failed, cutBySeller } = readAnswer(response.body, read);
  // The seller bills nothing for a stream its provider threw in, whatever usage came before.
  const usage = cutBySeller ? new UsageTally(read).usage : reported;
  const owesNothing = failed && !reportsTokens(usage);
  const estimate = requestBody && response.statusCode < 400 && !failed && !reportsTokens(usage)
    ? estimateChatAnswerUsage(requestBody, response.body)
    : null;
  return { usage: estimate ?? usage, estimated: estimate !== null, owesNothing };
}
