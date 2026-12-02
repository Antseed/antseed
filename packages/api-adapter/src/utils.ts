import { estimateTokenCount } from 'tokenx';
import { sameCanonicalModel } from '@antseed/protocol';
import type { SerializedHttpResponse, SerializedHttpResponseChunk } from './types.js';
import { isSpeechAudio } from './speech-audio.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface StreamingResponseAdapter {
  adaptStart(response: SerializedHttpResponse): SerializedHttpResponse;
  adaptChunk(chunk: SerializedHttpResponseChunk): SerializedHttpResponseChunk[];
  /**
   * An event to send while the seller is silent, so the client's stream reader sees activity: one the client's
   * protocol defines and that changes nothing in the answer. Null before the answer started, after it ended,
   * and for a protocol that defines none (Chat Completions).
   */
  keepAlive?(): Uint8Array | null;
}

export interface ParsedSseEvent {
  event: string | null;
  data: string;
}

export function parseJsonObject(body: Uint8Array): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(decoder.decode(body)) as unknown;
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

/**
 * The id of a translated answer's `ordinal`-th message item, counted from 1: each run of text between tool calls
 * is its own message, and the first keeps the id an answer's one message always had.
 */
export function openAIResponsesMessageId(responseId: string, ordinal = 1): string {
  return `msg_${responseId}_${ordinal}`;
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

/**
 * Hands out the ids of one answer's tool calls or items, so that no two share one. An id not taken yet
 * stays as it is; one taken already gets the first free `<id>_<n>`, counting from 2. Ids that differ
 * only by an `fc_` prefix, or a made-up id a seller also gave, would otherwise collide.
 */
export function createUniqueIds(fit: (id: string, suffix: string) => string = (id, suffix) => `${id}${suffix}`): (id: string) => string {
  const taken = new Set<string>();
  return (id) => {
    let unique = fit(id, '');
    for (let n = 2; taken.has(unique); n += 1) unique = fit(id, `_${n}`);
    taken.add(unique);
    return unique;
  };
}

/** A 32-bit FNV-1a hash of a string's UTF-16 code units, as 8 hex digits. */
export function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, '0');
}

/**
 * `id` with `suffix`, in at most `max` characters (code points): as it is when it fits, else its start, a hash of
 * the whole id (so two ids that share their start stay apart) and the suffix. The same id always fits the same way.
 */
export function fitId(id: string, suffix: string, max: number): string {
  const whole = `${id}${suffix}`;
  const chars = Array.from(whole);
  if (chars.length <= max) return whole;
  const tail = `_${fnv1aHex(id)}${suffix}`;
  return Array.from(id).slice(0, Math.max(0, max - tail.length)).join('') + tail;
}

/**
 * The ids of one whole answer's tool calls, each distinct: the seller's ids first, in order, then a made-up
 * `fallback(i)` for a call that came without one, never one a seller's call holds.
 */
export function uniqueToolCallIds(ids: string[], fallback: (index: number) => string): string[] {
  const take = createUniqueIds();
  const given = ids.map((id) => (id.length > 0 ? take(id) : ''));
  return given.map((id, index) => (id.length > 0 ? id : take(fallback(index))));
}

/**
 * The ids of one streamed answer's tool calls, each distinct, by the call's index: the first id a call
 * gets is the one every later event of that call names. A call that came without one gets `fallback(index)`.
 */
export function createStreamToolCallIds(fallback: (index: number) => string): (index: number, id: string) => string {
  const take = createUniqueIds();
  const byIndex = new Map<number, string>();
  return (index, id) => {
    let assigned = byIndex.get(index);
    if (assigned === undefined) {
      assigned = take(id.length > 0 ? id : fallback(index));
      byIndex.set(index, assigned);
    }
    return assigned;
  };
}

/** What a Messages tool_use `id` and tool_result `tool_use_id` may hold (the Messages API's pattern for both). */
const MESSAGES_TOOL_ID = /^[a-zA-Z0-9_-]+$/;
/** The start of a Messages tool id that stands for an OpenAI id Messages does not take (see messagesToolId). */
const ENCODED_TOOL_ID_PREFIX = 'toolid_b64_';
const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function base64UrlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = i + 2 < bytes.length ? 4 : i + 1 < bytes.length ? 3 : 2;
    for (let c = 0; c < chars; c++) out += BASE64URL[(n >> (18 - 6 * c)) & 63];
  }
  return out;
}

function base64UrlDecode(text: string): string | null {
  if (text.length % 4 === 1) return null;
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of text) {
    const digit = BASE64URL.indexOf(char);
    if (digit < 0) return null;
    value = (value << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/**
 * A tool call id as a Messages `tool_use.id` or `tool_result.tool_use_id` may hold it (letters, digits, `_` and
 * `-`). An OpenAI id may hold any character (`functions.get_weather:0`), so one Messages does not take, or one that
 * starts like an encoded id, is sent as `toolid_b64_<base64url of the id>`. The encoding is the same for a call and
 * its result, and reversible (see openAIToolIdFromMessages), so the id reaches its seller again as it wrote it.
 */
export function messagesToolId(id: string): string {
  return MESSAGES_TOOL_ID.test(id) && !id.startsWith(ENCODED_TOOL_ID_PREFIX) ? id : `${ENCODED_TOOL_ID_PREFIX}${base64UrlEncode(id)}`;
}

/** The OpenAI id a Messages tool id stands for: the id messagesToolId encoded, or the id as it is. */
export function openAIToolIdFromMessages(id: string): string {
  if (!id.startsWith(ENCODED_TOOL_ID_PREFIX)) return id;
  const decoded = base64UrlDecode(id.slice(ENCODED_TOOL_ID_PREFIX.length));
  return decoded !== null && messagesToolId(decoded) === id ? decoded : id;
}

/** The item id of a `custom_tool_call`, which a Responses server starts with `ctc_`. */
export function openAIResponsesCustomToolCallId(callId: string): string {
  return callId.startsWith('ctc_') ? callId : `ctc_${callId}`;
}

/**
 * The plain-text input of a call to a Responses `custom` tool, which a seller without custom tools called as a
 * function of one string, `input` (see normalizeResponsesTools). Arguments cut before they closed (an answer
 * stopped at its output limit) give the input written so far. Arguments without an `input` string are passed
 * on as their JSON, so the tool shows the model what it sent rather than running on nothing.
 */
export function customToolInput(args: Record<string, unknown> | string): string {
  const parsed = typeof args === 'string' ? (args.trim() === '' ? {} : parseJsonSafe(args)) : args;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const { input } = parsed as Record<string, unknown>;
    if (typeof input === 'string') return input;
    return Object.keys(parsed).length > 0 ? JSON.stringify(parsed) : '';
  }
  if (typeof args !== 'string') return '';
  // A JSON string is the input itself; arguments that are not a JSON object at all are the input as written
  // (a seller that wrote the custom tool's raw text). Only an object cut before it closed is read so far.
  if (typeof parsed === 'string' && parsed !== args) return parsed;
  return /^\s*\{/.test(args) ? customToolInputSoFar(args) : args;
}

const CUSTOM_INPUT_OPENING = /^\s*\{\s*"input"\s*:\s*"/;
const JSON_ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/**
 * The part of a custom call's `input` that the arguments streamed so far hold whole: the JSON string after
 * `{"input":"`, decoded up to its closing quote or up to an escape that has not fully arrived (a surrogate pair
 * counts as one). It only grows as arguments arrive, so a stream sends the difference as an input delta.
 */
export function customToolInputSoFar(args: string): string {
  const opening = CUSTOM_INPUT_OPENING.exec(args);
  return opening ? decodeJsonStringSoFar(args.slice(opening[0].length)).text : '';
}

/** What may begin the opening `{"input":"` before it has fully arrived (see CUSTOM_INPUT_OPENING). */
const CUSTOM_INPUT_OPENING_PREFIX = /^\s*(?:\{\s*(?:"(?:i(?:n(?:p(?:u(?:t(?:"\s*(?::\s*)?)?)?)?)?)?)?)?)?$/;

/**
 * A decoder of a custom call's `input` as its arguments stream in: each call takes the next argument delta and
 * returns the input text it completes, so the texts it returns, joined, are always customToolInputSoFar of the
 * arguments so far. It keeps its place, so each delta costs time in its own length, never in the whole input's: an
 * escape or a surrogate pair cut by a delta waits, undecoded, for the rest of it.
 */
export function createCustomToolInputDecoder(): (delta: string) => string {
  // `opening` until `{"input":"` has arrived, `string` while in the input, `closed` after it or when the
  // arguments are no such object.
  let state: 'opening' | 'string' | 'closed' = 'opening';
  // What has arrived and is not decoded yet: the opening so far, or an escape cut by a delta.
  let pending = '';
  return (delta) => {
    if (state === 'closed') return '';
    pending += delta;
    if (state === 'opening') {
      const opening = CUSTOM_INPUT_OPENING.exec(pending);
      if (!opening) {
        if (!CUSTOM_INPUT_OPENING_PREFIX.test(pending)) {
          state = 'closed';
          pending = '';
        }
        return '';
      }
      state = 'string';
      pending = pending.slice(opening[0].length);
    }
    const { text, used, closed } = decodeJsonStringSoFar(pending);
    pending = pending.slice(used);
    if (closed) {
      state = 'closed';
      pending = '';
    }
    return text;
  };
}

/**
 * The text of a JSON string's body as far as `body` holds it whole: up to its closing quote (`closed`), or up to an
 * escape that has not fully arrived (a surrogate pair counts as one), with the characters of `body` it used.
 */
function decodeJsonStringSoFar(body: string): { text: string; used: number; closed: boolean } {
  const out: string[] = [];
  let i = 0;
  let closed = false;
  const hexAt = (at: number): number | null => {
    const hex = body.slice(at, at + 4);
    return /^[0-9a-fA-F]{4}$/.test(hex) ? parseInt(hex, 16) : null;
  };
  while (i < body.length) {
    // A run of plain characters at once.
    let end = i;
    while (end < body.length && body[end] !== '"' && body[end] !== '\\') end += 1;
    if (end > i) {
      out.push(body.slice(i, end));
      i = end;
      continue;
    }
    if (body[i] === '"') {
      closed = true;
      break;
    }
    const escape = body[i + 1];
    if (escape === undefined) break;
    if (escape !== 'u') {
      out.push(JSON_ESCAPES[escape] ?? escape);
      i += 2;
      continue;
    }
    const code = hexAt(i + 2);
    if (code === null) break;
    if (code >= 0xd800 && code <= 0xdbff) {
      // A high surrogate waits for its low half, so a character is never sent in two pieces.
      if (body.length < i + 12) break;
      const low = body.slice(i + 6, i + 8) === '\\u' ? hexAt(i + 8) : null;
      if (low !== null && low >= 0xdc00 && low <= 0xdfff) {
        out.push(String.fromCharCode(code, low));
        i += 12;
        continue;
      }
    }
    out.push(String.fromCharCode(code));
    i += 6;
  }
  return { text: out.join(''), used: i, closed };
}

/** The largest exponent written out in full: beyond it a double is 0 or infinite, and the text would only grow. */
const MAX_PLAIN_EXPONENT = 400;

/**
 * A JSON number in exponent form (`1e-7`, `2.5E+8`) written without one, as the same decimal text (`0.0000001`), so
 * it parses to the same value: the digits move, nothing is rounded. A partial-JSON reader (the Messages SDKs') reads
 * an `e` as a letter, which would cut the number. Any other token is returned as it is, as is an exponent so large
 * that its number is no finite double.
 */
export function plainJsonNumber(token: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(token);
  if (!match) return token;
  const [, sign, whole, fraction = '', exponentText] = match as unknown as [string, string, string, string | undefined, string];
  const exponent = Number(exponentText);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > MAX_PLAIN_EXPONENT) {
    const value = Number(token);
    return value === 0 ? `${sign}0` : token;
  }
  const digits = whole + fraction;
  const point = whole.length + exponent;
  const text = point <= 0
    ? `0.${'0'.repeat(-point)}${digits}`
    : point >= digits.length
      ? digits + '0'.repeat(point - digits.length)
      : `${digits.slice(0, point)}.${digits.slice(point)}`;
  const [integer = '0', decimals] = text.split('.');
  const trimmed = integer.replace(/^0+(?=\d)/, '');
  return `${sign}${decimals !== undefined ? `${trimmed}.${decimals}` : trimmed}`;
}

/** JSON text with each number in exponent form written without one (see plainJsonNumber); strings are left as they are. */
export function plainJsonNumbers(json: string): string {
  return json.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?[eE][+-]?\d+/g, (token) => (token.startsWith('"') ? token : plainJsonNumber(token)));
}

/**
 * One token's log probability, with its most likely alternatives, as both OpenAI APIs give it: a Chat choice's
 * `logprobs.content` and a Responses `output_text.logprobs` have the same fields. Chat's `bytes` may be null.
 */
export interface TokenLogprob {
  token: string;
  logprob: number;
  bytes: number[] | null;
  top_logprobs: Array<{ token: string; logprob: number; bytes: number[] | null }>;
}

function logprobBytes(value: unknown): number[] | null {
  return Array.isArray(value) && value.every((byte) => typeof byte === 'number') ? value as number[] : null;
}

/** The token log probabilities in a list from either OpenAI API; an entry without a token and a logprob is left out. */
export function readTokenLogprobs(value: unknown): TokenLogprob[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw): TokenLogprob[] => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const entry = raw as Record<string, unknown>;
    if (typeof entry.token !== 'string' || typeof entry.logprob !== 'number') return [];
    const top = Array.isArray(entry.top_logprobs) ? entry.top_logprobs : [];
    return [{
      token: entry.token,
      logprob: entry.logprob,
      bytes: logprobBytes(entry.bytes),
      top_logprobs: top.flatMap((alternative) => {
        if (!alternative || typeof alternative !== 'object') return [];
        const { token, logprob, bytes } = alternative as Record<string, unknown>;
        return typeof token === 'string' && typeof logprob === 'number' ? [{ token, logprob, bytes: logprobBytes(bytes) }] : [];
      }),
    }];
  });
}

/** Log probabilities as a Responses `output_text` has them: `bytes` is a list there, the token's UTF-8 when Chat gave none. */
export function responsesTokenLogprobs(logprobs: TokenLogprob[]): Array<Record<string, unknown>> {
  const utf8 = (token: string): number[] => [...new TextEncoder().encode(token)];
  return logprobs.map((entry) => ({
    token: entry.token,
    bytes: entry.bytes ?? utf8(entry.token),
    logprob: entry.logprob,
    top_logprobs: entry.top_logprobs.map((alternative) => ({ token: alternative.token, bytes: alternative.bytes ?? utf8(alternative.token), logprob: alternative.logprob })),
  }));
}

/** Log probabilities as a Chat choice's `logprobs.content` has them. */
export function chatTokenLogprobs(logprobs: TokenLogprob[]): Array<Record<string, unknown>> {
  return logprobs.map((entry) => ({
    token: entry.token,
    logprob: entry.logprob,
    bytes: entry.bytes,
    top_logprobs: entry.top_logprobs.map((alternative) => ({ token: alternative.token, logprob: alternative.logprob, bytes: alternative.bytes })),
  }));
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
}

/**
 * A reply's usage as translation carries it: the counts billing reads, plus how many of the output
 * tokens were reasoning when the reply itemises that. Billing reads `TokenUsage` (`extractUsage`)
 * and never this.
 */
export interface ReportedUsage extends TokenUsage {
  /** Reasoning tokens, a part of `outputTokens`. A reported 0 is kept; absent when the reply itemises none. */
  reasoningTokens?: number;
  /** Input tokens written to the prompt cache, a part of `freshInputTokens`; absent when the reply reports none. */
  cacheWriteTokens?: number;
  /** The reply reported no usage at all: its counts are zeros nobody measured, which a client is not told. */
  unreported?: true;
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
  const usageObject = usageObjectOf(parsed);
  const details = usageObject[detailsField];
  const count = details && typeof details === 'object' ? (details as Record<string, unknown>)[countField] : undefined;
  const cacheWrites = cacheWriteTokensOf(usageObject, protocol);
  return {
    ...extractUsage(parsed),
    ...(typeof count === 'number' && Number.isFinite(count) && count >= 0 ? { reasoningTokens: Math.floor(count) } : {}),
    ...(cacheWrites !== undefined ? { cacheWriteTokens: cacheWrites } : {}),
    ...(Object.keys(usageObject).length === 0 ? { unreported: true as const } : {}),
  };
}

/**
 * The input tokens a reply wrote to the prompt cache, where `protocol` reports them: Messages'
 * `cache_creation_input_tokens`, the OpenAI APIs' `cache_write_tokens` in their input details.
 */
function cacheWriteTokensOf(usage: Record<string, unknown>, protocol: ReasoningUsageProtocol): number | undefined {
  const holder = protocol === 'anthropic-messages' ? usage
    : usage[protocol === 'openai-responses' ? 'input_tokens_details' : 'prompt_tokens_details'];
  if (!holder || typeof holder !== 'object') return undefined;
  const value = (holder as Record<string, unknown>)[protocol === 'anthropic-messages' ? 'cache_creation_input_tokens' : 'cache_write_tokens'];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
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
 * An answer cut off by the output cap or a content filter did not end its turn.
 */
export function responsesEndTurn(toolCallCount: number, finishReason: string | null): boolean {
  return toolCallCount === 0 && responsesTerminalStatus(finishReason).status === 'completed';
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
  // Discriminate by the input field, not the cache field: prompt_tokens or
  // input_tokens_details.cached_tokens always implies subset semantics.
  const promptDetails = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
    ? (usage.prompt_tokens_details as Record<string, unknown>)
    : {};
  const inputDetails = usage.input_tokens_details && typeof usage.input_tokens_details === 'object'
    ? (usage.input_tokens_details as Record<string, unknown>)
    : {};
  const subsetCached = toNonNegativeInt(promptDetails.cached_tokens ?? inputDetails.cached_tokens);
  const separateCached = toNonNegativeInt(usage.cache_read_input_tokens ?? usage.prompt_cache_hit_tokens);

  const isSubsetShape = hasPromptTokens || inputDetails.cached_tokens !== undefined;
  // Messages compaction: the top-level counts leave out the sampling step that wrote the summary, which is billed
  // too. Its usage is a `compaction` entry of `iterations` (the API docs: sum the iterations for the total).
  const compaction = !isSubsetShape && Array.isArray(usage.iterations)
    ? usage.iterations.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && (entry as Record<string, unknown>).type === 'compaction')
    : [];
  const compactionFresh = compaction.reduce((total, entry) => total + toNonNegativeInt(entry.input_tokens) + toNonNegativeInt(entry.cache_creation_input_tokens), 0);
  const compactionCached = compaction.reduce((total, entry) => total + toNonNegativeInt(entry.cache_read_input_tokens), 0);
  const compactionOutput = compaction.reduce((total, entry) => total + toNonNegativeInt(entry.output_tokens), 0);
  const cachedInputTokens = Math.max(subsetCached, separateCached) + compactionCached;
  const rawInput = isSubsetShape ? baseInput : baseInput + cacheCreationInputTokens + compactionFresh;
  const freshInputTokens = isSubsetShape
    ? Math.max(0, rawInput - cachedInputTokens)
    : rawInput;
  const inputTokens = isSubsetShape
    ? rawInput
    : rawInput + cachedInputTokens;

  return { inputTokens, outputTokens: outputTokens + compactionOutput, freshInputTokens, cachedInputTokens };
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

interface MultipartPart {
  name: string;
  /** Whether the part names a filename (a file part). */
  isFile: boolean;
  /** Byte offsets of the part's content in the body. */
  start: number;
  end: number;
}

/** Calls `visit` for each part of a multipart/form-data body; false when the content type names no boundary. */
function forEachMultipartPart(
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

function isNonEmptyString(value: unknown): boolean {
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

/** The text of a Chat message or delta's one reasoning field: `reasoning_content`, else `reasoning`. */
export function chatReasoningField(message: Record<string, unknown>): string {
  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) return message.reasoning_content;
  return typeof message.reasoning === 'string' ? message.reasoning : '';
}

/** How a relay marks an encrypted reasoning item it passes in a chat reasoning field. */
export const ENCRYPTED_REASONING_PREFIX = '__ENCRYPTED_REASONING__';

/**
 * Whether a chat message or delta's reasoning `field` holds an encrypted reasoning item instead of
 * text: the relay marks it `reasoning_encrypted: true` or prefixes it `__ENCRYPTED_REASONING__`.
 */
export function isEncryptedReasoning(message: Record<string, unknown>, field: unknown): boolean {
  return message.reasoning_encrypted === true || (typeof field === 'string' && field.includes(ENCRYPTED_REASONING_PREFIX));
}

/** How many characters at the end of `text` could be the start of the encrypted-reasoning marker. */
function possibleMarkerStartLength(text: string): number {
  return partialSuffixLength(text, ENCRYPTED_REASONING_PREFIX);
}

/** How many characters at the end of `text` could be the start of `marker`: what a stream holds back. */
export function partialSuffixLength(text: string, marker: string): number {
  for (let length = Math.min(text.length, marker.length - 1); length > 0; length--) {
    if (marker.startsWith(text.slice(text.length - length))) return length;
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

/**
 * The finish reason of an answer, corrected for a seller that calls an answer its output cap cut inside a tool
 * call finished (`tool_calls` or `stop`): when the answer used the whole cap the request set and its last
 * call's arguments stop mid-value, the cap cut it (`length`). Without a known cap nothing is guessed.
 */
export function finishReasonWithCutToolCall(
  finishReason: string | null,
  lastToolArguments: unknown,
  outputTokens: number,
  maxOutputTokens: number | null | undefined,
): string | null {
  if (finishReason !== 'tool_calls' && finishReason !== 'stop') return finishReason;
  if (typeof maxOutputTokens !== 'number' || maxOutputTokens <= 0 || outputTokens < maxOutputTokens) return finishReason;
  if (typeof lastToolArguments !== 'string' || toolArgumentsWhole(lastToolArguments)) return finishReason;
  return 'length';
}

/**
 * The Messages `stop_reason` of an answer that ended with the canonical `finishReason`. A reason Messages has no
 * counterpart for, or none at all, is the end of a turn: `tool_use` when the answer calls a tool, else `end_turn`.
 */
export function mapFinishReasonToAnthropicStopReason(value: unknown, hasToolCalls: boolean): string {
  // A finished turn says what the answer holds: `tool_use` exactly when it calls a tool, whatever the seller said.
  if (value === 'stop' || value === 'tool_calls' || value === 'function_call') return hasToolCalls ? 'tool_use' : 'end_turn';
  if (value === 'length') return 'max_tokens';
  // Messages has no `content_filter`: an answer a safety filter stopped is a `refusal`.
  if (value === 'content_filter') return 'refusal';
  return hasToolCalls ? 'tool_use' : 'end_turn';
}

/** The `finish_reason`s a Chat Completions answer can end with. */
const CHAT_FINISH_REASONS = new Set(['stop', 'length', 'tool_calls', 'content_filter', 'function_call']);

/**
 * The Chat Completions `finish_reason` of an answer that ended with the canonical `finishReason`. A reason
 * outside Chat's set, or none at all, is the end of a turn: `tool_calls` when the answer calls a tool, else `stop`.
 */
export function chatFinishReason(finishReason: unknown, hasToolCalls: boolean): string {
  // A finished turn says what the answer holds: `tool_calls` exactly when it calls a tool, whatever the seller said.
  if (finishReason === 'stop' || finishReason === 'tool_calls') return hasToolCalls ? 'tool_calls' : 'stop';
  if (typeof finishReason === 'string' && CHAT_FINISH_REASONS.has(finishReason)) return finishReason;
  return hasToolCalls ? 'tool_calls' : 'stop';
}

/** The canonical finish reason of an Anthropic `stop_reason`, or null when there is none. */
export function anthropicStopReasonToCanonical(stopReason: unknown): string | null {
  if (typeof stopReason !== 'string' || stopReason.length === 0) return null;
  // A finished turn: naturally, at a stop sequence, paused in a server tool loop, or after compacting the context.
  if (stopReason === 'end_turn' || stopReason === 'stop_sequence' || stopReason === 'pause_turn' || stopReason === 'compaction') return 'stop';
  // Both cut the reply at a token limit: the output limit, or the model's context window.
  if (stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded') return 'length';
  if (stopReason === 'tool_use') return 'tool_calls';
  // A reply Anthropic's safety filter stopped.
  if (stopReason === 'refusal') return 'content_filter';
  // Another reason is still a stop reason; each renderer gives the client its own default for it.
  return stopReason;
}

/** The `incomplete_details.reason` of a Responses reply that ended with the canonical `finishReason`, or null for a finished reply. */
function responsesIncompleteReason(finishReason: unknown): 'max_output_tokens' | 'content_filter' | null {
  if (finishReason === 'length') return 'max_output_tokens';
  if (finishReason === 'content_filter') return 'content_filter';
  return null;
}

/** The terminal fields of a Responses reply that ended with the canonical `finishReason`: `status`, and `incomplete_details` when it ended early. */
export function responsesTerminalStatus(finishReason: unknown): { status: 'completed'; incomplete_details: null } | { status: 'incomplete'; incomplete_details: { reason: 'max_output_tokens' | 'content_filter' } } {
  const reason = responsesIncompleteReason(finishReason);
  return reason ? { status: 'incomplete', incomplete_details: { reason } } : { status: 'completed', incomplete_details: null };
}

/**
 * The status of one item of a Responses answer, streamed or not. An answer cut at a limit was cut in the item it
 * was writing (`writtenLast`), and in any tool call whose arguments stop mid-value; the other items are whole.
 */
export function openAIResponsesItemStatus(
  ending: { status: 'completed' | 'incomplete' },
  writtenLast: boolean,
  toolArguments?: unknown,
): 'completed' | 'incomplete' {
  if (ending.status === 'completed') return 'completed';
  return writtenLast || !toolArgumentsWhole(toolArguments) ? 'incomplete' : 'completed';
}

/** Whether a tool call's arguments end where they should: none at all, or one whole JSON value. */
export function toolArgumentsWhole(args: unknown): boolean {
  if (typeof args !== 'string' || args.trim() === '') return true;
  try {
    JSON.parse(args);
    return true;
  } catch {
    return false;
  }
}

/**
 * The canonical finish reason of a Responses reply (a body, or a stream's terminal `response`). `status` is the
 * reply's own unless the stream's terminal event says it (`response.incomplete`), whether the record repeats it or not.
 */
export function responsesFinishReason(response: Record<string, unknown>, hasToolCalls: boolean, status: unknown = response.status): string {
  if (status === 'incomplete') {
    const details = response.incomplete_details && typeof response.incomplete_details === 'object'
      ? response.incomplete_details as Record<string, unknown>
      : {};
    if (details.reason === 'max_output_tokens') return 'length';
    if (details.reason === 'content_filter') return 'content_filter';
    // The reason is optional, and may be one this adapter doesn't know: the reply is still cut,
    // never finished, so a client must not take a cut tool call for a whole one.
    return 'length';
  }
  return hasToolCalls ? 'tool_calls' : 'stop';
}

/**
 * Splits the decoded text of an SSE stream so far (the decoder removes a byte
 * order mark) into its complete blocks, each with LF line ends, as the WHATWG
 * standard frames them. `remainder` goes in front of the next chunk.
 */
export function splitSseBlocks(buffer: string): { blocks: string[]; remainder: string } {
  // A line ends at CRLF, LF or CR.
  const blocks = buffer.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n\n');
  const tail = blocks.pop() ?? '';
  // A CR at the very end has ended its line, but it may be half of a CRLF whose
  // LF is in the next chunk, so it stays a CR until that chunk arrives.
  return { blocks, remainder: buffer.endsWith('\r') ? `${tail.slice(0, -1)}\r` : tail };
}

/** Reads one block's fields as the WHATWG standard defines them; null for a block with no data, which is no event. */
export function parseSseBlock(block: string): ParsedSseEvent | null {
  let event: string | null = null;
  const dataLines: string[] = [];
  for (const line of block.split('\n')) {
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

export function parseSseBuffer(buffer: string): { events: ParsedSseEvent[]; remainder: string } {
  const { blocks, remainder } = splitSseBlocks(buffer);
  return { events: blocks.flatMap((block) => parseSseBlock(block) ?? []), remainder };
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

/** Why an answer failed: the seller's message, and its error code or type when it names one. */
export interface AnswerFailure {
  message: string;
  code: string | null;
  /** The error's own type, when the seller gave one beside its code. */
  errorType?: string;
  /** The request parameter the error names, when the seller named one. */
  param?: string | null;
}

/** The failure a report describes, in any of the standards: a relay's plain text, or a JSON error or failed answer. */
export function answerFailure(failure: unknown): AnswerFailure {
  if (failure === null || typeof failure !== 'object') {
    return { message: String(failure ?? '') || 'Upstream error', code: null };
  }
  const body = failure as Record<string, unknown>;
  const error = body.error && typeof body.error === 'object' && !Array.isArray(body.error)
    ? body.error as Record<string, unknown>
    : {};
  const code = [error.code, error.type, body.code].find((value) => typeof value === 'string');
  const type = typeof error.type === 'string' && error.type.length > 0 ? error.type : undefined;
  const param = typeof error.param === 'string' || error.param === null ? error.param as string | null : undefined;
  return {
    message: extractErrorMessage(body),
    code: typeof code === 'string' ? code : null,
    ...(type ? { errorType: type } : {}),
    ...(param !== undefined ? { param } : {}),
  };
}

/**
 * The Responses error codes (a failed Response's `error.code`) that blame the request, not the model: a client
 * that sends it again gets the same failure, so it gets a 400, which no client retries.
 */
export const REQUEST_FAILURE_CODES: ReadonlySet<string> = new Set([
  'invalid_prompt', 'context_length_exceeded', 'data_residency_mismatch', 'bio_policy', 'misalignment_policy_violation',
  'invalid_image', 'invalid_image_format', 'invalid_base64_image', 'invalid_image_url', 'image_too_large',
  'image_too_small', 'image_parse_error', 'image_content_policy_violation', 'invalid_image_mode',
  'image_file_too_large', 'unsupported_image_media_type', 'empty_image_file', 'failed_to_download_image',
  'image_file_not_found',
]);

/** The status a client gets for an answer that failed without blaming the request: the seller gave no valid answer. */
const FAILED_ANSWER_STATUS = 502;

/**
 * The status a client gets for a seller's failed answer, buffered or streamed: the status its Messages error type
 * has, else 429 for a rate limit, 400 for a failure that blames the request (one of REQUEST_FAILURE_CODES, or an
 * OpenAI error of type `invalid_request_error`), which a client that sends it again gets again, and 502 for any other.
 */
export function failedAnswerStatus(failure: AnswerFailure & { statusCode?: number }): number {
  if (failure.statusCode !== undefined) return failure.statusCode;
  if (failure.code === 'rate_limit_exceeded') return 429;
  if (failure.code !== null && REQUEST_FAILURE_CODES.has(failure.code)) return 400;
  if (failure.code === 'invalid_request_error' || failure.errorType === 'invalid_request_error') return 400;
  return FAILED_ANSWER_STATUS;
}

/** The status the Messages API gives each error type (its errors reference). */
const ANTHROPIC_ERROR_STATUSES: Readonly<Record<string, number>> = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  timeout_error: 504,
  overloaded_error: 529,
};

/**
 * A Messages error (`{ type: 'error', error: { type, message } }`), as a JSON body sent with a 2xx or a stream's
 * `error` event, with the status the Messages API gives its type: a streamed `overloaded_error` "would normally
 * correspond to an HTTP 529 in a non-streaming context" (the streaming guide).
 */
export function messagesErrorFailure(body: unknown): AnswerFailure & { statusCode?: number } {
  const failure = answerFailure(body);
  const record = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const error = record.error && typeof record.error === 'object' ? record.error as Record<string, unknown> : {};
  const status = typeof error.type === 'string' && Object.hasOwn(ANTHROPIC_ERROR_STATUSES, error.type) ? ANTHROPIC_ERROR_STATUSES[error.type] : undefined;
  return { ...failure, ...(status !== undefined ? { statusCode: status } : {}) };
}

/**
 * Why a Responses answer did not finish, or null when it did: its `status` is `failed` (its `error` says why)
 * or `cancelled`. Read from a JSON answer and from a stream's `response.failed` alike.
 */
export function responsesFailure(response: Record<string, unknown>, status: unknown = response.status): AnswerFailure | null {
  if (status !== 'failed' && status !== 'cancelled') return null;
  const failure = answerFailure(response);
  const error = response.error && typeof response.error === 'object' ? response.error as Record<string, unknown> : {};
  const explained = typeof error.message === 'string' && error.message.length > 0;
  return !explained && status === 'cancelled' ? { ...failure, message: 'The response was cancelled' } : failure;
}

/**
 * The finish reason some OpenAI-compatible servers give an answer whose generation failed. It is none of Chat
 * Completions' reasons: the answer did not finish, so a client gets it as a failure, never as a finished answer.
 */
export const CHAT_FAILED_FINISH_REASON = 'error';

/** What a client is told when a Chat seller ended its answer with the `error` finish reason and no error of its own. */
export const CHAT_FAILED_FINISH_MESSAGE = 'The upstream reported that generating the response failed';

/** What a client is told when a seller's stream holds an event whose data is not JSON. */
export const MALFORMED_STREAM_EVENT_MESSAGE = 'The upstream sent a stream event that is not JSON';

/** What a client is told when a seller's stream stopped before its answer ended. */
export const STREAM_CUT_OFF_MESSAGE = 'The upstream ended the stream before the response finished';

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
  // The seller's headers that described its own body (its type, length and encoding, in any letter case) do not
  // describe the stream the client gets.
  const stale = new Set(['content-type', 'content-length', 'content-encoding', 'cache-control']);
  const kept = Object.fromEntries(Object.entries(response.headers).filter(([name]) => !stale.has(name.toLowerCase())));
  return {
    ...response,
    headers: { ...kept, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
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
  /** The slot of the tool call written last, which an answer cut at its cap was cut in; null without calls. */
  lastToolCallIndex: number | null;
}

export interface ChatStreamCallbacks {
  /** A frame of the answer arrived (one with a choice), even one with nothing in it yet, such as the opening role. */
  onChoice?(): void;
  /** Text, with its tokens' log probabilities when the choice gave them (`logprobs.content`). */
  onText(delta: string, logprobs?: TokenLogprob[]): void;
  onReasoning?(delta: string): void;
  /** The model declined to answer: a delta's `refusal`. */
  onRefusal?(delta: string): void;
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
  let rawBuffer = '';
  const streamDecoder = new TextDecoder();
  let id = fallbacks?.id ?? '';
  let model = fallbacks?.model ?? 'unknown';
  let usage: ReportedUsage = { inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0 };
  let finishReason: string | null = null;
  let sawDoneMarker = false;
  // The answer failed (see CHAT_FAILED_FINISH_REASON): it never finishes.
  let failed = false;
  const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();
  // Upstream `index` -> our tool call slot. Some OpenAI-compatible upstreams
  // send parallel calls under one index (or none) and tell them apart only by
  // `id`: an id seen before resumes its call, a new one starts a new call
  // instead of appending to the last.
  const slotByIndex = new Map<number, number>();
  const slotById = new Map<string, number>();
  let lastSlot: number | null = null;
  // Calls the client has been told of: one starts once its name is known (a first delta may carry only its
  // index), with the arguments that came before it in one delta. A call never named starts at the finish.
  const startedCalls = new Set<number>();
  // The stream has ended for the client: finished (at [DONE], or at the end of the data after a finish reason)
  // or failed. Nothing after it is read.
  let finished = false;
  const finish = (): void => {
    if (finished || failed) return;
    finished = true;
    for (const [slot, call] of toolCalls) startCall(slot, call);
    const sorted = [...toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, tc]) => ({ index, ...tc }));
    callbacks.onFinish({ id, model, usage, finishReason, toolCalls: sorted, lastToolCallIndex: lastWritten });
  };
  const fail = (failure: unknown): void => {
    if (finished || failed) return;
    failed = true;
    callbacks.onError(failure);
  };
  const startCall = (slot: number, call: { id: string; name: string; arguments: string }): void => {
    if (startedCalls.has(slot)) return;
    startedCalls.add(slot);
    callbacks.onToolCallStart(slot, call.id, call.name);
    if (call.arguments.length > 0) callbacks.onToolCallDelta(slot, call.id, call.arguments);
  };
  // The call that last started or got arguments: an empty delta naming a call that is already whole is not it.
  let lastWritten: number | null = null;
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
      if (data.length > 0) {
        rawBuffer += streamDecoder.decode(data, { stream: !done });
      }
      const { events, remainder } = parseSseBuffer(rawBuffer);
      rawBuffer = remainder;

      for (const event of events) {
        // [DONE] is the stream's last word: nothing after it is part of the answer. It ends the answer that
        // finished then and there, without waiting for the connection to close; one that never said why it
        // finished was cut.
        if (sawDoneMarker || finished || failed) continue;
        if (event.data === '[DONE]') {
          sawDoneMarker = true;
          flushHeldReasoning();
          if (finishReason !== null) finish();
          else fail({ error: { message: STREAM_CUT_OFF_MESSAGE, type: 'server_error' } });
          continue;
        }
        const parsed = parseJsonSafe(event.data);
        // An error before the stream's end fails the answer, even after its finish reason: what follows it (the
        // usage, [DONE]) never came.
        if (isSseFailure(event, parsed)) {
          fail(parsed);
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail({ error: { message: MALFORMED_STREAM_EVENT_MESSAGE, type: 'server_error' } });
          continue;
        }
        const p = parsed as Record<string, unknown>;

        if (typeof p.id === 'string' && p.id.length > 0) id = p.id;
        if (typeof p.model === 'string' && p.model.length > 0) model = p.model;

        if (p.usage && typeof p.usage === 'object') {
          usage = extractReportedUsage(p, 'openai-chat-completions');
        }

        const choices = Array.isArray(p.choices) ? p.choices : [];
        const firstChoice = choices[0] && typeof choices[0] === 'object'
          ? choices[0] as Record<string, unknown> : null;
        if (firstChoice) callbacks.onChoice?.();
        const delta = firstChoice?.delta && typeof firstChoice.delta === 'object'
          ? firstChoice.delta as Record<string, unknown> : null;

        if (firstChoice?.finish_reason === CHAT_FAILED_FINISH_REASON && finishReason === null) {
          // Nothing after a failure is part of the answer, as nothing after [DONE] is.
          fail({ error: { message: CHAT_FAILED_FINISH_MESSAGE, type: 'server_error' } });
          continue;
        }
        // Content a choice sends after it finished is not part of its answer; only the usage that follows is read.
        if (finishReason !== null) continue;
        if (typeof firstChoice?.finish_reason === 'string' && firstChoice.finish_reason.length > 0) {
          finishReason = firstChoice.finish_reason;
        }

        if (delta) {
          const reasoningDelta = chatReasoningField(delta);
          if (reasoningDelta.length > 0 || delta.reasoning_encrypted === true) onReasoningDelta(delta, reasoningDelta);
        }

        const textDelta = typeof delta?.content === 'string' ? delta.content : '';
        const refusalDelta = typeof delta?.refusal === 'string' ? delta.refusal : '';
        const deltaToolCalls = Array.isArray(delta?.tool_calls) ? delta.tool_calls : [];
        if (textDelta.length > 0 || refusalDelta.length > 0 || deltaToolCalls.length > 0) flushHeldReasoning();
        if (textDelta.length > 0) {
          const logprobs = firstChoice?.logprobs && typeof firstChoice.logprobs === 'object'
            ? readTokenLogprobs((firstChoice.logprobs as Record<string, unknown>).content)
            : [];
          if (logprobs.length > 0) callbacks.onText(textDelta, logprobs);
          else callbacks.onText(textDelta);
        }
        if (refusalDelta.length > 0) callbacks.onRefusal?.(refusalDelta);

        for (const tcRaw of deltaToolCalls) {
          if (!tcRaw || typeof tcRaw !== 'object') continue;
          const tc = tcRaw as Record<string, unknown>;
          const fn = tc.function && typeof tc.function === 'object'
            ? tc.function as Record<string, unknown> : {};
          const incomingId = typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : '';
          const hasIndex = typeof tc.index === 'number' && Number.isFinite(tc.index);
          const rawIdx = hasIndex ? Math.max(0, Math.floor(tc.index as number)) : null;
          // The index says which call a delta is for (Chat's ToolCall.index): a new index is a new call, whatever
          // its id. Under an index seen before, or none, a new id is a new call and an id seen before resumes its own.
          let idx: number | undefined;
          if (rawIdx !== null && !slotByIndex.has(rawIdx)) {
            idx = toolCalls.size;
          } else {
            idx = rawIdx !== null ? slotByIndex.get(rawIdx) : (lastSlot ?? undefined);
            const current = idx !== undefined ? toolCalls.get(idx) : undefined;
            if (incomingId && current?.id && incomingId !== current.id) idx = slotById.get(incomingId) ?? toolCalls.size;
            if (idx === undefined) idx = (incomingId ? slotById.get(incomingId) : undefined) ?? toolCalls.size;
          }
          if (incomingId) slotById.set(incomingId, idx);
          if (rawIdx !== null) slotByIndex.set(rawIdx, idx);
          lastSlot = idx;
          const existing = toolCalls.get(idx);
          const tcId = incomingId || (existing?.id ?? '');
          const tcName = typeof fn.name === 'string' && fn.name.length > 0
            ? fn.name : (existing?.name ?? '');
          const argsDelta = typeof fn.arguments === 'string' ? fn.arguments : '';

          const call = { id: tcId, name: tcName, arguments: (existing?.arguments ?? '') + argsDelta };
          toolCalls.set(idx, call);

          if (startedCalls.has(idx)) {
            if (argsDelta.length > 0) callbacks.onToolCallDelta(idx, tcId, argsDelta);
          } else if (tcName.length > 0) {
            startCall(idx, call);
          }
          if (!existing || argsDelta.length > 0) lastWritten = idx;
        }
      }

      // Thoughts held back at the end go out even when the stream was cut: the client has the rest of them.
      if (done) flushHeldReasoning();
      // A stream cut after its finish reason lost only what follows it ([DONE], maybe the usage).
      if (done && finishReason !== null) finish();
    },
  };
}
