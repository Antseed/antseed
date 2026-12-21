import { isEncryptedReasoning, isStreamError, parseJsonObject } from '@antseed/api-adapter';
import { estimateTokensFromBytes, estimateTokensFromBytesSampled } from './pricing.js';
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
/** Upper bound on input tokens per image part when clamping seller-reported usage (covers high-res VLMs and OpenAI detail: original). */
const IMAGE_TOKEN_UPPER_BOUND = 16_384;
/** Upper bound on input tokens per document/file part (inline or remote; covers multi-hundred-page compressed PDFs). */
const FILE_TOKEN_UPPER_BOUND = 300_000;
/** Upper bound on input tokens per audio part. */
const AUDIO_TOKEN_UPPER_BOUND = 64_000;
/** Upper bound on input tokens per video content part (`video_url`, `input_video`, `video`). */
const VIDEO_TOKEN_UPPER_BOUND = 512_000;
/** Fixed input headroom covering chat templates, hosted tools, and agent-injected context (persona/knowledge modules). */
const INPUT_FRAMING_ALLOWANCE = 32_768;
/** Input token ceiling when the buyer's own request chains server-side history or hosted server-side tools. */
const CHAINED_CONVERSATION_MAX_INPUT_TOKENS = 2_000_000;
/**
 * Hidden-reasoning output allowance when a request omits any output limit (`max_tokens`,
 * `max_completion_tokens`, `max_output_tokens`). Matches the seller's default no-limit reservation
 * (`DEFAULT_OUTPUT_RESERVATION_TOKENS`) so an uncapped short reply cannot exhaust a reserve ceiling.
 */
const UNREQUESTED_HIDDEN_OUTPUT_ALLOWANCE = 8_192;
/** Absolute single-response ceiling on uncapped output tokens, even for very large streams. */
const MAX_UNCAPPED_OUTPUT_TOKENS = 256_000;
/** Conservative UTF-8-byte-per-token multiplier when converting a pre-estimated image text prompt count into a byte upper bound. */
const IMAGE_PROMPT_TOKEN_MULTIPLIER = 6;
/** The reasoning fields of a chat message or delta, which some upstreams fill with an encrypted item instead of text. */
const REASONING_FIELDS = new Set(['reasoning_content', 'reasoning']);
/** Explicit allowlist of OpenAI Responses SSE delta event types that carry model-generated text or tool arguments. */
const RESPONSES_TEXT_DELTA_TYPES = new Set([
  'response.output_text.delta',
  'response.refusal.delta',
  'response.reasoning_text.delta',
  'response.reasoning_summary_text.delta',
  'response.function_call_arguments.delta',
  'response.custom_tool_call_input.delta',
  'response.code_interpreter_call_code.delta',
  'response.mcp_call_arguments.delta',
]);

type TextProtocol = 'openai-chat-completions' | 'anthropic-messages' | 'openai-responses' | 'legacy-completions';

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

/**
 * Generated text inside an Anthropic Messages content block (excluding redacted_thinking and signatures).
 */
function anthropicBlockText(block: unknown): string {
  if (!isRecord(block)) return '';
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' ? block.text : '';
    case 'thinking':
      return typeof block.thinking === 'string' ? block.thinking : '';
    case 'tool_use':
    case 'server_tool_use': {
      const name = typeof block.name === 'string' ? block.name : '';
      const input = block.input !== undefined ? JSON.stringify(block.input) : '';
      return name + input;
    }
    default:
      return '';
  }
}

/** Generated text inside an Anthropic Messages SSE delta, strictly keyed on `delta.type`. */
function anthropicDeltaText(delta: unknown): string {
  if (!isRecord(delta)) return '';
  switch (delta.type) {
    case 'text_delta':
      return typeof delta.text === 'string' ? delta.text : '';
    case 'thinking_delta':
      return typeof delta.thinking === 'string' ? delta.thinking : '';
    case 'input_json_delta':
      return typeof delta.partial_json === 'string' ? delta.partial_json : '';
    default:
      return '';
  }
}

/** Generated text inside an OpenAI Responses output item (excluding encrypted_content and opaque image blobs). */
function responsesOutputItemText(item: unknown): string {
  if (!isRecord(item)) return '';
  switch (item.type) {
    case 'message': {
      if (!Array.isArray(item.content)) return '';
      return item.content.map((part) => {
        if (!isRecord(part)) return '';
        if (part.type === 'output_text' && typeof part.text === 'string') return part.text;
        if (part.type === 'refusal' && typeof part.refusal === 'string') return part.refusal;
        return '';
      }).join('');
    }
    case 'reasoning': {
      const parts: string[] = [];
      for (const list of [item.summary, item.content]) {
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
          if (
            isRecord(entry)
            && (entry.type === 'summary_text' || entry.type === 'reasoning_text')
            && typeof entry.text === 'string'
          ) {
            parts.push(entry.text);
          }
        }
      }
      return parts.join('');
    }
    case 'function_call':
    case 'custom_tool_call': {
      const name = typeof item.name === 'string' ? item.name : '';
      const args = typeof item.arguments === 'string' ? item.arguments : typeof item.input === 'string' ? item.input : '';
      return name + args;
    }
    case 'code_interpreter_call':
      return typeof item.code === 'string' ? item.code : '';
    case 'mcp_call': {
      const name = typeof item.name === 'string' ? item.name : '';
      const args = typeof item.arguments === 'string' ? item.arguments : '';
      return name + args;
    }
    default:
      return '';
  }
}

/**
 * Strictly extract generated text from an OpenAI Chat Completions (or legacy `/v1/completions`)
 * response or stream chunk.
 * - Legacy completions (`allowLegacyChoiceText === true`) reads ONLY `choice.text`.
 * - Chat Completions (`allowLegacyChoiceText === false`) reads ONLY `choice.message` in JSON mode
 *   and ONLY `choice.delta` in SSE mode (string `delta.content` only in SSE; array `message.content`
 *   allowed in JSON), never `choice.text`.
 * - Enforces a single combined choice cap (`index < maxChoices`, rejecting non-integer/malformed
 *   indexes and duplicate indexes per event, and ignoring choices already terminated by a prior
 *   `finish_reason` in SSE mode).
 */
function strictChatChoicesText(
  event: Record<string, unknown>,
  mode: 'json' | 'sse',
  allowLegacyChoiceText: boolean,
  maxChoices: number,
  finishedChoices?: Set<number>,
): string {
  if (!Array.isArray(event.choices)) return '';
  const parts: string[] = [];
  const seenIndices = new Set<number>();
  for (let arrayIdx = 0; arrayIdx < event.choices.length && arrayIdx < maxChoices; arrayIdx += 1) {
    if (seenIndices.size >= maxChoices) break;
    const rawChoice = event.choices[arrayIdx];
    if (!isRecord(rawChoice)) continue;
    let choiceIndex: number;
    if (rawChoice.index !== undefined) {
      if (typeof rawChoice.index !== 'number' || !Number.isInteger(rawChoice.index) || rawChoice.index < 0 || rawChoice.index >= maxChoices) {
        continue;
      }
      choiceIndex = rawChoice.index;
    } else {
      choiceIndex = arrayIdx;
    }
    if (seenIndices.has(choiceIndex)) continue;
    seenIndices.add(choiceIndex);
    if (mode === 'sse' && finishedChoices?.has(choiceIndex)) continue;

    if (allowLegacyChoiceText) {
      if (typeof rawChoice.text === 'string') parts.push(rawChoice.text);
    } else {
      const container = mode === 'sse' ? rawChoice.delta : rawChoice.message;
      if (isRecord(container)) {
        if (typeof container.content === 'string') {
          parts.push(container.content);
        } else if (mode === 'json' && Array.isArray(container.content)) {
          for (const item of container.content) {
            if (!isRecord(item)) continue;
            if ((item.type === 'text' || item.type === 'output_text') && typeof item.text === 'string') {
              parts.push(item.text);
            } else if (item.type === 'refusal' && typeof item.refusal === 'string') {
              parts.push(item.refusal);
            }
          }
        }
        if (typeof container.refusal === 'string') parts.push(container.refusal);
        for (const field of REASONING_FIELDS) {
          const val = container[field];
          if (typeof val === 'string' && !isEncryptedReasoning(container, val)) parts.push(val);
        }
        if (Array.isArray(container.tool_calls)) {
          for (const tc of container.tool_calls) {
            if (!isRecord(tc) || !isRecord(tc.function)) continue;
            if (typeof tc.function.name === 'string') parts.push(tc.function.name);
            if (typeof tc.function.arguments === 'string') parts.push(tc.function.arguments);
          }
        }
        if (isRecord(container.function_call)) {
          if (typeof container.function_call.name === 'string') parts.push(container.function_call.name);
          if (typeof container.function_call.arguments === 'string') parts.push(container.function_call.arguments);
        }
      }
    }

    if (mode === 'sse' && finishedChoices && typeof rawChoice.finish_reason === 'string' && rawChoice.finish_reason.length > 0) {
      finishedChoices.add(choiceIndex);
    }
  }
  return parts.join('');
}

function normalizeTextProtocol(protocol?: string): TextProtocol | null {
  switch (protocol) {
    case 'openai-chat-completions':
    case 'anthropic-messages':
    case 'openai-responses':
      return protocol;
    case 'openai-completions':
      return 'legacy-completions';
    default:
      return null;
  }
}

function protocolFromRequestPath(requestPath?: string): TextProtocol | null {
  if (!requestPath) return null;
  const path = requestPath.split('?')[0]!.replace(/\/+$/, '').toLowerCase();
  if (path.endsWith('/chat/completions')) return 'openai-chat-completions';
  if (path.endsWith('/completions')) return 'legacy-completions';
  if (path.endsWith('/messages')) return 'anthropic-messages';
  if (path.endsWith('/responses')) return 'openai-responses';
  return null;
}

function inferProtocolFromRequest(request: Record<string, unknown> | null): TextProtocol | null {
  if (!request) return null;
  if (
    Array.isArray(request.input)
    || typeof request.input === 'string'
    || typeof request.instructions === 'string'
    || request.max_output_tokens !== undefined
    || request.previous_response_id !== undefined
  ) {
    return 'openai-responses';
  }
  if (Array.isArray(request.messages)) {
    if (
      typeof request.system === 'string'
      || Array.isArray(request.system)
      || isRecord(request.thinking)
      || Array.isArray(request.mcp_servers)
    ) {
      return 'anthropic-messages';
    }
    return 'openai-chat-completions';
  }
  if (typeof request.prompt === 'string' || Array.isArray(request.prompt)) {
    return 'legacy-completions';
  }
  return null;
}

const RESPONSES_CALL_ITEM_TYPES = new Set(['function_call', 'custom_tool_call', 'mcp_call']);
const ANTHROPIC_TOOL_BLOCK_TYPES = new Set(['tool_use', 'server_tool_use']);

/**
 * Spec-conformant SSE event reader for output-bound accounting: only recognizes `data`/`data:` and
 * `event`/`event:` fields starting at column 0 (never leading whitespace), strips at most one
 * optional leading space after `:`, preserves exact `event:` field values, joins multi-line `data:`
 * blocks with `\n`, and dispatches only on blank lines (unclosed trailing events at EOF are dropped).
 */
function* readStrictSseEvents(text: string): Generator<{ eventName: string; data: string }> {
  let eventName = '';
  let dataLines: string[] = [];
  const lines = text.split(/\r\n|\n|\r/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    // What follows the final line break is EOF, not a blank line that closes an event.
    if (line === '' && i === lines.length - 1) break;
    if (line === '') {
      if (dataLines.length > 0) {
        yield { eventName, data: dataLines.join('\n') };
      }
      eventName = '';
      dataLines = [];
      continue;
    }
    if (line === 'data') {
      dataLines.push('');
    } else if (line.startsWith('data:')) {
      const rest = line.slice(5);
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
    } else if (line === 'event') {
      eventName = '';
    } else if (line.startsWith('event:')) {
      const rest = line.slice(6);
      eventName = rest.startsWith(' ') ? rest.slice(1) : rest;
    }
  }
}

/**
 * Generated text written by the model in one JSON response or SSE event for a single buyer-locked
 * protocol and framing mode (`json` vs `sse`). Cross-protocol frames, mismatched JSON/SSE shapes,
 * unknown delta/part types, SSE comments, unknown JSON fields, encrypted reasoning payloads, and
 * base64 image blobs (`b64_json`) are ignored.
 */
function generatedEventTextForProtocol(
  event: Record<string, unknown>,
  protocol: TextProtocol,
  mode: 'json' | 'sse',
  maxChoices: number,
  finishedChoices?: Set<number>,
): string {
  switch (protocol) {
    case 'openai-chat-completions':
      return strictChatChoicesText(event, mode, false, maxChoices, finishedChoices);
    case 'legacy-completions':
      return strictChatChoicesText(event, mode, true, maxChoices, finishedChoices);
    case 'anthropic-messages':
      if (mode === 'json') {
        return event.type === 'message' && Array.isArray(event.content)
          ? event.content.map(anthropicBlockText).join('')
          : '';
      }
      if (
        event.type === 'content_block_start'
        && isRecord(event.content_block)
        && typeof event.content_block.type === 'string'
        && ANTHROPIC_TOOL_BLOCK_TYPES.has(event.content_block.type)
        && typeof event.content_block.name === 'string'
      ) {
        return event.content_block.name;
      }
      if (event.type === 'content_block_delta') return anthropicDeltaText(event.delta);
      return '';
    case 'openai-responses':
      if (mode === 'json') {
        return event.object === 'response' && Array.isArray(event.output)
          ? event.output.map(responsesOutputItemText).join('')
          : '';
      }
      if (typeof event.type === 'string') {
        if (RESPONSES_TEXT_DELTA_TYPES.has(event.type) && typeof event.delta === 'string') return event.delta;
        if (
          event.type === 'response.output_item.added'
          && isRecord(event.item)
          && typeof event.item.type === 'string'
          && RESPONSES_CALL_ITEM_TYPES.has(event.item.type)
          && typeof event.item.name === 'string'
        ) {
          return event.item.name;
        }
      }
      return '';
  }
}

/**
 * UTF-8 byte length of ONLY the model-generated text inside `responseBody` (JSON or SSE), locked
 * strictly to the buyer-determined protocol and framing mode (`request.stream === true` -> SSE,
 * else JSON) and capped at `MAX_UNCAPPED_OUTPUT_TOKENS`. Never infers protocol from untrusted
 * seller bytes and stops reading on stream termination (`[DONE]`, `finish_reason`, `message_stop`,
 * `stop_reason`, `response.completed` / `response.incomplete` / `response.failed`).
 * Every byte-level BPE tokenizer emits at most 1 token per UTF-8 byte across all scripts.
 */
function generatedOutputTextBytes(
  responseBody: Uint8Array,
  protocol: TextProtocol | null,
  expectedMode: 'json' | 'sse' | null,
  maxChoices: number,
): number {
  if (responseBody.length === 0 || !protocol) return 0;
  const whole = expectedMode === 'sse' ? null : parseJsonObject(responseBody);
  if (expectedMode === 'json' || whole) {
    if (!whole) return 0;
    return Math.min(
      MAX_UNCAPPED_OUTPUT_TOKENS,
      encoder.encode(generatedEventTextForProtocol(whole, protocol, 'json', maxChoices)).length,
    );
  }
  let bytes = 0;
  let sawResponsesDeltas = false;
  let completedOutputBytes = 0;
  const finishedChoices = new Set<number>();
  let anthropicStopped = false;
  for (const sseEvent of readStrictSseEvents(decoder.decode(responseBody))) {
    const trimmed = sseEvent.data.trim();
    if (trimmed.startsWith('[DONE]')) {
      if (protocol !== 'anthropic-messages') break;
      continue;
    }
    const value = parseJsonObject(trimmed);
    if (!value) continue;

    if (protocol === 'anthropic-messages') {
      if (typeof value.type !== 'string' || sseEvent.eventName !== value.type) continue;
      if (value.type === 'message_stop') break;
      if (value.type === 'message_delta' && isRecord(value.delta) && typeof value.delta.stop_reason === 'string' && value.delta.stop_reason.length > 0) {
        anthropicStopped = true;
        continue;
      }
      if (anthropicStopped) continue;
    } else if (protocol === 'openai-responses') {
      if (sseEvent.eventName !== '' && sseEvent.eventName !== value.type) continue;
      if (value.type === 'response.completed' || value.type === 'response.incomplete') {
        if (isRecord(value.response) && Array.isArray(value.response.output)) {
          completedOutputBytes = Math.max(
            completedOutputBytes,
            encoder.encode(value.response.output.map(responsesOutputItemText).join('')).length,
          );
        }
        break;
      }
      if (value.type === 'response.failed') break;
      if (typeof value.type === 'string' && RESPONSES_TEXT_DELTA_TYPES.has(value.type) && typeof value.delta === 'string') {
        sawResponsesDeltas = true;
      }
    }

    const chunkText = generatedEventTextForProtocol(value, protocol, 'sse', maxChoices, finishedChoices);
    if (chunkText.length > 0) {
      bytes += encoder.encode(chunkText).length;
      if (bytes >= MAX_UNCAPPED_OUTPUT_TOKENS) return MAX_UNCAPPED_OUTPUT_TOKENS;
    }
  }
  // When Responses stream deltas arrived, clients rendered those deltas and ignore response.completed.output.
  const total = sawResponsesDeltas ? bytes : bytes + completedOutputBytes;
  return Math.min(MAX_UNCAPPED_OUTPUT_TOKENS, total);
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
 * Whether a content part is a binary/remote document or file attachment (PDF, uploaded file_id,
 * or remote file_url). Plain-text Anthropic `document` parts (`source.type === 'text'`) are left
 * unstripped so they count by their full UTF-8 byte length without being capped at 300k tokens.
 */
function isDocumentOrFilePart(part: Record<string, unknown>): boolean {
  switch (part.type) {
    case 'document':
      return isRecord(part.source) && isString(part.source.type) && part.source.type !== 'text';
    case 'input_file':
      return isString(part.file_data) || isString(part.file_id) || isString(part.file_url);
    case 'file':
      return isRecord(part.file) && (isString(part.file.file_data) || isString(part.file.file_id) || isString(part.file.file_url));
    default:
      return false;
  }
}

/** Whether a content part is an audio attachment. */
function isAudioPart(part: Record<string, unknown>): boolean {
  return part.type === 'input_audio' && isRecord(part.input_audio);
}

/** Whether a content part is an explicit video attachment (`video_url`, `input_video`, `video`). */
function isVideoPart(part: Record<string, unknown>): boolean {
  return part.type === 'video_url' || part.type === 'input_video' || part.type === 'video';
}

/**
 * Content attachments of a chat/messages/responses request, found only where the APIs put content:
 * the parts of each message (`messages[].content[]`, Responses `input[].content[]`), of an Anthropic
 * tool result inside them, and of a Responses tool output (`input[].output[]`).
 */
function contentAttachments(request: Record<string, unknown>): {
  images: Set<object>;
  strippedForClamp: Set<object>;
  files: number;
  audios: number;
  videos: number;
} {
  const images = new Set<object>();
  const strippedForClamp = new Set<object>();
  let files = 0;
  let audios = 0;
  let videos = 0;
  const addFrom = (parts: unknown, nested: boolean): void => {
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (!isRecord(part)) continue;
      if (isImagePart(part)) {
        images.add(part);
        strippedForClamp.add(part);
      } else if (isDocumentOrFilePart(part)) {
        files += 1;
        strippedForClamp.add(part);
      } else if (isAudioPart(part)) {
        audios += 1;
        strippedForClamp.add(part);
      } else if (nested && part.type === 'tool_result') {
        addFrom(part.content, false);
      } else if (isVideoPart(part)) {
        videos += 1;
        strippedForClamp.add(part);
      }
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
  return { images, strippedForClamp, files, audios, videos };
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
  const { images } = contentAttachments(request);
  if (images.size === 0) return estimateTokensFromBytesSampled(body);
  const text = JSON.stringify(request, (_key: string, value: unknown) => (
    isRecord(value) && images.has(value) ? { type: value.type } : value
  ));
  return estimateTokensFromBytesSampled(encoder.encode(text)) + images.size * ATTACHMENT_TOKENS;
}

const positive = (value: unknown): number => (
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER)
    : 0
);

/**
 * The most output a chat request allows over all its answers, or 0 for no limit: the larger of its
 * two limit fields (an upstream may read only one) for each of its `n` answers.
 */
function chatOutputLimit(request: Record<string, unknown> | null): number {
  return Math.max(positive(request?.max_completion_tokens), positive(request?.max_tokens)) * Math.max(1, positive(request?.n));
}

/**
 * The most output a request explicitly allows across standard API limit fields (`max_tokens`,
 * `max_completion_tokens`, `max_output_tokens`), multiplied by `n`, or 0 when no limit is set.
 */
export function requestOutputLimit(request: Record<string, unknown> | null): number {
  if (!request) return 0;
  const perChoice = Math.max(
    positive(request.max_completion_tokens),
    positive(request.max_tokens),
    positive(request.max_output_tokens),
  );
  if (perChoice === 0) return 0;
  const choices = Math.max(1, positive(request.n));
  return Math.min(Number.MAX_SAFE_INTEGER, perChoice * choices);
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

/**
 * The usage a paid answer is billed by. The buyer and the seller both call it
 * on the same request and answer bytes, so they agree on the charge: the
 * answer's own usage figure, or, for a delivered chat answer whose figure is
 * missing or all zeros, the estimate (`estimated` is then true).
 */
export function usageForBilling(
  requestBody: Uint8Array,
  response: { statusCode: number; body: Uint8Array },
): { usage: ResponseUsage; estimated: boolean } {
  const usage = parseResponseUsage(response.body);
  if (response.statusCode >= 400 || usage.inputTokens + usage.outputTokens > 0) return { usage, estimated: false };
  const estimate = estimateChatAnswerUsage(requestBody, response.body);
  return estimate ? { usage: estimate, estimated: true } : { usage, estimated: false };
}

/** Image request facts used to bound hybrid image responses without counting multipart binary PNGs or `b64_json`. */
export interface ImageClampFacts {
  promptTokens: number;
  inputImages: number;
  outputImages: number;
}

export interface ClampBilledUsageOptions {
  imageFacts?: ImageClampFacts;
  protocol?: string;
  requestPath?: string;
}

function isHostedServerTool(tool: unknown): boolean {
  if (!isRecord(tool) || !isString(tool.type)) return false;
  return tool.type === 'file_search'
    || tool.type === 'mcp'
    || tool.type === 'code_interpreter'
    || tool.type.startsWith('web_search')
    || tool.type.startsWith('web_fetch')
    || tool.type.startsWith('computer_')
    || tool.type.startsWith('code_execution');
}

function hasServerSideContext(request: Record<string, unknown>): boolean {
  if (isString(request.previous_response_id) && request.previous_response_id.length > 0) return true;
  if (
    (isString(request.conversation) && request.conversation.length > 0)
    || (isRecord(request.conversation) && isString(request.conversation.id) && request.conversation.id.length > 0)
  ) {
    return true;
  }
  if (isRecord(request.prompt) && isString(request.prompt.id) && request.prompt.id.length > 0) return true;
  if (Array.isArray(request.input) && request.input.some((item) => isRecord(item) && item.type === 'item_reference')) return true;
  if (Array.isArray(request.tools) && request.tools.some(isHostedServerTool)) return true;
  if (Array.isArray(request.mcp_servers) && request.mcp_servers.length > 0) return true;
  if (isRecord(request.web_search_options)) return true;
  return false;
}

function inputTokenUpperBound(
  request: Record<string, unknown> | null,
  requestBody: Uint8Array | undefined,
  imageFacts?: ImageClampFacts,
): number {
  if (imageFacts) {
    return Math.min(
      Number.MAX_SAFE_INTEGER,
      Math.ceil(Math.max(0, imageFacts.promptTokens) * IMAGE_PROMPT_TOKEN_MULTIPLIER)
        + Math.max(0, imageFacts.inputImages) * IMAGE_TOKEN_UPPER_BOUND
        + INPUT_FRAMING_ALLOWANCE,
    );
  }
  if (!requestBody) return INPUT_FRAMING_ALLOWANCE;
  let textBytes: number;
  let imageCount = 0;
  let fileCount = 0;
  let audioCount = 0;
  let videoCount = 0;
  if (request) {
    const attachments = contentAttachments(request);
    imageCount = attachments.images.size;
    fileCount = attachments.files;
    audioCount = attachments.audios;
    videoCount = attachments.videos;
    if (attachments.strippedForClamp.size === 0) {
      // Every byte-level BPE tokenizer emits at most 1 token per UTF-8 byte across all scripts.
      textBytes = requestBody.length;
    } else {
      const stripped = JSON.stringify(request, (_key: string, value: unknown) => (
        isRecord(value) && attachments.strippedForClamp.has(value) ? { type: value.type } : value
      ));
      textBytes = encoder.encode(stripped).length;
    }
  } else {
    textBytes = requestBody.length;
  }
  const baseBound = Math.min(
    Number.MAX_SAFE_INTEGER,
    textBytes
      + imageCount * IMAGE_TOKEN_UPPER_BOUND
      + fileCount * FILE_TOKEN_UPPER_BOUND
      + audioCount * AUDIO_TOKEN_UPPER_BOUND
      + videoCount * VIDEO_TOKEN_UPPER_BOUND
      + INPUT_FRAMING_ALLOWANCE,
  );
  if (request && hasServerSideContext(request)) {
    return Math.max(baseBound, CHAINED_CONVERSATION_MAX_INPUT_TOKENS);
  }
  return baseBound;
}

function uncappedOutputUpperBound(
  responseBody: Uint8Array,
  protocol: TextProtocol | null,
  expectedMode: 'json' | 'sse' | null,
  maxChoices = 1,
): number {
  return Math.min(
    MAX_UNCAPPED_OUTPUT_TOKENS,
    generatedOutputTextBytes(responseBody, protocol, expectedMode, maxChoices) + UNREQUESTED_HIDDEN_OUTPUT_ALLOWANCE,
  );
}

const nonNegativeInt = (value: number): number => (
  Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER) : 0
);

/**
 * Bound what a seller may charge for a caller-aborted (cut-off) request using the buyer's own
 * request and the generated text received before abort: uses the same UTF-8 byte & attachment
 * upper bound as delivered responses (so images, non-Latin scripts, PDFs, hosted tools, and
 * chained history are never under-counted) and strictly respects any explicit output limit.
 */
export function boundCutOffUsage(
  requestBody: Uint8Array,
  partialBody: Uint8Array,
  protocol?: string,
  requestPath?: string,
): { inputTokens: number; outputTokens: number } {
  const request = parseJsonObject(requestBody);
  const inputTokens = inputTokenUpperBound(request, requestBody);
  const explicitOutputLimit = requestOutputLimit(request);
  const textProtocol = normalizeTextProtocol(protocol)
    ?? protocolFromRequestPath(requestPath)
    ?? inferProtocolFromRequest(request);
  const expectedMode: 'json' | 'sse' | null = request ? (request.stream === true ? 'sse' : 'json') : null;
  const maxChoices = Math.max(1, positive(request?.n));
  const outputTokens = explicitOutputLimit > 0
    ? explicitOutputLimit
    : uncappedOutputUpperBound(partialBody, textProtocol, expectedMode, maxChoices);
  return { inputTokens, outputTokens };
}

/**
 * Bound seller-reported token counts against what the buyer's own request and delivered response
 * can justify, before the buyer records its verified cost for a paid answer.
 *
 * Output tokens are capped at the request's explicit output limit (`max_tokens`,
 * `max_completion_tokens`, `max_output_tokens`, multiplied by `n`) when set. Note: this strictly
 * bounds legacy `max_tokens` too (hosts that bill reasoning outside `max_tokens` fall back to the
 * buyer's overdraft window rather than an unbounded ceiling). When no output limit is set, output is
 * bounded by the UTF-8 bytes of actual generated text in the response (locked to one protocol and
 * excluding SSE comments, unknown padding fields, encrypted reasoning, and image blobs) plus
 * `UNREQUESTED_HIDDEN_OUTPUT_ALLOWANCE` (8,192 tokens), capped at `MAX_UNCAPPED_OUTPUT_TOKENS`.
 * Callers expecting more than 8,192 hidden-reasoning tokens should pass `max_completion_tokens` or
 * `max_output_tokens`. Input tokens are bounded by the attachment-stripped UTF-8 byte length of the
 * request plus generous attachment and framing allowances, preserving the reported cached-input
 * ratio when clamped.
 */
export function clampBilledUsage(
  usage: ResponseUsage,
  requestBody: Uint8Array | undefined,
  responseBody: Uint8Array,
  options?: ClampBilledUsageOptions,
): { usage: ResponseUsage; clamped: boolean } {
  const rawOut = nonNegativeInt(usage.outputTokens);
  const rawCached = nonNegativeInt(usage.cachedInputTokens);
  const rawFresh = nonNegativeInt(usage.freshInputTokens);
  const rawIn = Math.max(rawFresh + rawCached, nonNegativeInt(usage.inputTokens));
  if (rawIn === 0 && rawOut === 0) {
    return {
      usage: { inputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      clamped: false,
    };
  }

  const imageFacts = options?.imageFacts;
  // Parse the request body only when we actually need it (for output limits or non-trivial input).
  const needsRequest = !imageFacts && Boolean(requestBody) && (rawOut > 0 || rawIn > INPUT_FRAMING_ALLOWANCE);
  const request = needsRequest && requestBody ? parseJsonObject(requestBody) : null;

  let maxOutput: number;
  if (imageFacts) {
    maxOutput = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, imageFacts.outputImages) * IMAGE_TOKEN_UPPER_BOUND);
  } else if (rawOut === 0) {
    maxOutput = 0;
  } else {
    const explicitOutputLimit = requestOutputLimit(request);
    if (explicitOutputLimit > 0) {
      maxOutput = explicitOutputLimit;
    } else if (rawOut <= UNREQUESTED_HIDDEN_OUTPUT_ALLOWANCE) {
      maxOutput = UNREQUESTED_HIDDEN_OUTPUT_ALLOWANCE;
    } else {
      const textProtocol = normalizeTextProtocol(options?.protocol)
        ?? protocolFromRequestPath(options?.requestPath)
        ?? inferProtocolFromRequest(request);
      const expectedMode: 'json' | 'sse' | null = request ? (request.stream === true ? 'sse' : 'json') : null;
      const maxChoices = Math.max(1, positive(request?.n));
      maxOutput = uncappedOutputUpperBound(responseBody, textProtocol, expectedMode, maxChoices);
    }
  }
  const outputTokens = Math.min(rawOut, maxOutput);

  const maxInput = !imageFacts && rawIn <= INPUT_FRAMING_ALLOWANCE
    ? INPUT_FRAMING_ALLOWANCE
    : inputTokenUpperBound(request, requestBody, imageFacts);
  let inputTokens: number;
  let freshInputTokens: number;
  let cachedInputTokens: number;
  if (rawIn <= maxInput) {
    inputTokens = rawIn;
    cachedInputTokens = Math.min(rawCached, rawIn);
    freshInputTokens = rawIn - cachedInputTokens;
  } else {
    inputTokens = maxInput;
    if (rawCached === 0) {
      freshInputTokens = maxInput;
      cachedInputTokens = 0;
    } else if (rawFresh === 0) {
      freshInputTokens = 0;
      cachedInputTokens = maxInput;
    } else {
      freshInputTokens = Math.min(rawFresh, maxInput, Math.floor((rawFresh / rawIn) * maxInput));
      cachedInputTokens = maxInput - freshInputTokens;
    }
  }

  return {
    usage: { inputTokens, freshInputTokens, cachedInputTokens, outputTokens },
    clamped: inputTokens < rawIn || outputTokens < rawOut,
  };
}
