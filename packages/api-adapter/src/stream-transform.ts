import { anthropicUsage, namespacedToolFor, openAIChatUsage, openAIResponsesUsage, reasoningTextOfItem, responsesEchoFields, type NamespacedToolNames } from './canonical.js';
import { createJsonObjectPrefixReader } from './json-prefix.js';
import { createLeadingThinkMarkupFilter, createThinkMarkupTokens, type LeadingThinkMarkupFilter, type ThinkMarkupPiece, type ThinkMarkupTokens } from './think-markup.js';
import type { SerializedHttpResponseChunk, ServiceApiProtocol } from './types.js';
import {
  adapterThinkingSignature,
  answerFailure,
  anthropicStopReasonToCanonical,
  chatFinishReason,
  createChatStreamParser,
  createStreamToolCallIds,
  createUniqueIds,
  encodeSseEvents,
  extractReportedUsage,
  hasReasoningText,
  isSseFailure,
  openAIResponsesReasoningItem,
  makeStreamingStartResponse,
  mapFinishReasonToAnthropicStopReason,
  messagesToolId,
  openAIResponsesFunctionCallId,
  openAIResponsesCustomToolCallId,
  customToolInput,
  createCustomToolInputDecoder,
  openAIResponsesItemStatus,
  openAIResponsesMessageId,
  parseJsonSafe,
  parseSseBuffer,
  type StreamingResponseAdapter,
  reasoningUsageFields,
  finishReasonWithCutToolCall,
  responsesEndTurn,
  responsesFailure,
  failedAnswerStatus,
  responsesFinishReason,
  responsesTerminalStatus,
  STREAM_CUT_OFF_MESSAGE,
  MALFORMED_STREAM_EVENT_MESSAGE,
  plainJsonNumber,
  toolArgumentsWhole,
  chatTokenLogprobs,
  readTokenLogprobs,
  responsesTokenLogprobs,
  type ReportedUsage,
  type TokenLogprob,
} from './utils.js';

export interface ServiceApiStreamTransformOptions {
  from: ServiceApiProtocol;
  to: ServiceApiProtocol;
  fallbackModel?: string | null;
  /** The client takes the model's reasoning (see `includeReasoning` on transformRequest). */
  includeReasoning?: boolean;
  /** The request's flattened namespace functions (see `namespacedTools` on transformRequest). */
  namespacedTools?: NamespacedToolNames;
  /** The request's output cap (see `maxOutputTokens` on transformRequest). */
  maxOutputTokens?: number | null;
  /**
   * For a Chat Completions client: whether it asked for usage (`stream_options.include_usage`, see `includeUsage`
   * on transformRequest). Asked, the usage comes in a chunk of its own with no choices and is null in every other
   * chunk; not asked, no chunk has it. Left out, the usage rides on the finish chunk.
   */
  includeUsage?: boolean;
  /** The fields a Response repeats from its request (see `responseEcho` on transformRequest). */
  responseEcho?: Record<string, unknown>;
}

interface CanonicalStreamToolCall {
  index: number;
  id: string;
  name: string;
  arguments: string;
  /** The Responses namespace of the client's tool, whose own name `name` then is. */
  namespace?: string;
  /** A call to the client's Responses `custom` tool: it goes back as a `custom_tool_call`. */
  custom?: true;
}

type CanonicalStreamEvent =
  | { type: 'response_start'; id: string; model: string; usage: ReportedUsage }
  // The source opened a text item, which may stay empty.
  | { type: 'text_start' }
  // `logprobs`: the log probabilities of the delta's tokens, when the seller gave them.
  | { type: 'text_delta'; delta: string; logprobs?: TokenLogprob[] }
  // The model declined to answer: OpenAI's refusal (a Chat delta's `refusal`, a Responses `response.refusal.delta`).
  | { type: 'refusal_delta'; delta: string }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string }
  | { type: 'tool_call_delta'; index: number; argumentsDelta: string }
  | {
    type: 'response_done';
    id: string;
    model: string;
    finishReason: string | null;
    endTurn?: boolean;
    usage: ReportedUsage;
    toolCalls: CanonicalStreamToolCall[];
    /** The tool call written last, when the source says (parallel calls can interleave); else the last one. */
    lastToolIndex?: number;
  }
  // The stream failed before the answer finished. `code` is the upstream's error code or type, if it names one,
  // and `errorType` its error's own type when it gave one beside the code.
  | { type: 'response_error'; message: string; code: string | null; errorType?: string };

type CanonicalStreamNormalizer = (options: StreamTransformInternals) => ProtocolStreamNormalizer;
type CanonicalStreamRenderer = (options: StreamTransformInternals) => ProtocolStreamRenderer;

interface StreamTransformInternals {
  fallbackModel: string | null;
  /** See `ServiceApiStreamTransformOptions.includeUsage`. */
  includeUsage?: boolean;
  /** See `ServiceApiStreamTransformOptions.responseEcho`. */
  responseEcho: Record<string, unknown>;
  includeReasoning: boolean;
  /** The request's flattened namespace functions: a Responses client gets a call to one under its own name and namespace. */
  namespacedTools: NamespacedToolNames;
}

interface ProtocolStreamNormalizer {
  feed(chunk: SerializedHttpResponseChunk): CanonicalStreamEvent[];
}

interface ProtocolStreamRenderer {
  render(events: CanonicalStreamEvent[], chunk: SerializedHttpResponseChunk): SerializedHttpResponseChunk[];
  /** See `StreamingResponseAdapter.keepAlive`. */
  keepAlive?(): Uint8Array | null;
}

const ZERO_USAGE: ReportedUsage = { inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0 };

const STREAM_CUT_OFF: CanonicalStreamEvent = {
  type: 'response_error',
  message: STREAM_CUT_OFF_MESSAGE,
  code: null,
};

const STREAM_NORMALIZERS: Partial<Record<ServiceApiProtocol, CanonicalStreamNormalizer>> = {
  'anthropic-messages': createAnthropicStreamNormalizer,
  'openai-chat-completions': createChatStreamNormalizer,
  'openai-responses': createResponsesStreamNormalizer,
};

const STREAM_RENDERERS: Partial<Record<ServiceApiProtocol, CanonicalStreamRenderer>> = {
  'anthropic-messages': createAnthropicStreamRenderer,
  'openai-chat-completions': createChatStreamRenderer,
  'openai-responses': createResponsesStreamRenderer,
};

export function createStreamingAdapter(
  options: ServiceApiStreamTransformOptions,
): StreamingResponseAdapter | null {
  if (options.from === options.to) return null;

  const createNormalizer = STREAM_NORMALIZERS[options.from];
  const createRenderer = STREAM_RENDERERS[options.to];
  if (!createNormalizer || !createRenderer) return null;

  const internals: StreamTransformInternals = {
    fallbackModel: options.fallbackModel ?? null,
    includeReasoning: options.includeReasoning === true,
    namespacedTools: options.namespacedTools ?? {},
    ...(options.includeUsage !== undefined ? { includeUsage: options.includeUsage } : {}),
    responseEcho: options.responseEcho ?? {},
  };
  const normalizer = createNormalizer(internals);
  const renderer = createRenderer(internals);
  // Only a Chat Completions server leaks think markup into the answer; other sellers' text is the answer.
  const thinkMarkup = options.from === 'openai-chat-completions'
    ? { filter: createLeadingThinkMarkupFilter(), tokens: createThinkMarkupTokens<TokenLogprob>() }
    : null;

  // A stream ends exactly once, and says how. Normalizers report what the source said: the first ending
  // stands, nothing after it reaches the client, and a source that stopped without one was cut off.
  let ended = false;

  return {
    adaptStart: makeStreamingStartResponse,
    adaptChunk(chunk) {
      // Once ended, the source is no longer read; the renderer still gets the final chunk.
      if (ended) return renderer.render([], chunk);
      const reported = normalizer.feed(chunk);
      if (chunk.done) reported.push(STREAM_CUT_OFF);
      const fed: CanonicalStreamEvent[] = [];
      for (const event of reported) {
        if (ended) break;
        fed.push(event);
        ended = event.type === 'response_done' || event.type === 'response_error';
      }
      const events = withoutUnparseableToolCalls(withCutToolCall(thinkMarkup ? withoutLeadingThinkMarkup(fed, thinkMarkup.filter, thinkMarkup.tokens) : fed, options.maxOutputTokens));
      return renderer.render(events, chunk);
    },
    // Only a protocol that defines a keep-alive event offers one, so a caller starts no timer for nothing.
    ...(renderer.keepAlive ? { keepAlive: renderer.keepAlive } : {}),
  };
}

/** The end of an answer, reported as cut by the cap when its seller called a tool call the cap cut finished (see `finishReasonWithCutToolCall`). */
function withCutToolCall(events: CanonicalStreamEvent[], maxOutputTokens: number | null | undefined): CanonicalStreamEvent[] {
  return events.map((event) => {
    if (event.type !== 'response_done') return event;
    // The call written last is the one a cap cut, which parallel calls that interleave make other than the last slot.
    const lastWritten = event.toolCalls.find((call) => call.index === event.lastToolIndex) ?? event.toolCalls.at(-1);
    const finishReason = finishReasonWithCutToolCall(event.finishReason, lastWritten?.arguments, event.usage.outputTokens, maxOutputTokens);
    if (finishReason === event.finishReason) return event;
    return { ...event, finishReason, ...(event.endTurn !== undefined ? { endTurn: responsesEndTurn(event.toolCalls.length, finishReason) } : {}) };
  });
}

/** What a client is told when a finished answer's tool call has arguments that are not whole JSON. */
const INVALID_TOOL_ARGUMENTS_MESSAGE = 'The upstream returned a tool call whose arguments are not valid JSON';

/**
 * An answer that finished (not cut by a limit or a filter) with a tool call whose arguments are not whole JSON
 * ends as a failure: such a call is no call a client may act on (Chat's ToolCall.Function.arguments warns the
 * model may write invalid JSON).
 */
function withoutUnparseableToolCalls(events: CanonicalStreamEvent[]): CanonicalStreamEvent[] {
  return events.map((event) => {
    if (event.type !== 'response_done' || event.finishReason === 'length' || event.finishReason === 'content_filter') return event;
    if (event.toolCalls.every((call) => toolArgumentsWhole(call.arguments))) return event;
    return { type: 'response_error', message: INVALID_TOOL_ARGUMENTS_MESSAGE, code: null };
  });
}

/**
 * The answer's text events with any think markup a seller leaked at its start taken out: a leading block's
 * text becomes reasoning. Text held back while its start could still be a tag is released before a tool call
 * or the end (finished or failed), whichever comes first, so it keeps its place in the answer.
 */
function withoutLeadingThinkMarkup(
  events: CanonicalStreamEvent[],
  filter: LeadingThinkMarkupFilter,
  tokens: ThinkMarkupTokens<TokenLogprob>,
): CanonicalStreamEvent[] {
  const out: CanonicalStreamEvent[] = [];
  const pushPieces = (pieces: ThinkMarkupPiece[]): void => {
    for (const piece of pieces) {
      if (piece.kind !== 'text') {
        out.push({ type: 'reasoning_delta', delta: piece.text });
        continue;
      }
      // Only the text's own tokens go with it: never those of markup or reasoning before it (see ThinkMarkupTokens).
      const logprobs = tokens.take(piece.text.length);
      out.push({ type: 'text_delta', delta: piece.text, ...(logprobs.length > 0 ? { logprobs } : {}) });
    }
  };
  for (const event of events) {
    if (event.type === 'text_delta') {
      tokens.push(event.delta, event.logprobs);
      pushPieces(filter.push(event.delta));
      continue;
    }
    // Held text goes out before a tool call, where the seller sent it: after the call, a Messages client would
    // get a second block at index 0 and a Responses client the items out of order.
    if (event.type === 'tool_call_start' || event.type === 'refusal_delta') pushPieces(filter.release());
    if (event.type === 'response_done') pushPieces(filter.end(responsesEndTurn(event.toolCalls.length, event.finishReason)));
    // A stream that failed was cut off: what is held goes out before the failure, an open block as reasoning.
    if (event.type === 'response_error') pushPieces(filter.end(false));
    out.push(event);
  }
  return out;
}

function createChatStreamNormalizer(options: StreamTransformInternals): ProtocolStreamNormalizer {
  const emitted: CanonicalStreamEvent[] = [];
  let responseStarted = false;

  const emitStart = (id: string, model: string, usage: ReportedUsage = ZERO_USAGE): void => {
    if (responseStarted) return;
    responseStarted = true;
    emitted.push({
      type: 'response_start',
      id,
      model: model || options.fallbackModel || 'unknown',
      usage,
    });
  };

  const parser = createChatStreamParser({
    // The answer has started once its first frame arrives, even one that only names the assistant role:
    // a seller may pause after it, and the client's stream must be open for keep-alives to reach it. A frame
    // without the answer's id waits for one that has it, so the client's stream opens under the real id and model.
    onChoice() {
      if (parser.getId().length > 0) emitStart(parser.getId(), parser.getModel());
    },
    onText(delta, logprobs) {
      emitStart(parser.getId(), parser.getModel());
      emitted.push({ type: 'text_delta', delta, ...(logprobs ? { logprobs } : {}) });
    },
    onReasoning(delta) {
      emitStart(parser.getId(), parser.getModel());
      emitted.push({ type: 'reasoning_delta', delta });
    },
    onRefusal(delta) {
      emitStart(parser.getId(), parser.getModel());
      emitted.push({ type: 'refusal_delta', delta });
    },
    onToolCallStart(index, id, name) {
      emitStart(parser.getId(), parser.getModel());
      emitted.push({ type: 'tool_call_start', index, id, name });
    },
    onToolCallDelta(index, _id, argumentsDelta) {
      emitted.push({ type: 'tool_call_delta', index, argumentsDelta });
    },
    onFinish(info) {
      emitStart(info.id, info.model, info.usage);
      emitted.push({
        type: 'response_done',
        id: info.id,
        model: info.model,
        finishReason: info.finishReason,
        endTurn: responsesEndTurn(info.toolCalls.length, info.finishReason),
        usage: info.usage,
        toolCalls: info.toolCalls,
        ...(info.lastToolCallIndex !== null ? { lastToolIndex: info.lastToolCallIndex } : {}),
      });
    },
    onError(failure) {
      emitted.push(responseError(failure));
    },
  }, {
    id: '',
    model: options.fallbackModel ?? 'unknown',
  });

  return {
    feed(chunk) {
      emitted.length = 0;
      parser.feed(chunk.data, chunk.done);
      return [...emitted];
    },
  };
}

function createAnthropicStreamNormalizer(options: StreamTransformInternals): ProtocolStreamNormalizer {
  const decoder = new TextDecoder();
  let sseBuffer = '';
  let responseId = '';
  let responseModel = options.fallbackModel ?? 'unknown';
  let usage: ReportedUsage = ZERO_USAGE;
  // Raw Messages usage fields seen so far. message_delta may repeat some fields and omit others,
  // so fields it leaves out keep their message_start values instead of reading as zero.
  let rawUsage: Record<string, unknown> = {};
  let finishReason: string | null = null;
  let responseStarted = false;
  // The answer's tool_use blocks, by block index: a server tool's block (`server_tool_use`) is none of them.
  const toolBlockIndexes = new Map<number, number>();
  const toolCalls = new Map<number, CanonicalStreamToolCall>();
  // A tool input that came whole in its block's content_block_start, by block index. It is the call's arguments
  // only when no input_json_delta writes them, as the Messages SDKs read it, so it waits for the block's end.
  const startInputs = new Map<number, string>();
  // Thoughts of a later thinking block start on a new line, as a buffered answer joins them.
  let thoughtsSent = false;
  let newThinkingBlock = false;

  const toolIndexForBlock = (blockIndex: number): number => {
    const existing = toolBlockIndexes.get(blockIndex);
    if (existing !== undefined) return existing;
    const next = toolBlockIndexes.size;
    toolBlockIndexes.set(blockIndex, next);
    return next;
  };

  const emitThoughts = (emitted: CanonicalStreamEvent[], thoughts: string): void => {
    if (thoughts.length === 0) return;
    emitted.push({ type: 'reasoning_delta', delta: newThinkingBlock ? `\n${thoughts}` : thoughts });
    thoughtsSent = true;
    newThinkingBlock = false;
  };

  const appendToolArguments = (emitted: CanonicalStreamEvent[], blockIndex: number, argumentsDelta: string): void => {
    const index = toolBlockIndexes.get(blockIndex);
    if (index === undefined) return;
    const existing = toolCalls.get(index) ?? { index, id: `call_${index + 1}`, name: 'tool', arguments: '' };
    toolCalls.set(index, { ...existing, arguments: existing.arguments + argumentsDelta });
    emitted.push({ type: 'tool_call_delta', index, argumentsDelta });
  };

  /** A block's start input becomes its arguments at the block's end, or the answer's, when no delta wrote them. */
  const releaseStartInput = (emitted: CanonicalStreamEvent[], blockIndex: number): void => {
    const input = startInputs.get(blockIndex);
    if (input === undefined) return;
    startInputs.delete(blockIndex);
    appendToolArguments(emitted, blockIndex, input);
  };
  const releaseStartInputs = (emitted: CanonicalStreamEvent[]): void => {
    for (const blockIndex of [...startInputs.keys()]) releaseStartInput(emitted, blockIndex);
  };

  const emitStart = (emitted: CanonicalStreamEvent[]): void => {
    if (responseStarted) return;
    responseStarted = true;
    emitted.push({
      type: 'response_start',
      id: responseId,
      model: responseModel,
      usage,
    });
  };

  const responseDone = (): CanonicalStreamEvent => ({
    type: 'response_done',
    id: responseId,
    model: responseModel,
    finishReason: finishReason ?? 'stop',
    usage,
    toolCalls: sortedToolCalls(toolCalls),
  });

  return {
    feed(chunk) {
      const emitted: CanonicalStreamEvent[] = [];
      sseBuffer += decoder.decode(chunk.data, { stream: !chunk.done });
      const { events, remainder } = parseSseBuffer(sseBuffer);
      sseBuffer = remainder;

      for (const event of events) {
        if (event.data === '[DONE]') continue;
        const parsed = parseJsonSafe(event.data);
        // An error before message_stop fails the answer, even after its stop reason: what follows it never came.
        if (isSseFailure(event, parsed)) {
          emitted.push(responseError(parsed));
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          emitted.push({ type: 'response_error', message: MALFORMED_STREAM_EVENT_MESSAGE, code: null });
          continue;
        }
        const data = parsed as Record<string, unknown>;
        const type = typeof data.type === 'string' ? data.type : event.event;

        if (type === 'message_start') {
          const message = data.message && typeof data.message === 'object'
            ? data.message as Record<string, unknown>
            : {};
          if (typeof message.id === 'string') responseId = message.id;
          if (typeof message.model === 'string') responseModel = message.model;
          rawUsage = usageFields(message.usage);
          usage = extractReportedUsage({ usage: rawUsage }, 'anthropic-messages');
          emitStart(emitted);
          continue;
        }

        if (type === 'content_block_start') {
          const block = data.content_block && typeof data.content_block === 'object'
            ? data.content_block as Record<string, unknown>
            : {};
          // A block can start with content of its own: text and thoughts its deltas continue, a tool's whole input.
          if (block.type === 'thinking') {
            newThinkingBlock = thoughtsSent;
            if (typeof block.thinking === 'string' && block.thinking.length > 0) {
              emitStart(emitted);
              emitThoughts(emitted, block.thinking);
            }
          }
          if (block.type === 'text') {
            emitStart(emitted);
            emitted.push({ type: 'text_start' });
            if (typeof block.text === 'string' && block.text.length > 0) emitted.push({ type: 'text_delta', delta: block.text });
          }
          if (block.type === 'tool_use') {
            emitStart(emitted);
            const blockIndex = typeof data.index === 'number' ? data.index : 0;
            const index = toolIndexForBlock(blockIndex);
            const id = typeof block.id === 'string' ? block.id : `call_${index + 1}`;
            const name = typeof block.name === 'string' ? block.name : 'tool';
            toolCalls.set(index, { index, id, name, arguments: '' });
            emitted.push({ type: 'tool_call_start', index, id, name });
            // An empty object too: a call with no parameters starts with `input: {}`, and its arguments are `{}`.
            if (block.input !== null && typeof block.input === 'object' && !Array.isArray(block.input)) {
              startInputs.set(blockIndex, JSON.stringify(block.input));
            }
          }
          continue;
        }

        if (type === 'content_block_stop') {
          releaseStartInput(emitted, typeof data.index === 'number' ? data.index : 0);
          continue;
        }

        if (type === 'content_block_delta') {
          const delta = data.delta && typeof data.delta === 'object'
            ? data.delta as Record<string, unknown>
            : {};
          if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            emitStart(emitted);
            emitThoughts(emitted, delta.thinking);
            continue;
          }
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            emitStart(emitted);
            emitted.push({ type: 'text_delta', delta: delta.text });
            continue;
          }
          // Only the answer's own tool calls take input: a server tool's input (`server_tool_use`) is the seller's.
          if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            const blockIndex = typeof data.index === 'number' ? data.index : 0;
            if (!toolBlockIndexes.has(blockIndex)) continue;
            emitStart(emitted);
            // Streamed input replaces what the block started with; an empty fragment writes nothing.
            if (delta.partial_json.length === 0) continue;
            startInputs.delete(blockIndex);
            appendToolArguments(emitted, blockIndex, delta.partial_json);
          }
          continue;
        }

        if (type === 'message_delta') {
          const delta = data.delta && typeof data.delta === 'object'
            ? data.delta as Record<string, unknown>
            : {};
          // A stream may send more than one message_delta. One without a stop reason leaves the earlier one standing.
          finishReason = anthropicStopReasonToCanonical(delta.stop_reason) ?? finishReason;
          // Some Anthropic-compatible upstreams report input and cache reads only here, not in message_start.
          const reported = usageFields(data.usage);
          rawUsage = { ...rawUsage, ...reported };
          // The reasoning breakdown belongs to the report that gives the output total: one from an earlier report does not outlive a newer total.
          if ('output_tokens' in reported && !('output_tokens_details' in reported)) delete rawUsage.output_tokens_details;
          usage = extractReportedUsage({ usage: rawUsage }, 'anthropic-messages');
          continue;
        }

        if (type === 'message_stop') {
          emitStart(emitted);
          releaseStartInputs(emitted);
          emitted.push(responseDone());
        }
      }

      // A stream cut after its stop reason lost only the closing frame. It still opens first, as every ending does:
      // a source that sent nothing before its stop reason has not started the answer yet.
      if (chunk.done && finishReason !== null) {
        emitStart(emitted);
        releaseStartInputs(emitted);
        emitted.push(responseDone());
      }

      return emitted;
    },
  };
}

function createResponsesStreamNormalizer(options: StreamTransformInternals): ProtocolStreamNormalizer {
  const decoder = new TextDecoder();
  let sseBuffer = '';
  let responseId = '';
  let responseModel = options.fallbackModel ?? 'unknown';
  let usage: ReportedUsage = ZERO_USAGE;
  let responseStarted = false;
  const toolOutputIndexes = new Map<number, number>();
  const toolCalls = new Map<number, CanonicalStreamToolCall>();

  // The text sent so far, of each content part (`message:content_index`) and of the whole answer. A seller
  // may send text or arguments only in an event that closes a part, an item or the answer, which repeats what
  // its deltas sent: only the rest goes out.
  const sentParts = new Map<string, string>();
  let sentText = '';
  // The same for the refusal parts, which are no text: sent as refusal deltas.
  const sentRefusals = new Map<string, string>();
  let sentRefusal = '';
  // The answer's messages. An event names its message by item_id, by output_index, by both or by neither, and
  // a message is found by either name: a seller whose closing events name another index than its deltas still
  // closes the message they wrote. An event that names no known message belongs to the one the deltas write to,
  // unless it names that one otherwise.
  type ResponsesMessage = { key: string; id?: string; outputIndex?: number };
  const messagesById = new Map<string, ResponsesMessage>();
  const messagesByIndex = new Map<number, ResponsesMessage>();
  let messageCount = 0;
  let currentMessage: ResponsesMessage | undefined;

  // The calls whose id the seller gave (a call_id), by canonical index, with that id as the seller wrote it.
  const namedCalls = new Map<number, string>();

  // The reasoning sent of each reasoning item (by output_index, else item id), and whether it came from the item's
  // reasoning text or its summary. As a buffered answer reads an item (reasoningTextOfItem), its text is its
  // reasoning when it has any, else its summary: once one of them is sent for an item, the other is not, so
  // nothing is sent twice. Items after the first start on a new line, as a buffered answer joins them.
  const reasoningSent = new Map<string, { source: 'text' | 'summary'; text: string }>();
  const reasoningKey = (outputIndex: unknown, itemId: unknown): string => (typeof outputIndex === 'number'
    ? `index:${outputIndex}`
    : `id:${typeof itemId === 'string' ? itemId : ''}`);
  const emitReasoning = (emitted: CanonicalStreamEvent[], key: string, source: 'text' | 'summary', delta: string): void => {
    if (delta.length === 0) return;
    const sent = reasoningSent.get(key);
    if (sent && sent.source !== source) return;
    const newLine = !sent && reasoningSent.size > 0;
    reasoningSent.set(key, { source, text: (sent?.text ?? '') + delta });
    emitted.push({ type: 'reasoning_delta', delta: newLine ? `\n${delta}` : delta });
  };
  /** A reasoning item's whole text, from the event that closes it: what its deltas did not send yet. */
  const reconcileReasoning = (emitted: CanonicalStreamEvent[], key: string, item: Record<string, unknown>): void => {
    const whole = reasoningTextOfItem(item);
    if (!hasReasoningText(whole)) return;
    const content = Array.isArray(item.content) && item.content.some((part) => objectValue(part).type === 'reasoning_text' && typeof objectValue(part).text === 'string' && (objectValue(part).text as string).length > 0);
    const source = content ? 'text' : 'summary';
    const sent = reasoningSent.get(key);
    if (sent && sent.source !== source) return;
    const rest = restOf(whole, sent?.text ?? '');
    if (rest.length > 0) emitReasoning(emitted, key, source, rest);
  };

  /** One past the highest canonical index in use: a call started without an output index of its own takes it too. */
  const nextToolIndex = (): number => Math.max(-1, ...toolCalls.keys(), ...toolOutputIndexes.values()) + 1;

  const toolIndexForOutput = (outputIndex: number): number => {
    const existing = toolOutputIndexes.get(outputIndex);
    if (existing !== undefined) return existing;
    const next = nextToolIndex();
    toolOutputIndexes.set(outputIndex, next);
    return next;
  };

  const startCall = (emitted: CanonicalStreamEvent[], index: number, item: Record<string, unknown>): void => {
    const callId = item.call_id ?? item.id;
    const id = responseToolCallId(callId, index);
    const name = typeof item.name === 'string' ? item.name : 'tool';
    if (typeof callId === 'string' && callId.length > 0) namedCalls.set(index, callId);
    toolCalls.set(index, { index, id, name, arguments: '' });
    emitted.push({ type: 'tool_call_start', index, id, name });
  };

  const emitStart = (emitted: CanonicalStreamEvent[]): void => {
    if (responseStarted) return;
    responseStarted = true;
    emitted.push({
      type: 'response_start',
      id: responseId,
      model: responseModel,
      usage,
    });
  };

  const nameMessage = (message: ResponsesMessage, id: string | undefined, outputIndex: number | undefined): ResponsesMessage => {
    if (id !== undefined && message.id === undefined && !messagesById.has(id)) {
      message.id = id;
      messagesById.set(id, message);
    }
    if (outputIndex !== undefined && message.outputIndex === undefined && !messagesByIndex.has(outputIndex)) {
      message.outputIndex = outputIndex;
      messagesByIndex.set(outputIndex, message);
    }
    return message;
  };

  /** The message an event names. An added item (`fresh`) is a new message unless one of its names is known. */
  const messageFor = (rawId: unknown, rawIndex: unknown, fresh = false): ResponsesMessage => {
    const id = typeof rawId === 'string' && rawId.length > 0 ? rawId : undefined;
    const outputIndex = typeof rawIndex === 'number' ? rawIndex : undefined;
    const byIndex = outputIndex !== undefined ? messagesByIndex.get(outputIndex) : undefined;
    let message = (id !== undefined ? messagesById.get(id) : undefined)
      ?? (byIndex && (id === undefined || byIndex.id === undefined) ? byIndex : undefined);
    if (!message && !fresh && currentMessage
      && (id === undefined || currentMessage.id === undefined)
      && (outputIndex === undefined || currentMessage.outputIndex === undefined)) message = currentMessage;
    message ??= { key: String(messageCount++) };
    return nameMessage(message, id, outputIndex);
  };

  const partKey = (message: ResponsesMessage, contentIndex: unknown): string =>
    `${message.key}:${typeof contentIndex === 'number' ? contentIndex : 0}`;

  const emitText = (emitted: CanonicalStreamEvent[], key: string, delta: string, logprobs: TokenLogprob[] = []): void => {
    sentParts.set(key, (sentParts.get(key) ?? '') + delta);
    sentText += delta;
    emitted.push({ type: 'text_delta', delta, ...(logprobs.length > 0 ? { logprobs } : {}) });
  };

  const emitRefusal = (emitted: CanonicalStreamEvent[], key: string, delta: string): void => {
    sentRefusals.set(key, (sentRefusals.get(key) ?? '') + delta);
    sentRefusal += delta;
    emitted.push({ type: 'refusal_delta', delta });
  };

  /** A refusal part's whole text, from the event that closes it or its item. */
  const reconcileRefusal = (emitted: CanonicalStreamEvent[], key: string, whole: unknown): void => {
    if (typeof whole !== 'string') return;
    const rest = restOf(whole, sentRefusals.get(key) ?? '');
    if (rest.length > 0) emitRefusal(emitted, key, rest);
  };

  /** The rest of `whole`, beyond what was sent, when what was sent is its start; nothing when they differ. */
  const restOf = (whole: string, sent: string): string => (whole.startsWith(sent) ? whole.slice(sent.length) : '');

  /** A content part's whole text, from the event that closes it or its item. */
  const reconcilePart = (emitted: CanonicalStreamEvent[], key: string, whole: unknown): void => {
    if (typeof whole !== 'string') return;
    const rest = restOf(whole, sentParts.get(key) ?? '');
    if (rest.length > 0) emitText(emitted, key, rest);
  };

  const reconcileMessage = (emitted: CanonicalStreamEvent[], message: ResponsesMessage, item: Record<string, unknown>): void => {
    const content = Array.isArray(item.content) ? item.content : [];
    for (const [contentIndex, part] of content.entries()) {
      const value = objectValue(part);
      if (value.type === 'output_text') reconcilePart(emitted, partKey(message, contentIndex), value.text);
      if (value.type === 'refusal') reconcileRefusal(emitted, partKey(message, contentIndex), value.refusal);
    }
  };

  /** A tool call's whole arguments, from the event that closes it, its item or the answer, started there if no event did. */
  const reconcileCall = (emitted: CanonicalStreamEvent[], outputIndex: number, item: Record<string, unknown>): void => {
    // A call the stream already started is found by its call_id first: a final response that leaves out an
    // item the stream sent (a reasoning item) puts the call at another output index, and it is still one call.
    const callId = item.call_id ?? item.id;
    const named = typeof callId === 'string' && callId.length > 0;
    // The seller's own call_id decides first: `abc` and `fc_abc` are two calls, though both reach the client as `abc`.
    const sameCall = named
      ? [...toolCalls.values()].find((call) => namedCalls.get(call.index) === callId)
        ?? [...toolCalls.values()].find((call) => !namedCalls.has(call.index) && call.id === responseToolCallId(callId, call.index))
      : undefined;
    let index = sameCall?.index;
    if (index === undefined) {
      const atOutput = toolOutputIndexes.get(outputIndex);
      // The call at this output index is another one when both have a call_id of their own: this one is new, and
      // takes a fresh index without moving the other's.
      if (atOutput !== undefined && toolCalls.has(atOutput) && named && namedCalls.has(atOutput)) {
        index = nextToolIndex();
        startCall(emitted, index, item);
      } else if (atOutput !== undefined && toolCalls.has(atOutput)) {
        index = atOutput;
      } else {
        index = toolIndexForOutput(outputIndex);
        startCall(emitted, index, item);
      }
    }
    reconcileArguments(emitted, index, item.arguments);
  };

  const reconcileArguments = (emitted: CanonicalStreamEvent[], index: number, whole: unknown): void => {
    const call = toolCalls.get(index);
    if (!call || typeof whole !== 'string') return;
    const rest = restOf(whole, call.arguments);
    if (rest.length === 0) return;
    toolCalls.set(index, { ...call, arguments: call.arguments + rest });
    emitted.push({ type: 'tool_call_delta', index, argumentsDelta: rest });
  };

  /**
   * The final response's output: its calls, and its text beyond what was sent. The text is compared whole, so
   * a seller whose deltas named other indexes than its final output still sends no text twice.
   */
  const reconcileAnswer = (emitted: CanonicalStreamEvent[], output: unknown): void => {
    const items = Array.isArray(output) ? output : [];
    const texts: string[] = [];
    const refusals: string[] = [];
    for (const rawItem of items) {
      const item = objectValue(rawItem);
      if (item.type !== 'message' || !Array.isArray(item.content)) continue;
      for (const part of item.content) {
        const value = objectValue(part);
        if (value.type === 'output_text' && typeof value.text === 'string') texts.push(value.text);
        if (value.type === 'refusal' && typeof value.refusal === 'string') refusals.push(value.refusal);
      }
    }
    const rest = restOf(texts.join(''), sentText);
    if (rest.length > 0) emitText(emitted, partKey(messageFor(undefined, undefined), 0), rest);
    const refusalRest = restOf(refusals.join(''), sentRefusal);
    if (refusalRest.length > 0) emitRefusal(emitted, `${partKey(messageFor(undefined, undefined), 0)}:refusal`, refusalRest);
    for (const [outputIndex, rawItem] of items.entries()) {
      const item = objectValue(rawItem);
      if (item.type === 'function_call') reconcileCall(emitted, outputIndex, item);
    }
  };

  return {
    feed(chunk) {
      const emitted: CanonicalStreamEvent[] = [];
      sseBuffer += decoder.decode(chunk.data, { stream: !chunk.done });
      const { events, remainder } = parseSseBuffer(sseBuffer);
      sseBuffer = remainder;

      for (const event of events) {
        if (event.data === '[DONE]') continue;
        const parsed = parseJsonSafe(event.data);
        if (isSseFailure(event, parsed)) {
          emitted.push(responseError(parsed));
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const data = parsed as Record<string, unknown>;
        const type = typeof data.type === 'string' ? data.type : event.event;

        if (type === 'response.created') {
          const response = objectValue(data.response);
          if (typeof response.id === 'string') responseId = response.id;
          if (typeof response.model === 'string') responseModel = response.model;
          usage = extractReportedUsage({ usage: response.usage }, 'openai-responses');
          emitStart(emitted);
          continue;
        }

        if (type === 'response.reasoning_text.delta' || type === 'response.reasoning_summary_text.delta') {
          emitStart(emitted);
          if (typeof data.delta === 'string') {
            emitReasoning(emitted, reasoningKey(data.output_index, data.item_id), type === 'response.reasoning_text.delta' ? 'text' : 'summary', data.delta);
          }
          continue;
        }

        if (type === 'response.output_text.delta') {
          emitStart(emitted);
          currentMessage = messageFor(data.item_id, data.output_index);
          if (typeof data.delta === 'string') emitText(emitted, partKey(currentMessage, data.content_index), data.delta, readTokenLogprobs(data.logprobs));
          continue;
        }

        if (type === 'response.output_text.done') {
          emitStart(emitted);
          reconcilePart(emitted, partKey(messageFor(data.item_id, data.output_index), data.content_index), data.text);
          continue;
        }

        if (type === 'response.refusal.delta') {
          emitStart(emitted);
          currentMessage = messageFor(data.item_id, data.output_index);
          if (typeof data.delta === 'string') emitRefusal(emitted, partKey(currentMessage, data.content_index), data.delta);
          continue;
        }

        if (type === 'response.refusal.done') {
          emitStart(emitted);
          reconcileRefusal(emitted, partKey(messageFor(data.item_id, data.output_index), data.content_index), data.refusal);
          continue;
        }

        if (type === 'response.function_call_arguments.done') {
          // A call no event started yet waits for its item, which names its call_id.
          const index = typeof data.output_index === 'number' ? toolOutputIndexes.get(data.output_index) : undefined;
          if (index !== undefined) reconcileArguments(emitted, index, data.arguments);
          continue;
        }

        if (type === 'response.output_item.done') {
          const item = objectValue(data.item);
          if (item.type === 'reasoning') {
            emitStart(emitted);
            reconcileReasoning(emitted, reasoningKey(data.output_index, item.id), item);
          }
          if (item.type === 'message') {
            emitStart(emitted);
            reconcileMessage(emitted, messageFor(item.id, data.output_index), item);
          }
          if (item.type === 'function_call') {
            emitStart(emitted);
            reconcileCall(emitted, typeof data.output_index === 'number' ? data.output_index : 0, item);
          }
          continue;
        }

        if (type === 'response.output_item.added') {
          const item = objectValue(data.item);
          if (item.type === 'message') {
            emitStart(emitted);
            currentMessage = messageFor(item.id, data.output_index, true);
            emitted.push({ type: 'text_start' });
          }
          if (item.type === 'function_call') {
            emitStart(emitted);
            const outputIndex = typeof data.output_index === 'number' ? data.output_index : 0;
            startCall(emitted, toolIndexForOutput(outputIndex), item);
          }
          continue;
        }

        if (type === 'response.function_call_arguments.delta') {
          // A call no event started yet has no id or name to send: it starts, whole, from its item or the answer.
          const index = toolOutputIndexes.get(typeof data.output_index === 'number' ? data.output_index : 0);
          const existing = index !== undefined ? toolCalls.get(index) : undefined;
          if (index === undefined || !existing) continue;
          emitStart(emitted);
          const argumentsDelta = typeof data.delta === 'string' ? data.delta : '';
          toolCalls.set(index, { ...existing, arguments: existing.arguments + argumentsDelta });
          if (argumentsDelta.length > 0) emitted.push({ type: 'tool_call_delta', index, argumentsDelta });
          continue;
        }

        if (type === 'response.failed') {
          // The failure a failed JSON answer reports too (see transformResponse).
          const failure = responsesFailure(objectValue(data.response), 'failed');
          if (failure) emitted.push({ type: 'response_error', ...failure });
          continue;
        }

        // A Responses seller ends a reply cut at its output limit with `response.incomplete` instead.
        if (type === 'response.completed' || type === 'response.incomplete') {
          const response = objectValue(data.response);
          // A final record that says failed or cancelled is no answer, as the same answer buffered is not
          // (see answerFromSse). `response.incomplete` stays incomplete whatever its record says.
          const failure = type === 'response.completed' ? responsesFailure(response) : null;
          if (failure) {
            emitted.push({ type: 'response_error', ...failure });
            continue;
          }
          if (typeof response.id === 'string') responseId = response.id;
          if (typeof response.model === 'string') responseModel = response.model;
          usage = mergeUsage(usage, extractReportedUsage({ usage: response.usage }, 'openai-responses'));
          emitStart(emitted);
          reconcileAnswer(emitted, response.output);
          emitted.push({
            type: 'response_done',
            id: responseId,
            model: responseModel,
            // The event says the reply is incomplete, whether its record repeats the status or not.
            finishReason: responsesFinishReason(response, toolCalls.size > 0, type === 'response.incomplete' ? 'incomplete' : response.status),
            usage,
            toolCalls: sortedToolCalls(toolCalls),
          });
        }
      }

      return emitted;
    },
  };
}

function createChatStreamRenderer(options: StreamTransformInternals): ProtocolStreamRenderer {
  const encoder = new TextEncoder();
  const createdTimestamp = Math.floor(Date.now() / 1000);
  // A stream with no id of its own takes the request's, which no other stream has.
  let requestId = '';
  let responseId = '';
  let responseModel = options.fallbackModel ?? 'unknown';
  // No two calls of the answer share an id.
  const toolCallId = createStreamToolCallIds((index) => `call_${safeId(requestId)}_${index + 1}`);
  // The calls to the client's custom tools, by index, with their arguments so far and the input sent of them: a
  // seller writes the input as a function's JSON argument, and the client gets it as plain text (see
  // createCustomToolInputDecoder), the rest of it at the end.
  const customCalls = new Map<number, { arguments: string; sent: string; decode: (delta: string) => string }>();
  const customInputDelta = (index: number, input: string): string => renderChunk({ tool_calls: [{ index, custom: { input } }] });

  const renderChunk = (
    delta: Record<string, unknown>,
    finishReason?: string | null,
    usage?: Record<string, unknown>,
    logprobs?: TokenLogprob[],
  ): string => {
    const choice = logprobs && logprobs.length > 0
      ? { index: 0, delta, logprobs: { content: chatTokenLogprobs(logprobs), refusal: null }, finish_reason: finishReason ?? null }
      : { index: 0, delta, finish_reason: finishReason ?? null };
    const body: Record<string, unknown> = {
      id: responseId || `chatcmpl-${requestId}`,
      object: 'chat.completion.chunk',
      model: responseModel,
      created: createdTimestamp,
      choices: [choice],
    };
    if (usage) body.usage = usage;
    // A client that asked for usage gets it in a chunk of its own (C ChatCompletionStreamOptions.include_usage),
    // and null in every other chunk.
    else if (options.includeUsage === true) body.usage = null;
    return `data: ${JSON.stringify(body)}\n\n`;
  };

  /** The chunk that carries the usage, with no choices, for a client that asked for it. */
  const usageChunk = (usage: Record<string, unknown>): string => `data: ${JSON.stringify({
    id: responseId || `chatcmpl-${requestId}`,
    object: 'chat.completion.chunk',
    model: responseModel,
    created: createdTimestamp,
    choices: [],
    usage,
  })}\n\n`;

  return {
    render(events, chunk) {
      const chunks: string[] = [];
      if (requestId.length === 0) requestId = chunk.requestId;

      for (const event of events) {
        if (event.type === 'response_start') {
          if (event.id.length > 0) responseId = event.id;
          if (event.model.length > 0) responseModel = event.model;
          chunks.push(renderChunk({ role: 'assistant', content: '' }));
          continue;
        }

        if (event.type === 'reasoning_delta') {
          if (options.includeReasoning) chunks.push(renderChunk({ reasoning_content: event.delta }));
          continue;
        }

        if (event.type === 'text_delta') {
          chunks.push(renderChunk({ content: event.delta }, undefined, undefined, event.logprobs));
          continue;
        }

        if (event.type === 'refusal_delta') {
          chunks.push(renderChunk({ refusal: event.delta }));
          continue;
        }

        if (event.type === 'tool_call_start') {
          const origin = namespacedToolFor(options.namespacedTools, event.name);
          if (origin?.custom) {
            customCalls.set(event.index, { arguments: '', sent: '', decode: createCustomToolInputDecoder() });
            chunks.push(renderChunk({
              tool_calls: [{ index: event.index, id: toolCallId(event.index, event.id), type: 'custom', custom: { name: origin.name, input: '' } }],
            }));
            continue;
          }
          chunks.push(renderChunk({
            tool_calls: [{
              index: event.index,
              id: toolCallId(event.index, event.id),
              type: 'function',
              function: { name: event.name || 'tool', arguments: '' },
            }],
          }));
          continue;
        }

        if (event.type === 'tool_call_delta') {
          const custom = customCalls.get(event.index);
          if (custom) {
            custom.arguments += event.argumentsDelta;
            const delta = custom.decode(event.argumentsDelta);
            if (delta.length > 0) {
              chunks.push(customInputDelta(event.index, delta));
              custom.sent += delta;
            }
            continue;
          }
          chunks.push(renderChunk({
            tool_calls: [{ index: event.index, function: { arguments: event.argumentsDelta } }],
          }));
          continue;
        }

        if (event.type === 'response_done') {
          // What the streamed deltas did not carry yet of each custom call's input: the rest of its whole input.
          for (const [index, custom] of customCalls) {
            const whole = customToolInput(custom.arguments);
            if (whole.length > custom.sent.length && whole.startsWith(custom.sent)) chunks.push(customInputDelta(index, whole.slice(custom.sent.length)));
            custom.sent = whole;
          }
          const finishReason = chatFinishReason(event.finishReason, event.toolCalls.length > 0);
          if (options.includeUsage === undefined) {
            chunks.push(renderChunk({}, finishReason, openAIChatUsage(event.usage)));
          } else {
            chunks.push(renderChunk({}, finishReason));
            if (options.includeUsage) chunks.push(usageChunk(openAIChatUsage(event.usage)));
          }
          chunks.push('data: [DONE]\n\n');
          continue;
        }

        if (event.type === 'response_error') {
          // Chat Completions has no error event. The OpenAI SDKs raise on a data line with
          // an `error`; a stream that only stopped looks finished to them. The error is OpenAI's error
          // object, whose four fields are always there.
          const error = { message: event.message, type: openAIStreamErrorType(event), code: event.code, param: null };
          chunks.push(`data: ${JSON.stringify({ error })}\n\n`);
        }
      }

      if (chunks.length > 0) {
        return [{ requestId: chunk.requestId, data: encoder.encode(chunks.join('')), done: chunk.done }];
      }
      if (chunk.done) {
        return [{ requestId: chunk.requestId, data: new Uint8Array(0), done: true }];
      }
      return [];
    },
  };
}

/** A Messages `stop_reason`: an answer whose model refused, and that ended its turn, ended with a `refusal`. */
function anthropicStopReason(finishReason: string | null, hasToolCalls: boolean, refused: boolean): string {
  const stopReason = mapFinishReasonToAnthropicStopReason(finishReason, hasToolCalls);
  return refused && stopReason === 'end_turn' ? 'refusal' : stopReason;
}

function createAnthropicStreamRenderer(options: StreamTransformInternals): ProtocolStreamRenderer {
  // The model refused (see `refusal_delta`).
  let refused = false;
  let messageStarted = false;
  let messageStopped = false;
  // Each block takes the next index when it first appears, whatever the order: thinking, text, each
  // tool call, and text again after a call.
  let nextBlockIndex = 0;
  // Thoughts open a block only before any other block, so the thinking block takes the first index.
  let thinking: 'none' | 'open' | 'closed' = 'none';
  let thinkingIndex = 0;
  let openTextIndex: number | null = null;
  const toolBlockIndexes = new Map<number, number>();
  let openToolIndex: number | null = null;
  // The open tool block's arguments so far, and the calls that started while
  // they were still incomplete. Some upstreams interleave parallel calls'
  // argument chunks; an Anthropic block can't take deltas once stopped, so a
  // later call waits (start and deltas, in order) until the open one's
  // arguments are a whole JSON object, then streams. Calls that arrive one
  // after another stream as they come.
  let openToolArguments = '';
  // Reads the open call's arguments as they come (see forwardToolArguments).
  let openToolReader = createJsonObjectPrefixReader();
  const heldTools = new Map<number, { start: Extract<CanonicalStreamEvent, { type: 'tool_call_start' }>; deltas: string[] }>();
  // No two tool_use blocks of the answer share an id; one the seller gave none is made from the request's id.
  let requestId = '';
  const toolUseId = createStreamToolCallIds((index) => `toolu_${safeId(requestId)}_${index + 1}`);
  let responseId = '';
  let responseModel = options.fallbackModel ?? 'unknown';
  // Text the seller sent while a tool call's arguments were not whole yet: a block that stopped takes no delta,
  // so the text waits until the call's arguments are whole (or the answer ends), then follows it.
  const heldText: Array<Extract<CanonicalStreamEvent, { type: 'text_delta' | 'refusal_delta' }>> = [];
  // The open call's arguments read but not sent yet: whitespace before anything else, and a number still being
  // written, which a partial-JSON reader could misread (`1e` before `-2`).
  let pendingToolArguments = '';
  let toolArgumentsInString = false;
  let toolArgumentsEscape = false;

  const closeThinking = (emitted: Array<{ event?: string; data: unknown | string }>): void => {
    if (thinking !== 'open') return;
    thinking = 'closed';
    // A stream with no id of its own still gets a signature no other block has.
    const answerId = responseId || fallbackAnthropicId(requestId);
    const signature = adapterThinkingSignature(options.fallbackModel || responseModel, answerId);
    emitted.push({
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: thinkingIndex, delta: { type: 'signature_delta', signature } },
    });
    emitted.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: thinkingIndex } });
  };

  const closeText = (emitted: Array<{ event?: string; data: unknown | string }>): void => {
    if (openTextIndex === null) return;
    emitted.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: openTextIndex } });
    openTextIndex = null;
  };

  const startMessage = (
    emitted: Array<{ event?: string; data: unknown | string }>,
    event: Extract<CanonicalStreamEvent, { type: 'response_start' }> | null,
  ): void => {
    if (event) {
      if (event.id.length > 0) responseId = event.id;
      if (event.model.length > 0) responseModel = event.model;
    }
    if (messageStarted) return;
    messageStarted = true;
    emitted.push({
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: responseId || fallbackAnthropicId(requestId),
          type: 'message',
          role: 'assistant',
          model: responseModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: anthropicUsage(event?.usage ?? ZERO_USAGE),
        },
      },
    });
  };

  // Tool input is a JSON object: a scalar such as `1` may be the start of a longer value, so it is not whole yet.
  const isWholeObject = (text: string): boolean => {
    if (text.trim().length === 0) return false;
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    } catch {
      return false;
    }
  };

  const closeOpenTool = (emitted: Array<{ event?: string; data: unknown | string }>): void => {
    if (openToolIndex === null) return;
    // What was held to the end goes out as it is: the arguments were cut there.
    if (pendingToolArguments.trim().length > 0) emitToolDelta(emitted, openToolIndex, pendingToolArguments);
    pendingToolArguments = '';
    emitted.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: toolBlockIndexes.get(openToolIndex) } });
    openToolIndex = null;
    openToolArguments = '';
  };

  /**
   * Numbers in exponent form written plainly (`1e-2` as `0.01`): a partial-JSON reader reads an exponent's `e` as a
   * letter. Text inside strings is left as it is.
   */
  const plainNumbers = (text: string): string => {
    let out = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (toolArgumentsInString) {
        out += ch;
        if (toolArgumentsEscape) toolArgumentsEscape = false;
        else if (ch === '\\') toolArgumentsEscape = true;
        else if (ch === '"') toolArgumentsInString = false;
        continue;
      }
      if (ch === '"') {
        toolArgumentsInString = true;
        out += ch;
        continue;
      }
      if (ch === '-' || (ch >= '0' && ch <= '9')) {
        let end = i + 1;
        while (end < text.length && /[-+.eE0-9]/.test(text[end]!)) end++;
        // The digits move as text, so the value is exactly the seller's (`1e-7` is `0.0000001`, `1e21` all its zeros).
        out += plainJsonNumber(text.slice(i, end));
        i = end - 1;
        continue;
      }
      out += ch;
    }
    return out;
  };

  const emitToolDelta = (emitted: Array<{ event?: string; data: unknown | string }>, index: number, partialJson: string): void => {
    const blockIndex = toolBlockIndexes.get(index);
    if (blockIndex === undefined) return;
    emitted.push({
      event: 'content_block_delta',
      data: {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'input_json_delta', partial_json: partialJson },
      },
    });
  };

  /**
   * Streams the open call's arguments while they can still be one JSON object: the Messages SDKs parse every
   * prefix of a tool's input, and throw on one that is not an object's. What can't continue it (a value that
   * is no object, text after the whole object, a broken token) is dropped from there on, so the client's input
   * is the object sent so far, an empty one when nothing could be.
   */
  const forwardToolArguments = (emitted: Array<{ event?: string; data: unknown | string }>, index: number, delta: string): void => {
    const valid = delta.slice(0, openToolReader.feed(delta));
    pendingToolArguments += valid;
    openToolArguments += valid;
    // A number still being written waits for its end; whitespace alone waits for what follows it.
    const token = openToolReader.openToken();
    const held = token !== null && /^[-0-9]/.test(token) ? token.length : 0;
    const ready = pendingToolArguments.slice(0, pendingToolArguments.length - held);
    if (ready.trim().length === 0) return;
    pendingToolArguments = pendingToolArguments.slice(ready.length);
    emitToolDelta(emitted, index, plainNumbers(ready));
  };

  /** Text held while a call's arguments were open goes out once they are whole (or `all`, at the end). */
  const releaseHeldText = (emitted: Array<{ event?: string; data: unknown | string }>, all: boolean): void => {
    if (heldText.length === 0 || (!all && openToolIndex !== null && !isWholeObject(openToolArguments))) return;
    for (const event of heldText.splice(0)) renderText(emitted, event);
  };

  const openTool = (emitted: Array<{ event?: string; data: unknown | string }>, event: Extract<CanonicalStreamEvent, { type: 'tool_call_start' }>): void => {
    const blockIndex = nextBlockIndex++;
    toolBlockIndexes.set(event.index, blockIndex);
    emitted.push({
      event: 'content_block_start',
      data: {
        type: 'content_block_start',
        index: blockIndex,
        content_block: {
          type: 'tool_use',
          // The seller's id as a Messages client may send it back (see messagesToolId).
          id: messagesToolId(toolUseId(event.index, event.id)),
          // A tool the seller saw under a shorter name goes back under the client's own.
          name: namespacedToolFor(options.namespacedTools, event.name)?.name ?? (event.name || 'tool'),
          input: {},
        },
      },
    });
    openToolIndex = event.index;
    openToolArguments = '';
    pendingToolArguments = '';
    toolArgumentsInString = false;
    toolArgumentsEscape = false;
    openToolReader = createJsonObjectPrefixReader();
  };

  /** Streams held calls in order while the open block is done (`all`: every one, at the end of the response). */
  const releaseHeldTools = (emitted: Array<{ event?: string; data: unknown | string }>, all: boolean): void => {
    while (heldTools.size > 0 && (all || openToolIndex === null || isWholeObject(openToolArguments))) {
      const [index, held] = heldTools.entries().next().value!;
      heldTools.delete(index);
      closeOpenTool(emitted);
      openTool(emitted, held.start);
      for (const delta of held.deltas) forwardToolArguments(emitted, index, delta);
    }
  };

  /** Messages has no refusal block: a refusal is the answer's text, and its stop reason says it refused. */
  const renderText = (emitted: Array<{ event?: string; data: unknown | string }>, event: Extract<CanonicalStreamEvent, { type: 'text_delta' | 'refusal_delta' }>): void => {
    if (event.type === 'refusal_delta') refused = true;
    startMessage(emitted, null);
    closeThinking(emitted);
    releaseHeldTools(emitted, true);
    closeOpenTool(emitted);
    if (openTextIndex === null) {
      openTextIndex = nextBlockIndex++;
      emitted.push({
        event: 'content_block_start',
        data: { type: 'content_block_start', index: openTextIndex, content_block: { type: 'text', text: '' } },
      });
    }
    emitted.push({
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: openTextIndex, delta: { type: 'text_delta', text: event.delta } },
    });
  };

  return {
    render(events, chunk) {
      const emitted: Array<{ event?: string; data: unknown | string }> = [];
      if (requestId.length === 0) requestId = chunk.requestId;

      for (const event of events) {
        if (event.type === 'response_start') {
          startMessage(emitted, event);
          continue;
        }

        if (event.type === 'reasoning_delta') {
          if (!options.includeReasoning) continue;
          startMessage(emitted, null);
          // Thoughts that come after the answer began have no place before it: dropped, never reordered.
          if (thinking === 'closed' || (thinking === 'none' && nextBlockIndex > 0)) continue;
          if (thinking === 'none') {
            if (!hasReasoningText(event.delta)) continue;
            thinking = 'open';
            thinkingIndex = nextBlockIndex++;
            emitted.push({
              event: 'content_block_start',
              data: { type: 'content_block_start', index: thinkingIndex, content_block: { type: 'thinking', thinking: '', signature: '' } },
            });
          }
          emitted.push({
            event: 'content_block_delta',
            data: { type: 'content_block_delta', index: thinkingIndex, delta: { type: 'thinking_delta', thinking: event.delta } },
          });
          continue;
        }

        if (event.type === 'text_delta' || event.type === 'refusal_delta') {
          // Text that comes while a call's arguments are still open waits for them (see heldText).
          if (heldText.length > 0 || (openToolIndex !== null && !isWholeObject(openToolArguments))) {
            heldText.push(event);
            continue;
          }
          renderText(emitted, event);
          continue;
        }

        if (event.type === 'tool_call_start') {
          startMessage(emitted, null);
          closeThinking(emitted);
          closeText(emitted);
          if (openToolIndex === event.index || heldTools.has(event.index)) continue;
          if (openToolIndex !== null && (heldTools.size > 0 || !isWholeObject(openToolArguments))) {
            heldTools.set(event.index, { start: event, deltas: [] });
            continue;
          }
          closeOpenTool(emitted);
          openTool(emitted, event);
          continue;
        }

        if (event.type === 'tool_call_delta') {
          startMessage(emitted, null);
          const held = heldTools.get(event.index);
          if (held) {
            held.deltas.push(event.argumentsDelta);
            continue;
          }
          // Only the open block takes arguments: a block that has stopped takes no delta, so what a seller sends
          // a call after its block closed (whitespace after its whole object) is dropped.
          if (event.index !== openToolIndex) continue;
          forwardToolArguments(emitted, event.index, event.argumentsDelta);
          releaseHeldTools(emitted, false);
          if (heldTools.size === 0) releaseHeldText(emitted, false);
          continue;
        }

        if (event.type === 'response_done') {
          startMessage(emitted, null);
          closeThinking(emitted);
          releaseHeldTools(emitted, true);
          releaseHeldText(emitted, true);
          closeOpenTool(emitted);
          closeText(emitted);
          emitted.push({
            event: 'message_delta',
            data: {
              type: 'message_delta',
              // Messages leaves stop_reason null only in message_start: an answer that ended without saying why
              // (a Chat stream's [DONE] with no finish_reason) stopped on its own, or to call its tools.
              delta: { stop_reason: anthropicStopReason(event.finishReason, event.toolCalls.length > 0, refused), stop_sequence: null },
              // Cumulative usage, as Anthropic's message_delta allows. Input
              // counts are left out when the upstream reported none, so a
              // client keeps the message_start value instead of a made-up zero.
              // When they are reported, cache reads are written even at 0, so
              // a cache count message_start showed can't outlive the final split.
              usage: reportsInput(event.usage)
                ? { ...anthropicUsage(event.usage), cache_read_input_tokens: event.usage.cachedInputTokens, ...(event.usage.cacheWriteTokens !== undefined ? { cache_creation_input_tokens: event.usage.cacheWriteTokens } : {}) }
                : { output_tokens: event.usage.outputTokens, ...reasoningUsageFields(event.usage, 'anthropic-messages') },
            },
          });
          emitted.push({ event: 'message_stop', data: { type: 'message_stop' } });
          messageStopped = true;
          continue;
        }

        if (event.type === 'response_error') {
          const type = messagesStreamErrorType(event);
          emitted.push({ event: 'error', data: { type: 'error', error: { type, message: event.message } } });
          // The stream has ended: no keep-alive follows an error.
          messageStopped = true;
        }
      }

      if (emitted.length > 0) {
        return [{ requestId: chunk.requestId, data: encodeSseEvents(emitted), done: chunk.done }];
      }
      if (chunk.done) {
        return [{ requestId: chunk.requestId, data: new Uint8Array(0), done: true }];
      }
      return [];
    },
    // Anthropic's own keep-alive, which its API sends during a stream and its SDKs skip.
    keepAlive() {
      if (!messageStarted || messageStopped) return null;
      return encodeSseEvents([{ event: 'ping', data: { type: 'ping' } }]);
    },
  };
}

// The Messages error types (a fixed set) a failure in another standard's stream can carry. A rate limit under its
// OpenAI code is Anthropic's rate_limit_error.
const ANTHROPIC_ERROR_TYPES = new Map([
  ...['api_error', 'authentication_error', 'billing_error', 'invalid_request_error', 'not_found_error',
    'overloaded_error', 'permission_error', 'rate_limit_error', 'timeout_error'].map((type) => [type, type] as const),
  ['rate_limit_exceeded', 'rate_limit_error'],
]);

type StreamFailure = Extract<CanonicalStreamEvent, { type: 'response_error' }>;

/**
 * The Messages error type of a streamed failure: the Messages type its code or type names, else the type of the
 * status the same answer gets buffered (see failedAnswerStatus): `invalid_request_error` for a failure that blames
 * the request, `rate_limit_error` for a rate limit, `api_error` for any other.
 */
function messagesStreamErrorType(failure: StreamFailure): string {
  const named = ANTHROPIC_ERROR_TYPES.get(failure.code ?? '') ?? ANTHROPIC_ERROR_TYPES.get(failure.errorType ?? '');
  if (named) return named;
  const status = failedAnswerStatus(failure);
  return status === 400 ? 'invalid_request_error' : status === 429 ? 'rate_limit_error' : 'api_error';
}

/**
 * The OpenAI error type of a streamed failure: its own type when the seller gave one, else the type of the status
 * the same answer gets buffered (see failedAnswerStatus), as normalizeOpenAIError gives it.
 */
function openAIStreamErrorType(failure: StreamFailure): string {
  if (failure.errorType) return failure.errorType;
  const status = failedAnswerStatus(failure);
  return status === 400 ? 'invalid_request_error' : status === 429 ? 'rate_limit_exceeded' : 'server_error';
}

// The Responses error codes (a fixed set) that a failure in another standard's stream can mean; anything else is a
// server_error.
const RESPONSES_ERROR_CODES = new Map([
  ['server_error', 'server_error'],
  ['rate_limit_exceeded', 'rate_limit_exceeded'],
  ['rate_limit_error', 'rate_limit_exceeded'],
  ['invalid_prompt', 'invalid_prompt'],
]);

function createResponsesStreamRenderer(options: StreamTransformInternals): ProtocolStreamRenderer {
  let sequenceNumber = 0;
  let responseCreated = false;
  // All the answer's text, the response's `output_text`.
  let textBuffer = '';
  // Each run of text or refusal between tool calls is its own message item, in the order the seller wrote it:
  // the n-th (from 0) takes the n+1-th message id, and the output_index it had when it opened. Its text and
  // its refusal are each a content part, in the order they first came.
  type MessagePartType = 'output_text' | 'refusal';
  const messages: Array<{ outputIndex: number; text: string; refusal: string; parts: MessagePartType[]; logprobs: TokenLogprob[] }> = [];
  // A tool call started after the last message opened: the next text or refusal opens a new message.
  let toolCallSinceMessage = false;
  // Reasoning the model writes before its answer: the first output item, streamed as it comes
  // (a long think would otherwise leave the client's stream silent) and closed when the answer starts.
  let reasoning: 'none' | 'open' | 'closed' = 'none';
  let reasoningBuffer = '';
  let reasoningResponseId = '';
  let reasoningModel = '';
  let responseId = '';
  let responseModel = options.fallbackModel ?? 'unknown';
  const createdAt = Math.floor(Date.now() / 1000);
  const toolCalls = new Map<number, CanonicalStreamToolCall>();
  // No two calls share a call_id, and no two items an id (`abc` and `fc_abc` would both be item `fc_abc`). A call
  // keeps the ids its first event gave it, so every later event, `.done` ones included, names the same item. A
  // custom tool call's item id starts with `ctc_`, a function call's with `fc_`.
  const toolCallId = createStreamToolCallIds((index) => `call_${safeId(requestId)}_${index + 1}`);
  const takeItemId = createUniqueIds();
  const toolItemIds = new Map<number, string>();
  const toolItemId = (index: number): string => {
    let itemId = toolItemIds.get(index);
    if (itemId === undefined) {
      const callId = toolCallId(index, '');
      itemId = takeItemId(toolCalls.get(index)?.custom ? openAIResponsesCustomToolCallId(callId) : openAIResponsesFunctionCallId(callId));
      toolItemIds.set(index, itemId);
    }
    return itemId;
  };
  // The input each custom tool call has streamed to the client so far, by the call's index.
  const customInputsSent = new Map<number, string>();
  // Each custom call's decoder of its input from the argument deltas (see createCustomToolInputDecoder).
  const customInputDecoders = new Map<number, (delta: string) => string>();
  // Each output item takes the next output_index when it first appears, whatever the order: reasoning,
  // each message and each tool call. A tool call can start before the text.
  let nextOutputIndex = 0;
  const toolOutputIndexes = new Map<number, number>();
  // The item the answer opened or wrote to last, its text (or refusal) or a tool call's index: where a cut at a limit fell.
  let lastWritten: 'text' | number | null = null;
  // The message the last text or refusal went to, or would open (`messages.length`) when it has none yet.
  let lastWrittenMessage = 0;
  // The answer has ended, finished or failed: nothing more goes out, keep-alives included.
  let responseEnded = false;

  const pushEvent = (
    emitted: Array<{ event?: string; data: unknown | string }>,
    event: string,
    data: Record<string, unknown>,
  ): void => {
    emitted.push({ event, data: { type: event, sequence_number: sequenceNumber++, ...data } });
  };

  // A stream with no id of its own takes the request's, which no other stream has.
  let requestId = '';
  const getResponseId = (): string => responseId || fallbackResponsesId(requestId);
  const getMessageId = (message: number): string => openAIResponsesMessageId(getResponseId(), message + 1);
  // The message the next text goes to: the last one, or a new one when there is none or a tool call came after it.
  const nextTextMessage = (): number => (messages.length === 0 || toolCallSinceMessage ? messages.length : messages.length - 1);
  const getToolOutputIndex = (index: number): number => {
    const existing = toolOutputIndexes.get(index);
    if (existing !== undefined) return existing;
    const assigned = nextOutputIndex++;
    toolOutputIndexes.set(index, assigned);
    return assigned;
  };
  const getReasoningItem = (): Record<string, unknown> => openAIResponsesReasoningItem(reasoningResponseId, reasoningBuffer, reasoningModel);
  const reasoningPart = (emitted: Array<{ event?: string; data: unknown | string }>, event: string, data: Record<string, unknown>): void => {
    pushEvent(emitted, event, { output_index: 0, item_id: getReasoningItem().id, content_index: 0, ...data });
  };
  const closeReasoning = (emitted: Array<{ event?: string; data: unknown | string }>): void => {
    if (reasoning !== 'open') return;
    reasoning = 'closed';
    reasoningPart(emitted, 'response.reasoning_text.done', { text: reasoningBuffer });
    reasoningPart(emitted, 'response.content_part.done', { part: { type: 'reasoning_text', text: reasoningBuffer } });
    pushEvent(emitted, 'response.output_item.done', { output_index: 0, item: getReasoningItem() });
  };
  // The finished message and tool calls, in output_index order. An answer cut at a limit was cut in the item it
  // wrote last, or in a tool call whose arguments stop mid-value: those are incomplete, the others whole.
  type ItemStatus = 'completed' | 'incomplete';
  type MessagePart = { type: 'output_text'; text: string; annotations: unknown[]; logprobs?: unknown[] } | { type: 'refusal'; refusal: string };
  /** A message's parts, in content_index order. */
  const messageParts = (message: { text: string; refusal: string; parts: MessagePartType[]; logprobs: TokenLogprob[] }): MessagePart[] =>
    message.parts.map((type): MessagePart => (type === 'refusal'
      ? { type: 'refusal', refusal: message.refusal }
      : { type: 'output_text', text: message.text, annotations: [], ...(message.logprobs.length > 0 ? { logprobs: responsesTokenLogprobs(message.logprobs) } : {}) }));
  type AnswerItem =
    | { type: 'message'; id: string; role: 'assistant'; status: ItemStatus; content: MessagePart[]; phase?: 'commentary' }
    | { type: 'function_call'; id: string; call_id: string; name: string; namespace?: string; arguments: string; status: ItemStatus }
    | { type: 'custom_tool_call'; id: string; call_id: string; name: string; namespace?: string; input: string; status: ItemStatus };
  const answerItems = (terminal: { status: ItemStatus }): Array<{ index: number; item: AnswerItem; call?: number }> => {
    const phase = toolCalls.size > 0 ? { phase: 'commentary' as const } : {};
    const items: Array<{ index: number; item: AnswerItem; call?: number }> = [];
    for (const [index, message] of messages.entries()) {
      const writtenLast = lastWritten === 'text' && lastWrittenMessage === index;
      items.push({
        index: message.outputIndex,
        item: { type: 'message', id: getMessageId(index), role: 'assistant', status: openAIResponsesItemStatus(terminal, writtenLast), content: messageParts(message), ...phase },
      });
    }
    for (const toolCall of sortedToolCalls(toolCalls)) {
      const outputIndex = getToolOutputIndex(toolCall.index);
      const status = openAIResponsesItemStatus(terminal, lastWritten === toolCall.index, toolCall.arguments);
      if (toolCall.custom) {
        items.push({
          index: outputIndex,
          call: toolCall.index,
          item: { type: 'custom_tool_call', id: toolItemId(toolCall.index), call_id: toolCall.id, name: toolCall.name, ...namespaceOf(toolCall), input: customToolInput(toolCall.arguments), status },
        });
        continue;
      }
      items.push({
        index: outputIndex,
        item: { type: 'function_call', id: toolItemId(toolCall.index), call_id: toolCall.id, name: toolCall.name, ...namespaceOf(toolCall), arguments: toolCall.arguments, status: openAIResponsesItemStatus(terminal, lastWritten === toolCall.index, toolCall.arguments) },
      });
    }
    return items.sort((a, b) => a.index - b.index);
  };

  const ensureResponseCreated = (
    emitted: Array<{ event?: string; data: unknown | string }>,
    event: Extract<CanonicalStreamEvent, { type: 'response_start' }> | null,
  ): void => {
    if (event) {
      if (event.id.length > 0) responseId = event.id;
      if (event.model.length > 0) responseModel = event.model;
    }
    if (responseCreated) return;
    responseCreated = true;
    pushEvent(emitted, 'response.created', {
      response: {
        id: getResponseId(),
        object: 'response',
        model: responseModel,
        status: 'in_progress',
        // Only the end says why a reply ended early, and only a failure has an error.
        incomplete_details: null,
        error: null,
        created_at: createdAt,
        ...responsesEchoFields(options.responseEcho),
        output: [],
        output_text: '',
        usage: openAIResponsesUsage(event?.usage ?? ZERO_USAGE),
      },
    });
  };

  /** The message the next text or refusal goes to, opened when it is new. */
  const ensureMessage = (emitted: Array<{ event?: string; data: unknown | string }>): number => {
    ensureResponseCreated(emitted, null);
    const message = nextTextMessage();
    if (message < messages.length) return message;
    messages.push({ outputIndex: nextOutputIndex++, text: '', refusal: '', parts: [], logprobs: [] });
    toolCallSinceMessage = false;
    pushEvent(emitted, 'response.output_item.added', {
      output_index: messages[message]!.outputIndex,
      item: {
        type: 'message',
        id: getMessageId(message),
        role: 'assistant',
        status: 'in_progress',
        content: [],
      },
    });
    return message;
  };

  /** The content_index of a message's text or refusal part, started when it is new; and the message's. */
  const ensurePart = (emitted: Array<{ event?: string; data: unknown | string }>, type: MessagePartType): { message: number; contentIndex: number } => {
    const message = ensureMessage(emitted);
    const parts = messages[message]!.parts;
    const existing = parts.indexOf(type);
    if (existing >= 0) return { message, contentIndex: existing };
    parts.push(type);
    const contentIndex = parts.length - 1;
    pushEvent(emitted, 'response.content_part.added', {
      output_index: messages[message]!.outputIndex,
      item_id: getMessageId(message),
      content_index: contentIndex,
      part: type === 'refusal' ? { type: 'refusal', refusal: '' } : { type: 'output_text', text: '', annotations: [] },
    });
    return { message, contentIndex };
  };

  return {
    render(events, chunk) {
      const emitted: Array<{ event?: string; data: unknown | string }> = [];
      if (requestId.length === 0) requestId = chunk.requestId;

      for (const event of events) {
        if (event.type === 'response_start') {
          ensureResponseCreated(emitted, event);
          continue;
        }

        if (event.type === 'text_start') {
          lastWritten = 'text';
          lastWrittenMessage = nextTextMessage();
          continue;
        }

        if (event.type === 'text_delta') {
          closeReasoning(emitted);
          // Empty text after a tool call opens no message of its own, and adds nothing to the one before the call.
          if (event.delta.length === 0 && messages.length > 0 && toolCallSinceMessage) continue;
          const { message, contentIndex } = ensurePart(emitted, 'output_text');
          textBuffer += event.delta;
          messages[message]!.text += event.delta;
          if (event.logprobs) messages[message]!.logprobs.push(...event.logprobs);
          if (event.delta.length > 0) {
            lastWritten = 'text';
            lastWrittenMessage = message;
          }
          pushEvent(emitted, 'response.output_text.delta', {
            output_index: messages[message]!.outputIndex,
            item_id: getMessageId(message),
            content_index: contentIndex,
            delta: event.delta,
            logprobs: event.logprobs ? responsesTokenLogprobs(event.logprobs) : [],
          });
          continue;
        }

        if (event.type === 'refusal_delta') {
          closeReasoning(emitted);
          // An empty refusal after a tool call opens no message of its own, as empty text does not.
          if (event.delta.length === 0 && messages.length > 0 && toolCallSinceMessage) continue;
          const { message, contentIndex } = ensurePart(emitted, 'refusal');
          messages[message]!.refusal += event.delta;
          if (event.delta.length > 0) {
            lastWritten = 'text';
            lastWrittenMessage = message;
          }
          pushEvent(emitted, 'response.refusal.delta', {
            output_index: messages[message]!.outputIndex,
            item_id: getMessageId(message),
            content_index: contentIndex,
            delta: event.delta,
          });
          continue;
        }

        if (event.type === 'reasoning_delta') {
          if (!options.includeReasoning) continue;
          ensureResponseCreated(emitted, null);
          // Only reasoning before the answer has a place before it in the client's history: once text or
          // a tool call has started, more reasoning is dropped.
          if (reasoning === 'closed' || messages.length > 0 || toolCalls.size > 0) continue;
          if (reasoning === 'none') {
            if (!hasReasoningText(event.delta)) continue;
            reasoning = 'open';
            // Reasoning opens only before any other item, so it always takes output_index 0.
            nextOutputIndex = 1;
            reasoningResponseId = getResponseId();
            reasoningModel = options.fallbackModel || responseModel;
            pushEvent(emitted, 'response.output_item.added', { output_index: 0, item: { ...getReasoningItem(), content: [] } });
            reasoningPart(emitted, 'response.content_part.added', { part: { type: 'reasoning_text', text: '' } });
          }
          reasoningBuffer += event.delta;
          reasoningPart(emitted, 'response.reasoning_text.delta', { delta: event.delta });
          continue;
        }

        if (event.type === 'tool_call_start') {
          closeReasoning(emitted);
          ensureResponseCreated(emitted, null);
          // A call to a flattened namespace function goes back under the tool's own name and its namespace, and a
          // call to a custom tool as a `custom_tool_call`.
          const origin = namespacedToolFor(options.namespacedTools, event.name);
          const toolCall: CanonicalStreamToolCall = {
            index: event.index,
            id: toolCallId(event.index, event.id),
            name: origin?.name ?? (event.name || 'tool'),
            arguments: '',
            ...(origin?.namespace !== undefined ? { namespace: origin.namespace } : {}),
            ...(origin?.custom ? { custom: true as const } : {}),
          };
          toolCalls.set(event.index, toolCall);
          toolCallSinceMessage = true;
          lastWritten = event.index;
          if (toolCall.custom) {
            customInputsSent.set(event.index, '');
            pushEvent(emitted, 'response.output_item.added', {
              output_index: getToolOutputIndex(event.index),
              item: {
                type: 'custom_tool_call',
                id: toolItemId(event.index),
                call_id: toolCall.id,
                name: toolCall.name,
                ...namespaceOf(toolCall),
                input: '',
                status: 'in_progress',
              },
            });
            continue;
          }
          const itemId = toolItemId(event.index);
          pushEvent(emitted, 'response.output_item.added', {
            output_index: getToolOutputIndex(event.index),
            item: {
              type: 'function_call',
              id: itemId,
              call_id: toolCall.id,
              name: toolCall.name,
              ...namespaceOf(toolCall),
              arguments: '',
              status: 'in_progress',
            },
          });
          continue;
        }

        if (event.type === 'tool_call_delta') {
          if (!toolCalls.has(event.index)) toolCallSinceMessage = true;
          const existing = toolCalls.get(event.index) ?? {
            index: event.index,
            id: toolCallId(event.index, ''),
            name: 'tool',
            arguments: '',
          };
          const toolCall = { ...existing, arguments: existing.arguments + event.argumentsDelta };
          toolCalls.set(event.index, toolCall);
          if (event.argumentsDelta.length > 0) lastWritten = event.index;
          if (toolCall.custom) {
            // The seller writes the input as a JSON string; the client gets its text as far as it has arrived whole.
            let decode = customInputDecoders.get(event.index);
            if (!decode) {
              decode = createCustomToolInputDecoder();
              customInputDecoders.set(event.index, decode);
            }
            const delta = decode(event.argumentsDelta);
            if (delta.length > 0) {
              customInputsSent.set(event.index, (customInputsSent.get(event.index) ?? '') + delta);
              pushEvent(emitted, 'response.custom_tool_call_input.delta', {
                output_index: getToolOutputIndex(event.index),
                item_id: toolItemId(toolCall.index),
                delta,
              });
            }
            continue;
          }
          pushEvent(emitted, 'response.function_call_arguments.delta', {
            output_index: getToolOutputIndex(event.index),
            item_id: toolItemId(event.index),
            call_id: toolCall.id,
            delta: event.argumentsDelta,
          });
          continue;
        }

        if (event.type === 'response_done') {
          ensureResponseCreated(emitted, null);
          responseEnded = true;
          // A reply cut at its output limit, or by a content filter, ends as a Responses seller ends one:
          // `response.incomplete` with the reason, never as a completed answer.
          const terminal = responsesTerminalStatus(event.finishReason);
          // The finished message and tool calls, built once for their `.done` events and the final response.
          const finished = answerItems(terminal);
          closeReasoning(emitted);
          for (const { index, item, call } of finished) {
            if (item.type === 'message') {
              for (const [contentIndex, part] of item.content.entries()) {
                const at = { output_index: index, item_id: item.id, content_index: contentIndex };
                if (part.type === 'refusal') {
                  pushEvent(emitted, 'response.refusal.done', { ...at, refusal: part.refusal });
                } else {
                  pushEvent(emitted, 'response.output_text.done', { ...at, text: part.text, logprobs: part.logprobs ?? [] });
                }
                pushEvent(emitted, 'response.content_part.done', { ...at, part });
              }
              pushEvent(emitted, 'response.output_item.done', { output_index: index, item });
              continue;
            }
            if (item.type === 'custom_tool_call') {
              // What the streamed deltas did not carry yet: the rest of a whole input.
              const already = (call !== undefined ? customInputsSent.get(call) : undefined) ?? '';
              if (item.input.length > already.length && item.input.startsWith(already)) {
                pushEvent(emitted, 'response.custom_tool_call_input.delta', { output_index: index, item_id: item.id, delta: item.input.slice(already.length) });
              }
              pushEvent(emitted, 'response.custom_tool_call_input.done', { output_index: index, item_id: item.id, input: item.input });
              pushEvent(emitted, 'response.output_item.done', { output_index: index, item });
              continue;
            }
            pushEvent(emitted, 'response.function_call_arguments.done', {
              output_index: index,
              item_id: item.id,
              call_id: item.call_id,
              name: item.name,
              arguments: item.arguments,
            });
            pushEvent(emitted, 'response.output_item.done', { output_index: index, item });
          }

          pushEvent(emitted, `response.${terminal.status}`, {
            response: {
              id: getResponseId(),
              object: 'response',
              model: responseModel,
              ...terminal,
              error: null,
              created_at: createdAt,
        ...responsesEchoFields(options.responseEcho),
              output: [
                ...(reasoning === 'none' ? [] : [getReasoningItem()]),
                ...finished.map(({ item }) => item),
              ],
              output_text: textBuffer,
              ...(event.endTurn !== undefined ? { end_turn: event.endTurn } : {}),
              usage: openAIResponsesUsage(event.usage),
            },
          });
          emitted.push({ data: '[DONE]' });
          continue;
        }

        if (event.type === 'response_error') {
          ensureResponseCreated(emitted, null);
          responseEnded = true;
          // No `.done` events: the partial items never finished, and the client has their deltas.
          pushEvent(emitted, 'response.failed', {
            response: {
              id: getResponseId(),
              object: 'response',
              model: responseModel,
              status: 'failed',
              incomplete_details: null,
              created_at: createdAt,
        ...responsesEchoFields(options.responseEcho),
              error: { code: RESPONSES_ERROR_CODES.get(event.code ?? '') ?? 'server_error', message: event.message },
              output: [],
              output_text: '',
              // No usage: a Response may leave it out, but never sends it null.
            },
          });
        }
      }

      if (emitted.length > 0) {
        return [{ requestId: chunk.requestId, data: encodeSseEvents(emitted), done: chunk.done }];
      }
      if (chunk.done) {
        return [{ requestId: chunk.requestId, data: new Uint8Array(0), done: true }];
      }
      return [];
    },
    // `response.in_progress`: a Responses event that carries no output, which the openai SDK, Codex and pi-ai
    // read without changing the answer. A comment line would not do: SSE parsers drop comments, so a client's
    // idle timer never sees them.
    keepAlive() {
      if (!responseCreated || responseEnded) return null;
      const emitted: Array<{ event?: string; data: unknown | string }> = [];
      pushEvent(emitted, 'response.in_progress', {
        response: {
          id: getResponseId(),
          object: 'response',
          model: responseModel,
          status: 'in_progress',
          incomplete_details: null,
          error: null,
          created_at: createdAt,
        ...responsesEchoFields(options.responseEcho),
          output: [],
          output_text: '',
        },
      });
      return encodeSseEvents(emitted);
    },
  };
}

/** A canonical failure from what the stream reported: the relay's plain text, or a vendor's JSON error. */
function responseError(failure: unknown): CanonicalStreamEvent {
  return { type: 'response_error', ...answerFailure(failure) };
}

function namespaceOf(call: { namespace?: string }): { namespace?: string } {
  return call.namespace ? { namespace: call.namespace } : {};
}

function responseToolCallId(value: unknown, index: number): string {
  const id = typeof value === 'string' && value.length > 0 ? value : `call_${index + 1}`;
  return id.startsWith('fc_') ? id.slice(3) : id;
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

/** Whether a usage reported any input, fresh or cached (a cache hit can come with a zero prompt count). */
function reportsInput(usage: ReportedUsage): boolean {
  return usage.inputTokens > 0 || usage.cachedInputTokens > 0;
}

/** The usage fields an event actually reported; absent or null fields are left out so they don't overwrite earlier ones. */
function usageFields(value: unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries(objectValue(value)).filter(([, field]) => field !== undefined && field !== null));
}

function mergeUsage(previous: ReportedUsage, next: ReportedUsage): ReportedUsage {
  // The input counts are one split: take them together from whichever event
  // reported input, so a stale cached or fresh count can't outlive its total.
  const input = reportsInput(next) ? next : previous;
  // The output count and its reasoning breakdown are one report too: a breakdown from an earlier
  // event does not outlive a newer output total that came without one. A report that itemises
  // reasoning is a report on the output even when both are 0.
  const output = next.outputTokens > 0 || next.reasoningTokens !== undefined ? next : previous;
  return {
    inputTokens: input.inputTokens,
    outputTokens: output.outputTokens,
    freshInputTokens: input.freshInputTokens,
    cachedInputTokens: input.cachedInputTokens,
    ...(input.cacheWriteTokens !== undefined ? { cacheWriteTokens: input.cacheWriteTokens } : {}),
    ...(output.reasoningTokens !== undefined ? { reasoningTokens: output.reasoningTokens } : {}),
  };
}

function sortedToolCalls(toolCalls: Map<number, CanonicalStreamToolCall>): CanonicalStreamToolCall[] {
  return [...toolCalls.values()].sort((a, b) => a.index - b.index);
}

/** An id for a stream with none of its own, from its request's id, which no other stream has. */
function fallbackAnthropicId(requestId: string): string {
  return `msg_${safeId(requestId) || 'stream'}`;
}

function fallbackResponsesId(requestId: string): string {
  return `resp_${safeId(requestId) || 'stream'}`;
}

/** An id as every API takes one: letters, digits, `_` and `-`. */
function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_');
}
