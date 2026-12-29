import { isEncryptedReasoning, isStreamError, parseJsonObject, type ImageRequestFacts } from '@antseed/api-adapter';
import type { ServiceTokenPricing } from '@antseed/protocol/peer-metadata';
import { estimateTokensFromBytes, estimateTokensFromBytesSampled, PROMPT_ESTIMATE_TIER_MARGIN } from './pricing.js';
import { parseResponseUsage, readStreamEvents, type ResponseUsage } from './response-usage.js';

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
/** The most one image comes to: upstreams count a large one at up to 4,784. */
const MAX_IMAGE_TOKENS = 4 * ATTACHMENT_TOKENS;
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

/** The text of a chat answer, sent whole or as an event stream; null for any other body or a stream that failed. */
function chatAnswerText(body: Uint8Array): string | null {
  const whole = parseJsonObject(body);
  if (whole) return choicesText(whole);
  let answer: string | null = null;
  for (const event of readStreamEvents(decoder.decode(body))) {
    if (event.names.includes('error')) return null;
    for (const value of event.values) {
      if (!isRecord(value)) continue;
      if (isStreamError(value)) return null;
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
const isFilled = (value: unknown): boolean => isString(value) && value !== '';

/**
 * Whether a content part is an image in the form its API defines: OpenAI Chat `image_url` (a URL
 * string or `{ url }`), OpenAI Responses `input_image` and `computer_screenshot` (`image_url` or `file_id`),
 * `image_generation_call` and the `image` of a code interpreter, or Anthropic Messages `image` (a `source`
 * of a known type). An upstream resizes an image before it reads it, so
 * its tokens stay near the flat allowance however large its encoding is.
 */
function isImagePart(part: Record<string, unknown>): boolean {
  switch (part.type) {
    case 'image_url': return isString(part.image_url) || (isRecord(part.image_url) && isString(part.image_url.url));
    case 'input_image':
    case 'computer_screenshot': return isString(part.image_url) || isString(part.file_id);
    case 'image_generation_call': return isString(part.result);
    case 'image': return isString(part.url) || isRecord(part.source) && ['base64', 'url', 'file'].includes(part.source.type as string);
    default: return false;
  }
}

/** A link to content, not the content itself (a `data:` URL or plain base64). */
const isLink = (value: unknown): boolean => isString(value) && /^(?!data:)[a-z][a-z\d+.-]*:/i.test(value);

/**
 * Whether a content part names a file or video it doesn't carry, by id or link: Chat `file` and `video_url`,
 * Responses `input_file` and `input_video`, or Anthropic `document`.
 */
function isFileReference(part: Record<string, unknown>): boolean {
  switch (part.type) {
    case 'file': return isRecord(part.file) && (isFilled(part.file.file_id) || isLink(part.file.file_data));
    case 'video_url':
    case 'input_video': return isLink(isRecord(part.video_url) ? part.video_url.url : part.video_url);
    case 'input_file': return isFilled(part.file_id) || isFilled(part.file_url);
    case 'document': return isRecord(part.source) && ['url', 'file'].includes(part.source.type as string);
    default: return false;
  }
}

/**
 * The content parts of a chat request, found only where the APIs put them: in each message, tool result
 * and document made of parts, in the output of a Responses item, and the images of an earlier answer sent
 * back. An object shaped like an image anywhere else (a tool's input or schema, a default, application
 * data) is text the model reads, and counts as text.
 */
function contentParts(request: Record<string, unknown>): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  // The deepest is a document in a tool result: message, tool result, document, part.
  const addFrom = (parts: unknown, levels: number): void => {
    for (const part of [parts].flat()) {
      if (!isRecord(part)) continue;
      found.push(part);
      if (levels === 1) continue;
      for (const inner of [part.content, part.output, part.outputs, part.images, isRecord(part.source) && part.source.content]) addFrom(inner, levels - 1);
    }
  };
  addFrom(request.messages, 4);
  addFrom(request.input, 4);
  return found;
}

/** A chat request as sent, with the data of its image parts left out, and how many there are. Throws when it is nested too deeply to write again. */
function withoutImages(request: Record<string, unknown>, body: Uint8Array): { body: Uint8Array; images: number } {
  const images = new Set<object>(contentParts(request).filter(isImagePart));
  if (images.size === 0) return { body, images: 0 };
  const text = JSON.stringify(request, (_key: string, value: unknown) => (
    isRecord(value) && images.has(value) ? { type: value.type } : value
  ));
  return { body: encoder.encode(text), images: images.size };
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
  const { body: text, images } = withoutImages(request, body);
  return estimateTokensFromBytesSampled(text) + images * ATTACHMENT_TOKENS;
}

/** `estimatePromptTokensForChecks` of a request as sent: by its bytes alone when it is not a JSON object, or nested too deeply to write again. */
export function estimateRequestPromptTokens(body: Uint8Array, parsed = parseJsonObject(body)): number {
  try {
    if (parsed) return estimatePromptTokensForChecks(parsed, body);
  } catch { /* by its bytes */ }
  return estimateTokensFromBytesSampled(body);
}

/**
 * The characters of a text that aren't blank, and how many tokens those come to that an upstream may count
 * one by one, far above the estimate (`dense`): digits, marks, unbroken runs such as base64, and scripts
 * other than Latin, Greek, Cyrillic, kana and Chinese. Reads every byte once, a few milliseconds a megabyte,
 * so it also sees what lies between the samples of an estimate.
 */
function countText(bytes: Uint8Array): { visible: number; dense: number } {
  let [visible, dense, run, denseInRun] = [0, 0, 0, 0];
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    // The later bytes of a character.
    if (byte >= 0x80 && byte < 0xc0) continue;
    const letter = (byte | 0x20) >= 0x61 && (byte | 0x20) <= 0x7a;
    // Letters, digits and + / = - _
    const inRun = letter || (byte >= 0x30 && byte <= 0x39) || byte === 0x2b || byte === 0x2f || byte === 0x3d || byte === 0x2d || byte === 0x5f;
    if (!inRun) run = denseInRun = 0;
    if (byte <= 0x20) continue;
    visible += 1;
    // By the first byte of the character: U+00C0 to U+04FF, kana, and U+4000 to U+9FFF.
    const sparse = letter || (byte >= 0xc3 && byte <= 0xd3) || (byte === 0xe3 && bytes[i + 1]! >= 0x81 && bytes[i + 1]! <= 0x83) || (byte >= 0xe4 && byte <= 0xe9);
    if (!sparse) dense += byte >= 0xf0 ? 2 : 1;
    if (!inRun) continue;
    run += 1;
    if (!sparse) denseInRun += 1;
    if (run === 64) {
      dense += run - denseInRun;
      run = denseInRun = 0;
    }
  }
  return { visible, dense };
}

/** No text of a prompt comes to fewer tokens than this in the checks at context tiers, whatever its estimate: half its characters that aren't blank. */
const promptFloor = (visible: number): number => Math.ceil(visible / 2);

/** Tools the upstream runs itself, by their type in the Messages and Responses APIs. The client runs bash, text editor, computer and memory tools. */
const UPSTREAM_TOOLS = /^(web_search|web_fetch|file_search|code_interpreter|code_execution|mcp)(_|$)/;

/** The input an answer can be billed for at a cache-write price or context tiers, by the request alone (see `requestInputLimit`). */
export interface RequestInputLimit {
  /** The most the request itself comes to once the upstream counts it: the context tier it can reach. */
  prompt: number;
  /** Its size in bytes, each image counted as its tokens. */
  size: number;
  /** Whether it names input it doesn't carry: a stored conversation, prompt or item, or a file other than an image by id or link. Any tier can apply then. */
  namesStoredInput: boolean;
  /** The most input that counts for its answer. Absent when the upstream can add more: the bound of any answer (`boundedUsage`) holds. */
  counted?: number;
}

/** `withoutImages`, or the body as sent when it is not a JSON object or nested too deeply to write again. */
function textOf(body: Uint8Array, request: Record<string, unknown> | null): { body: Uint8Array; images: number } {
  try {
    if (request) return withoutImages(request, body);
  } catch { /* by its bytes */ }
  return { body, images: 0 };
}

/**
 * How large a prompt of `estimate` tokens may come out, for a seller's check before it starts work at
 * context tiers: with the margin of an estimate, and never below what its whole text says.
 */
export function largestPromptForChecks(body: Uint8Array, estimate: number): number {
  return Math.max(estimate * PROMPT_ESTIMATE_TIER_MARGIN, promptFloor(countText(textOf(body, parseJsonObject(body)).body).visible));
}

/**
 * How much input an answer to this request can be billed for at a cache-write price or context tiers.
 * The buyer writes the request, so no figure in the answer changes it. An agent that serves a request
 * can't have such prices, so what the seller adds to it is a prompt of its own, not an agent's turns.
 */
export function requestInputLimit(body: Uint8Array, request = parseJsonObject(body)): RequestInputLimit {
  const sent = textOf(body, request);
  const estimate = estimateTokensFromBytesSampled(sent.body);
  const images = sent.images * MAX_IMAGE_TOKENS;
  const { visible, dense } = countText(sent.body);
  const prompt = Math.max(estimate * PROMPT_ESTIMATE_TIER_MARGIN, estimate + dense, promptFloor(visible)) + images;
  const conversation = request?.conversation;
  const namesStoredInput = request !== null && (isFilled(request.previous_response_id)
    || isFilled(isRecord(conversation) ? conversation.id : conversation)
    || (isRecord(request.prompt) && isFilled(request.prompt.id))
    || [request.input].flat().some((item) => isRecord(item) && item.type === 'item_reference' && isFilled(item.id))
    || contentParts(request).some(isFileReference));
  const upstreamAdds = namesStoredInput || isRecord(request?.web_search_options)
    || [request?.tools].flat().some((tool) => isRecord(tool) && isString(tool.type) && UPSTREAM_TOOLS.test(tool.type))
    || [request?.mcp_servers].flat().some(isRecord);
  // No token is shorter than a byte.
  const size = sent.body.length + images;
  return { prompt, size, namesStoredInput, ...(upstreamAdds ? {} : { counted: size + ADDED_INPUT_TOKEN_ALLOWANCE }) };
}

/** `requestInputLimit` of an image request, by what the buyer read of it: the pictures of an edit are in its body, a form or JSON. */
export function imageInputLimit(facts: ImageRequestFacts, request: Record<string, unknown> | null): RequestInputLimit {
  const pictures = facts.inputImages || [request?.image, request?.images, request?.mask].flat().filter(Boolean).length;
  const prompt = (facts.promptTokens ?? 0) * PROMPT_ESTIMATE_TIER_MARGIN + pictures * MAX_IMAGE_TOKENS;
  return { prompt, size: prompt, namesStoredInput: false, counted: prompt + ADDED_INPUT_TOKEN_ALLOWANCE };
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
 * MAX_ADDED_INPUT_TOKENS, or than `mostInput`. Cached and fresh input are always parts of the
 * input, never more than it, and cache writes a part of the fresh input. So a seller's usage figure alone can never make
 * the buyer owe more. Usage already within every bound comes back as the same
 * object.
 */
export function boundedUsage(
  usage: ResponseUsage,
  requestBytes: number,
  elapsedMs: number | undefined,
  requestedOutputLimit = 0,
  mostInput = Infinity,
): ResponseUsage {
  const seconds = elapsedMs === undefined ? Infinity : Math.max(0, elapsedMs) / 1000;
  const timeLimit = Math.ceil(OUTPUT_TOKEN_ALLOWANCE + seconds * MAX_OUTPUT_TOKENS_PER_SECOND);
  const requestLimit = (requestedOutputLimit > 0 ? requestedOutputLimit : DEFAULT_OUTPUT_LIMIT) * AGENT_OUTPUT_MULTIPLIER;
  const maxOutput = Math.min(timeLimit, requestLimit);
  const maxInput = Math.min(mostInput, Math.ceil(requestBytes + Math.min(ADDED_INPUT_TOKEN_ALLOWANCE + seconds * MAX_ADDED_INPUT_TOKENS_PER_SECOND, MAX_ADDED_INPUT_TOKENS)));
  const withinBounds = usage.outputTokens <= maxOutput
    && usage.inputTokens <= maxInput
    && usage.cachedInputTokens <= usage.inputTokens
    && usage.freshInputTokens + usage.cachedInputTokens <= usage.inputTokens
    && (usage.cacheWriteInputTokens ?? 0) <= usage.freshInputTokens;
  if (withinBounds) return usage;
  const inputTokens = Math.min(usage.inputTokens, maxInput);
  const cachedInputTokens = Math.min(usage.cachedInputTokens, inputTokens);
  const freshInputTokens = Math.min(usage.freshInputTokens, inputTokens - cachedInputTokens);
  return {
    inputTokens,
    cachedInputTokens,
    freshInputTokens,
    outputTokens: Math.min(usage.outputTokens, maxOutput),
    ...(usage.cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens: Math.min(usage.cacheWriteInputTokens, freshInputTokens) } : {}),
  };
}

/**
 * The usage a paid answer is billed by. The buyer and the seller both call it
 * on the same request and answer bytes, so they agree on the charge: the
 * answer's own usage figure, or, for a delivered chat answer whose figure is
 * missing or all zeros, the estimate (`estimated` is then true).
 */
export function usageForBilling(
  requestBody: Uint8Array,
  response: { statusCode: number; body: Uint8Array },
  pricing?: ServiceTokenPricing | null,
): { usage: ResponseUsage; estimated: boolean } {
  const usage = parseResponseUsage(response.body, pricing);
  if (response.statusCode >= 400 || usage.inputTokens + usage.outputTokens > 0) return { usage, estimated: false };
  const estimate = estimateChatAnswerUsage(requestBody, response.body);
  return estimate ? { usage: estimate, estimated: true } : { usage, estimated: false };
}
