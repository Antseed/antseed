import { namespacedToolFor, type NamespacedToolNames } from './canonical.js';
import { createLeadingThinkMarkupFilter, type LeadingThinkMarkupFilter, type ThinkMarkupPiece } from './think-markup.js';
import type { SerializedHttpResponseChunk, ServiceApiProtocol } from './types.js';
import {
  adapterThinkingSignature,
  anthropicStopReasonToCanonical,
  createChatStreamParser,
  encodeSseEvents,
  extractErrorMessage,
  extractReportedUsage,
  hasReasoningText,
  isSseFailure,
  openAIResponsesReasoningItem,
  makeStreamingStartResponse,
  mapFinishReasonToAnthropicStopReason,
  openAIChatFinishReason,
  openAIResponsesEnding,
  openAIResponsesFunctionCallId,
  openAIResponsesItemStatus,
  openAIResponsesMessageId,
  openAIResponsesStopReason,
  openAIResponsesUsage,
  parseJsonSafe,
  parseSseBlock,
  SseBlockScanner,
  type StreamingResponseAdapter,
  type StreamingResponseOutcome,
  endedWithoutAnswer,
  NO_ANSWER_ERROR,
  reasoningUsageFields,
  finishReasonWithCutToolCall,
  responsesEndTurn,
  textFromResponsesContent,
  toolArgumentsWhole,
  type ReportedUsage,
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
}

interface CanonicalStreamToolCall {
  index: number;
  id: string;
  name: string;
  arguments: string;
  /** The Responses namespace of the client's tool, whose own name `name` then is. */
  namespace?: string;
}

type CanonicalStreamEvent =
  | { type: 'response_start'; id: string; model: string; usage: ReportedUsage }
  // The source opened a text item, which may stay empty.
  | { type: 'text_start' }
  | { type: 'text_delta'; delta: string }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string }
  | { type: 'tool_call_delta'; index: number; argumentsDelta: string }
  // The source explicitly closed a tool call block (e.g. Anthropic `content_block_stop`).
  | { type: 'tool_call_done'; index: number }
  | {
    type: 'response_done';
    id: string;
    model: string;
    finishReason: string | null;
    incomplete?: boolean;
    endTurn?: boolean;
    /** True when `length` was inferred from truncated tool arguments rather than reported explicitly by the seller. */
    inferredCut?: boolean;
    usage: ReportedUsage;
    toolCalls: CanonicalStreamToolCall[];
  }
  // The stream failed before the answer finished. `code` is the upstream's error code or type, if it names one.
  | { type: 'response_error'; message: string; code: string | null };

type CanonicalStreamNormalizer = (options: StreamTransformInternals) => ProtocolStreamNormalizer;
type CanonicalStreamRenderer = (options: StreamTransformInternals) => ProtocolStreamRenderer;

interface StreamTransformInternals {
  fallbackModel: string | null;
  includeReasoning: boolean;
  /** The request's flattened namespace functions: a Responses client gets a call to one under its own name and namespace. */
  namespacedTools: NamespacedToolNames;
}

interface ProtocolStreamNormalizer {
  feed(chunk: SerializedHttpResponseChunk): CanonicalStreamEvent[];
}

interface ProtocolStreamRenderer {
  render(
    events: CanonicalStreamEvent[],
    chunk: SerializedHttpResponseChunk,
    outcome: StreamingResponseOutcome | null,
  ): SerializedHttpResponseChunk[];
  /** See `StreamingResponseAdapter.keepAlive`. `streamRequestId` is set once 2xx SSE headers were flushed. */
  keepAlive?(streamRequestId?: string | null): Uint8Array | null;
}

const ZERO_USAGE: ReportedUsage = { inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0 };

const STREAM_CUT_OFF: CanonicalStreamEvent = {
  type: 'response_error',
  message: 'The upstream ended the stream before the response finished',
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

  const isChatSource = options.from === 'openai-chat-completions';
  const internals: StreamTransformInternals = {
    fallbackModel: options.fallbackModel ?? null,
    includeReasoning: options.includeReasoning === true,
    namespacedTools: options.namespacedTools ?? {},
  };
  const normalizer = createNormalizer(internals);
  const renderer = createRenderer(internals);
  // Only a Chat Completions server leaks think markup into the answer; other sellers' text is the answer.
  const thinkMarkup = isChatSource ? createLeadingThinkMarkupFilter() : null;
  // A stream ends exactly once, and says how. Normalizers report what the source said: the first ending
  // stands, nothing after it reaches the client, and a source that stopped without one was cut off.
  let ending: StreamingResponseOutcome | null = null;
  let sawText = false;
  let sawToolCall = false;
  const adaptChunk = (chunk: SerializedHttpResponseChunk): SerializedHttpResponseChunk[] => {
    // Once ended, the source is no longer read; the renderer still gets the final chunk.
    if (ending !== null) return renderer.render([], chunk, ending);
    const fed = normalizer.feed(chunk);
    const transformed = withCutToolCall(
      thinkMarkup ? withoutLeadingThinkMarkup(fed, thinkMarkup) : fed,
      options.maxOutputTokens,
      !isChatSource,
    );
    const events: CanonicalStreamEvent[] = [];
    for (const event of transformed) {
      if (ending !== null) break;
      events.push(event);
      if (event.type === 'text_delta' && event.delta.trim().length > 0) {
        sawText = true;
      } else if (event.type === 'tool_call_start' || event.type === 'tool_call_delta') {
        sawToolCall = true;
      } else if (event.type === 'response_done') {
        if (event.incomplete || openAIResponsesEnding(event.finishReason).status === 'incomplete') {
          ending = 'incomplete';
        } else if (endedWithoutAnswer(sawText, sawToolCall, event.finishReason)) {
          ending = 'no_answer';
        } else {
          ending = 'completed';
        }
      } else if (event.type === 'response_error') {
        ending = 'error';
      }
    }
    if (chunk.done && ending === null) {
      ending = 'cut_off';
      events.push(STREAM_CUT_OFF);
    }
    return renderer.render(events, chunk, ending);
  };

  let sseStartedRequestId: string | null = null;
  const renderKeepAlive = renderer.keepAlive;
  return {
    adaptStart(response) {
      const start = makeStreamingStartResponse(response);
      if (start.statusCode >= 200 && start.statusCode < 300) {
        sseStartedRequestId = response.requestId;
      }
      // A seller may send the stream's first events in its opening frame: they are part of the answer.
      if (response.body.length === 0) return start;
      const [part] = adaptChunk({ requestId: response.requestId, data: response.body, done: false });
      return part ? { ...start, body: part.data } : start;
    },
    adaptChunk,
    outcome: () => ending,
    ...(renderKeepAlive ? { keepAlive: () => (ending !== null ? null : renderKeepAlive(sseStartedRequestId)) } : {}),
  };
}

/** The end of an answer, reported as cut by the cap when its seller called a tool call the cap cut finished (see `finishReasonWithCutToolCall`). */
function withCutToolCall(
  events: CanonicalStreamEvent[],
  maxOutputTokens: number | null | undefined,
  allowEmpty = false,
): CanonicalStreamEvent[] {
  let out: CanonicalStreamEvent[] | null = null;
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (event.type !== 'response_done') continue;
    const finishReason = finishReasonWithCutToolCall(
      event.finishReason,
      event.toolCalls.map((call) => call.arguments),
      event.usage.outputTokens,
      maxOutputTokens,
      allowEmpty,
    );
    if (finishReason === event.finishReason) continue;
    const updated = (out ??= events.slice());
    updated[i] = { ...event, finishReason, inferredCut: true, ...(event.endTurn !== undefined ? { endTurn: responsesEndTurn(event.toolCalls.length, finishReason) } : {}) };
  }
  return out ?? events;
}

/**
 * The answer's text events with any think markup a seller leaked at its start taken out: a leading block's
 * text becomes reasoning. Text held back while its start could still be a tag is released before a tool call
 * or the end, whichever comes first, so it keeps its place in the answer.
 */
function withoutLeadingThinkMarkup(events: CanonicalStreamEvent[], filter: LeadingThinkMarkupFilter): CanonicalStreamEvent[] {
  const out: CanonicalStreamEvent[] = [];
  const pushPieces = (pieces: ThinkMarkupPiece[]): void => {
    for (const piece of pieces) {
      out.push(piece.kind === 'text' ? { type: 'text_delta', delta: piece.text } : { type: 'reasoning_delta', delta: piece.text });
    }
  };
  for (const event of events) {
    if (event.type === 'text_delta') {
      pushPieces(filter.push(event.delta));
      continue;
    }
    // Held text goes out before a tool call, where the seller sent it: after the call, a Messages client would
    // get a second block at index 0 and a Responses client the items out of order.
    if (event.type === 'tool_call_start') pushPieces(filter.release());
    if (event.type === 'response_done') pushPieces(filter.end(responsesEndTurn(event.toolCalls.length, event.finishReason)));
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
    // a seller may pause after it, and the client's stream must be open for keep-alives to reach it.
    onChoice() {
      emitStart(parser.getId(), parser.getModel());
    },
    onText(delta) {
      emitStart(parser.getId(), parser.getModel());
      emitted.push({ type: 'text_delta', delta });
    },
    onReasoning(delta) {
      emitStart(parser.getId(), parser.getModel());
      emitted.push({ type: 'reasoning_delta', delta });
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
  const sseBlocks = new SseBlockScanner();
  let responseId = '';
  let responseModel = options.fallbackModel ?? 'unknown';
  let usage: ReportedUsage = ZERO_USAGE;
  // Raw Messages usage fields seen so far. message_delta may repeat some fields and omit others,
  // so fields it leaves out keep their message_start values instead of reading as zero.
  let rawUsage: Record<string, unknown> = {};
  let finishReason: string | null = null;
  let responseStarted = false;
  const toolBlockIndexes = new Map<number, number>();
  const toolCalls = new Map<number, CanonicalStreamToolCall>();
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
      const text = decoder.decode(chunk.data, { stream: !chunk.done });

      for (const block of sseBlocks.push(text)) {
        const event = parseSseBlock(block);
        if (!event) continue;
        if (event.data === '[DONE]') continue;
        const parsed = parseJsonSafe(event.data);
        if (isSseFailure(event, parsed)) {
          // The stop reason comes after the last content: a failure past it can't undo a whole answer.
          if (finishReason === null) emitted.push(responseError(parsed));
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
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
          if (finishReason !== null) continue;
          const block = data.content_block && typeof data.content_block === 'object'
            ? data.content_block as Record<string, unknown>
            : {};
          if (block.type === 'text') {
            emitStart(emitted);
            emitted.push({ type: 'text_start' });
          }
          if (block.type === 'thinking') newThinkingBlock = thoughtsSent;
          if (block.type === 'tool_use') {
            emitStart(emitted);
            const blockIndex = typeof data.index === 'number' ? data.index : 0;
            const index = toolIndexForBlock(blockIndex);
            const id = typeof block.id === 'string' ? block.id : `call_${index + 1}`;
            const name = typeof block.name === 'string' ? block.name : 'tool';
            toolCalls.set(index, { index, id, name, arguments: '' });
            emitted.push({ type: 'tool_call_start', index, id, name });
          }
          continue;
        }

        if (type === 'content_block_delta') {
          if (finishReason !== null) continue;
          const delta = data.delta && typeof data.delta === 'object'
            ? data.delta as Record<string, unknown>
            : {};
          if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            emitStart(emitted);
            if (delta.thinking.length > 0) {
              emitted.push({ type: 'reasoning_delta', delta: newThinkingBlock ? `\n${delta.thinking}` : delta.thinking });
              thoughtsSent = true;
              newThinkingBlock = false;
            }
            continue;
          }
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            emitStart(emitted);
            emitted.push({ type: 'text_delta', delta: delta.text });
            continue;
          }
          if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            emitStart(emitted);
            const blockIndex = typeof data.index === 'number' ? data.index : 0;
            const index = toolIndexForBlock(blockIndex);
            const existing = toolCalls.get(index) ?? { index, id: `call_${index + 1}`, name: 'tool', arguments: '' };
            toolCalls.set(index, { ...existing, arguments: existing.arguments + delta.partial_json });
            emitted.push({ type: 'tool_call_delta', index, argumentsDelta: delta.partial_json });
          }
          continue;
        }

        if (type === 'content_block_stop') {
          if (finishReason !== null) continue;
          const blockIndex = typeof data.index === 'number' ? data.index : 0;
          const index = toolBlockIndexes.get(blockIndex);
          if (index !== undefined) emitted.push({ type: 'tool_call_done', index });
          continue;
        }

        if (type === 'message_delta') {
          const delta = data.delta && typeof data.delta === 'object'
            ? data.delta as Record<string, unknown>
            : {};
          // A stream may send more than one message_delta. The first stop reason stands; later ones only update usage.
          if (finishReason === null) {
            finishReason = anthropicStopReasonToCanonical(delta.stop_reason);
          }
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
          emitted.push(responseDone());
        }
      }

      // A stream cut after its stop reason lost only the closing frame.
      if (chunk.done && finishReason !== null) {
        emitStart(emitted);
        emitted.push(responseDone());
      }

      return emitted;
    },
  };
}

function createResponsesStreamNormalizer(options: StreamTransformInternals): ProtocolStreamNormalizer {
  const decoder = new TextDecoder();
  const sseBlocks = new SseBlockScanner();
  let responseId = '';
  let responseModel = options.fallbackModel ?? 'unknown';
  let usage: ReportedUsage = ZERO_USAGE;
  let responseStarted = false;
  let streamedText = false;
  let streamedWhitespacePrefix = '';
  const doneItems = new Map<number, Record<string, unknown>>();
  const toolOutputIndexes = new Map<number, number>();
  const toolCalls = new Map<number, CanonicalStreamToolCall>();

  const toolIndexForOutput = (outputIndex: number): number => {
    const existing = toolOutputIndexes.get(outputIndex);
    if (existing !== undefined) return existing;
    const next = toolOutputIndexes.size;
    toolOutputIndexes.set(outputIndex, next);
    return next;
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

  return {
    feed(chunk) {
      const emitted: CanonicalStreamEvent[] = [];
      const text = decoder.decode(chunk.data, { stream: !chunk.done });

      for (const block of sseBlocks.push(text)) {
        const event = parseSseBlock(block);
        if (!event) continue;
        if (event.data === '[DONE]') continue;
        const parsed = parseJsonSafe(event.data);
        if (isSseFailure(event, parsed)) {
          emitted.push(responseError(parsed));
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          if (event.event === 'response.failed') emitted.push(responseError(parsed));
          continue;
        }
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

        if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
          emitStart(emitted);
          if (typeof data.delta === 'string') {
            if (data.delta.trim().length > 0) streamedText = true;
            else if (!streamedText) streamedWhitespacePrefix += data.delta;
            emitted.push({ type: 'text_delta', delta: data.delta });
          }
          continue;
        }

        if (type === 'response.output_item.added') {
          const item = objectValue(data.item);
          if (item.type === 'message') {
            emitStart(emitted);
            emitted.push({ type: 'text_start' });
          }
          if (item.type === 'function_call') {
            emitStart(emitted);
            const outputIndex = typeof data.output_index === 'number' ? data.output_index : 0;
            const index = toolIndexForOutput(outputIndex);
            const id = responseToolCallId(item.call_id ?? item.id, index);
            const name = typeof item.name === 'string' ? item.name : 'tool';
            toolCalls.set(index, { index, id, name, arguments: '' });
            emitted.push({ type: 'tool_call_start', index, id, name });
          }
          continue;
        }

        if (type === 'response.function_call_arguments.delta') {
          emitStart(emitted);
          const outputIndex = typeof data.output_index === 'number' ? data.output_index : 0;
          const index = toolIndexForOutput(outputIndex);
          const argumentsDelta = typeof data.delta === 'string' ? data.delta : '';
          const existing = toolCalls.get(index) ?? { index, id: `call_${index + 1}`, name: 'tool', arguments: '' };
          toolCalls.set(index, { ...existing, arguments: existing.arguments + argumentsDelta });
          if (argumentsDelta.length > 0) emitted.push({ type: 'tool_call_delta', index, argumentsDelta });
          continue;
        }

        if (type === 'response.output_item.done') {
          const item = objectValue(data.item);
          if (item.type === 'message' || item.type === 'function_call') {
            const outputIndex = typeof data.output_index === 'number' ? data.output_index : doneItems.size;
            doneItems.set(outputIndex, item);
          }
          continue;
        }

        if (type === 'response.failed') {
          emitted.push(responseError(objectValue(data.response)));
          continue;
        }

        if (type === 'response.completed' || type === 'response.incomplete') {
          const response = objectValue(data.response);
          if (typeof response.id === 'string') responseId = response.id;
          if (typeof response.model === 'string') responseModel = response.model;
          usage = mergeUsage(usage, extractReportedUsage({ usage: response.usage }, 'openai-responses'));
          const terminalOutput = Array.isArray(response.output) && response.output.length > 0
            ? response.output
            : [...doneItems.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item);
          emitStart(emitted);
          if (!streamedText) {
            const terminalText = extractCompletedResponseText({ ...response, output: terminalOutput });
            if (terminalText.trim().length > 0) {
              const remainder = streamedWhitespacePrefix.length > 0 && terminalText.startsWith(streamedWhitespacePrefix)
                ? terminalText.slice(streamedWhitespacePrefix.length)
                : terminalText;
              streamedText = true;
              emitted.push({ type: 'text_delta', delta: remainder });
            }
          }
          emitCompletedResponseOutput(terminalOutput, toolCalls, toolOutputIndexes, emitted);
          const terminalResponse = type === 'response.incomplete'
            ? { ...response, status: 'incomplete' }
            : response;
          emitted.push({
            type: 'response_done',
            id: responseId,
            model: responseModel,
            finishReason: openAIResponsesStopReason(terminalResponse, toolCalls.size > 0),
            ...(terminalResponse.status === 'incomplete' ? { incomplete: true } : {}),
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
  const fallbackId = `chatcmpl-${createdTimestamp}`;
  let responseId = '';
  let responseModel = options.fallbackModel ?? 'unknown';

  const renderChunk = (
    delta: Record<string, unknown>,
    finishReason?: string | null,
    usage?: Record<string, unknown>,
  ): string => {
    const body: Record<string, unknown> = {
      id: responseId || fallbackId,
      object: 'chat.completion.chunk',
      model: responseModel,
      created: createdTimestamp,
      choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
    };
    if (usage) body.usage = usage;
    return `data: ${JSON.stringify(body)}\n\n`;
  };

  return {
    render(events, chunk) {
      const chunks: string[] = [];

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
          chunks.push(renderChunk({ content: event.delta }));
          continue;
        }

        if (event.type === 'tool_call_start') {
          chunks.push(renderChunk({
            tool_calls: [{
              index: event.index,
              id: event.id || `call_${event.index + 1}`,
              type: 'function',
              function: { name: event.name || 'tool', arguments: '' },
            }],
          }));
          continue;
        }

        if (event.type === 'tool_call_delta') {
          chunks.push(renderChunk({
            tool_calls: [{ index: event.index, function: { arguments: event.argumentsDelta } }],
          }));
          continue;
        }

        if (event.type === 'response_done') {
          chunks.push(renderChunk({}, openAIChatFinishReason(event.finishReason, event.incomplete === true), openAIChatUsage(event.usage)));
          chunks.push('data: [DONE]\n\n');
          continue;
        }

        if (event.type === 'response_error') {
          // Chat Completions has no error event. The OpenAI SDKs raise on a data line with
          // an `error`; a stream that only stopped looks finished to them.
          chunks.push(`data: ${JSON.stringify({ error: { message: event.message, type: event.code ?? 'api_error' } })}\n\n`);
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

function createAnthropicStreamRenderer(options: StreamTransformInternals): ProtocolStreamRenderer {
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
  // arguments are whole JSON, then streams. Calls that arrive one after
  // another stream as they come.
  let openToolArguments = '';
  const heldTools = new Map<number, { start: Extract<CanonicalStreamEvent, { type: 'tool_call_start' }>; deltas: string[] }>();
  let responseId = '';
  let responseModel = options.fallbackModel ?? 'unknown';

  const closeThinking = (emitted: Array<{ event?: string; data: unknown | string }>): void => {
    if (thinking !== 'open') return;
    thinking = 'closed';
    // A stream with no id of its own still gets a signature no other block has.
    const answerId = responseId || `${fallbackAnthropicId(options.fallbackModel)}_${Math.random().toString(36).slice(2, 10)}`;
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
          id: responseId || fallbackAnthropicId(options.fallbackModel),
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

  const closeOpenTool = (emitted: Array<{ event?: string; data: unknown | string }>): void => {
    if (openToolIndex === null) return;
    emitted.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: toolBlockIndexes.get(openToolIndex) } });
    openToolIndex = null;
    openToolArguments = '';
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
          id: event.id || `toolu_${event.index + 1}`,
          name: event.name || 'tool',
          input: {},
        },
      },
    });
    openToolIndex = event.index;
    openToolArguments = '';
  };

  /** Streams held calls in order while the open block is done (`all`: every one, at the end of the response). */
  const releaseHeldTools = (emitted: Array<{ event?: string; data: unknown | string }>, all: boolean): void => {
    while (heldTools.size > 0 && (all || openToolIndex === null || toolArgumentsWhole(openToolArguments))) {
      const [index, held] = heldTools.entries().next().value!;
      heldTools.delete(index);
      closeOpenTool(emitted);
      openTool(emitted, held.start);
      for (const delta of held.deltas) {
        emitToolDelta(emitted, index, delta);
        openToolArguments += delta;
      }
    }
  };

  return {
    render(events, chunk) {
      const emitted: Array<{ event?: string; data: unknown | string }> = [];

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

        if (event.type === 'text_delta') {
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
          continue;
        }

        if (event.type === 'tool_call_start') {
          startMessage(emitted, null);
          closeThinking(emitted);
          closeText(emitted);
          if (openToolIndex === event.index || heldTools.has(event.index)) continue;
          if (openToolIndex !== null && (heldTools.size > 0 || !toolArgumentsWhole(openToolArguments))) {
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
          emitToolDelta(emitted, event.index, event.argumentsDelta);
          if (event.index === openToolIndex) {
            openToolArguments += event.argumentsDelta;
            releaseHeldTools(emitted, false);
          }
          continue;
        }

        if (event.type === 'response_done') {
          startMessage(emitted, null);
          closeThinking(emitted);
          releaseHeldTools(emitted, true);
          closeOpenTool(emitted);
          closeText(emitted);
          emitted.push({
            event: 'message_delta',
            data: {
              type: 'message_delta',
              delta: { stop_reason: mapFinishReasonToAnthropicStopReason(event.finishReason), stop_sequence: null },
              // Cumulative usage, as Anthropic's message_delta allows. Input
              // counts are left out when the upstream reported none, so a
              // client keeps the message_start value instead of a made-up zero.
              // When they are reported, cache reads are written even at 0, so
              // a cache count message_start showed can't outlive the final split.
              usage: reportsInput(event.usage)
                ? { ...anthropicUsage(event.usage), cache_read_input_tokens: event.usage.cachedInputTokens }
                : { output_tokens: event.usage.outputTokens, ...reasoningUsageFields(event.usage, 'anthropic-messages') },
            },
          });
          emitted.push({ event: 'message_stop', data: { type: 'message_stop' } });
          messageStopped = true;
          continue;
        }

        if (event.type === 'response_error') {
          messageStopped = true;
          emitted.push({ event: 'error', data: { type: 'error', error: { type: 'api_error', message: event.message } } });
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
    // Anthropic's own keep-alive, which its API sends during a stream (even before message_start) and its SDKs skip.
    keepAlive(streamRequestId = null) {
      if ((!messageStarted && streamRequestId === null) || messageStopped) return null;
      return encodeSseEvents([{ event: 'ping', data: { type: 'ping' } }]);
    },
  };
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
  let outputStarted = false;
  let textBuffer = '';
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
  const closedToolCalls = new Set<number>();
  // The item the answer opened or wrote to last, its text or a tool call's index: where a cut at a limit fell.
  let lastWritten: 'text' | number | null = null;
  // Each output item takes the next output_index when it first appears, whatever the order: reasoning,
  // the message and each tool call. A tool call can start before the text.
  let nextOutputIndex = 0;
  let messageOutputIndex: number | null = null;
  const toolOutputIndexes = new Map<number, number>();

  const pushEvent = (
    emitted: Array<{ event?: string; data: unknown | string }>,
    event: string,
    data: Record<string, unknown>,
  ): void => {
    emitted.push({ event, data: { type: event, sequence_number: sequenceNumber++, ...data } });
  };

  const getResponseId = (): string => responseId || fallbackResponsesId(options.fallbackModel);
  const getMessageId = (): string => openAIResponsesMessageId(getResponseId());
  const getMessageOutputIndex = (): number => (messageOutputIndex ??= nextOutputIndex++);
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
  // The finished message and tool calls, in output_index order, each with its status for how the answer ended.
  type ItemStatus = 'completed' | 'incomplete';
  type AnswerItem =
    | { type: 'message'; id: string; role: 'assistant'; status: ItemStatus; content: Array<{ type: 'output_text'; text: string; annotations: unknown[] }>; phase?: 'commentary' }
    | { type: 'function_call'; id: string; call_id: string; name: string; namespace?: string; arguments: string; status: ItemStatus };
  const answerItems = (
    ending: ReturnType<typeof openAIResponsesEnding>,
    inferredCut = false,
  ): Array<{ index: number; item: AnswerItem }> => {
    const phase = toolCalls.size > 0 ? { phase: 'commentary' as const } : {};
    const items: Array<{ index: number; item: AnswerItem }> = [];
    if (outputStarted) {
      items.push({
        index: getMessageOutputIndex(),
        item: { type: 'message', id: getMessageId(), role: 'assistant', status: openAIResponsesItemStatus(ending, !inferredCut && lastWritten === 'text'), content: [{ type: 'output_text', text: textBuffer, annotations: [] }], ...phase },
      });
    }
    for (const toolCall of sortedToolCalls(toolCalls)) {
      items.push({
        index: getToolOutputIndex(toolCall.index),
        item: {
          type: 'function_call',
          id: openAIResponsesFunctionCallId(toolCall.id),
          call_id: toolCall.id,
          name: toolCall.name,
          ...namespaceOf(toolCall),
          arguments: toolCall.arguments,
          status: openAIResponsesItemStatus(ending, !inferredCut && toolCall.index === lastWritten, toolCall.arguments, closedToolCalls.has(toolCall.index)),
        },
      });
    }
    return items.sort((a, b) => a.index - b.index);
  };

  const inProgressResponse = (): Record<string, unknown> => ({
    id: getResponseId(),
    object: 'response',
    model: responseModel,
    status: 'in_progress',
    created_at: createdAt,
    output: [],
    output_text: '',
  });

  const ensureResponseCreated = (
    emitted: Array<{ event?: string; data: unknown | string }>,
    event: Extract<CanonicalStreamEvent, { type: 'response_start' }> | null,
    fallbackId?: string,
  ): void => {
    // Once response.created has been emitted (e.g. by a pre-event keep-alive), lock id and model so later
    // seller frames cannot introduce a conflicting response ID mid-stream.
    if (responseCreated) return;
    if (event) {
      if (event.id.length > 0) responseId = event.id;
      if (event.model.length > 0) responseModel = event.model;
    }
    if (!responseId) responseId = fallbackId ? `resp_${fallbackId}` : fallbackResponsesId(options.fallbackModel);
    responseCreated = true;
    pushEvent(emitted, 'response.created', {
      response: {
        ...inProgressResponse(),
        usage: openAIResponsesUsage(event?.usage ?? ZERO_USAGE),
      },
    });
  };

  // A failed response lists no output: the client retries it whole.
  const pushFailed = (
    emitted: Array<{ event?: string; data: unknown | string }>,
    error: { code: string; message: string },
    usage: ReturnType<typeof openAIResponsesUsage> | null,
  ): void => {
    pushEvent(emitted, 'response.failed', {
      response: {
        id: getResponseId(),
        object: 'response',
        model: responseModel,
        status: 'failed',
        created_at: createdAt,
        error,
        output: [],
        output_text: '',
        usage,
      },
    });
  };

  const ensureTextOutputStarted = (emitted: Array<{ event?: string; data: unknown | string }>): void => {
    ensureResponseCreated(emitted, null);
    if (outputStarted) return;
    outputStarted = true;
    const msgId = getMessageId();
    pushEvent(emitted, 'response.output_item.added', {
      output_index: getMessageOutputIndex(),
      item: {
        type: 'message',
        id: msgId,
        role: 'assistant',
        status: 'in_progress',
        content: [],
      },
    });
    pushEvent(emitted, 'response.content_part.added', {
      output_index: getMessageOutputIndex(),
      item_id: msgId,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
  };

  return {
    render(events, chunk, outcome) {
      const emitted: Array<{ event?: string; data: unknown | string }> = [];

      for (const event of events) {
        if (event.type === 'response_start') {
          ensureResponseCreated(emitted, event);
          continue;
        }

        if (event.type === 'text_start') {
          lastWritten = 'text';
          continue;
        }

        if (event.type === 'text_delta') {
          // An empty delta opens nothing: an empty text block is no answer.
          if (event.delta.length === 0) continue;
          closeReasoning(emitted);
          ensureTextOutputStarted(emitted);
          textBuffer += event.delta;
          lastWritten = 'text';
          pushEvent(emitted, 'response.output_text.delta', {
            output_index: getMessageOutputIndex(),
            item_id: getMessageId(),
            content_index: 0,
            delta: event.delta,
            logprobs: [],
          });
          continue;
        }

        if (event.type === 'reasoning_delta') {
          if (!options.includeReasoning) continue;
          ensureResponseCreated(emitted, null);
          // Only reasoning before the answer has a place before it in the client's history: once text or
          // a tool call has started, more reasoning is dropped.
          if (reasoning === 'closed' || outputStarted || toolCalls.size > 0) continue;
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
          // A call to a flattened namespace function goes back under the tool's own name and its namespace.
          const origin = namespacedToolFor(options.namespacedTools, event.name);
          const toolCall: CanonicalStreamToolCall = {
            index: event.index,
            id: event.id || `call_${event.index + 1}`,
            name: origin?.name ?? (event.name || 'tool'),
            arguments: '',
            ...(origin ? { namespace: origin.namespace } : {}),
          };
          toolCalls.set(event.index, toolCall);
          closedToolCalls.delete(event.index);
          lastWritten = event.index;
          const itemId = openAIResponsesFunctionCallId(toolCall.id);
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
          const existing = toolCalls.get(event.index) ?? {
            index: event.index,
            id: `call_${event.index + 1}`,
            name: 'tool',
            arguments: '',
          };
          const toolCall = { ...existing, arguments: existing.arguments + event.argumentsDelta };
          toolCalls.set(event.index, toolCall);
          if (event.argumentsDelta.length > 0) lastWritten = event.index;
          pushEvent(emitted, 'response.function_call_arguments.delta', {
            output_index: getToolOutputIndex(event.index),
            item_id: openAIResponsesFunctionCallId(toolCall.id),
            call_id: toolCall.id,
            delta: event.argumentsDelta,
          });
          continue;
        }

        if (event.type === 'tool_call_done') {
          closedToolCalls.add(event.index);
          continue;
        }

        if (event.type === 'response_done') {
          ensureResponseCreated(emitted, null);
          // No answer at all: a `completed` with nothing in it ends an agent's turn as if the model were
          // done, while `failed` lets the client retry, as it does any upstream failure. Items already
          // streamed are left unfinished, as for any failure: the client retries the response whole.
          if (outcome === 'no_answer') {
            pushFailed(emitted, NO_ANSWER_ERROR, openAIResponsesUsage(event.usage));
            continue;
          }
          const ending = openAIResponsesEnding(event.finishReason);
          const items = answerItems(ending, event.inferredCut === true);
          const msgId = getMessageId();
          closeReasoning(emitted);
          // Each finished item, as both its `.done` event and the final response list it.
          for (const { index: outputIndex, item } of items) {
            if (item.type === 'message') {
              pushEvent(emitted, 'response.output_text.done', {
                output_index: outputIndex,
                item_id: msgId,
                content_index: 0,
                text: textBuffer,
                logprobs: [],
              });
              pushEvent(emitted, 'response.content_part.done', {
                output_index: outputIndex,
                item_id: msgId,
                content_index: 0,
                part: { type: 'output_text', text: textBuffer, annotations: [] },
              });
              pushEvent(emitted, 'response.output_item.done', { output_index: outputIndex, item });
              continue;
            }
            pushEvent(emitted, 'response.function_call_arguments.done', {
              output_index: outputIndex,
              item_id: item.id,
              call_id: item.call_id,
              name: item.name,
              arguments: item.arguments,
            });
            pushEvent(emitted, 'response.output_item.done', { output_index: outputIndex, item });
          }

          pushEvent(emitted, `response.${ending.status}`, {
            response: {
              id: getResponseId(),
              object: 'response',
              model: responseModel,
              ...ending,
              created_at: createdAt,
              output: [
                ...(reasoning === 'none' ? [] : [getReasoningItem()]),
                ...items.map(({ item }) => item),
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
          // No `.done` events: the partial items never finished, and the client has their deltas.
          pushFailed(emitted, { code: RESPONSES_ERROR_CODES.get(event.code ?? '') ?? 'server_error', message: event.message }, null);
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
    // read without changing the answer. Once 2xx SSE headers have been flushed, the first heartbeat opens the
    // stream with a locked per-request ID so pauses before the first seller frame still reset client idle timers.
    keepAlive(streamRequestId = null) {
      if (!responseCreated && streamRequestId === null) return null;
      const emitted: Array<{ event?: string; data: unknown | string }> = [];
      if (!responseCreated) ensureResponseCreated(emitted, null, streamRequestId || undefined);
      pushEvent(emitted, 'response.in_progress', { response: inProgressResponse() });
      return encodeSseEvents(emitted);
    },
  };
}

/** A canonical failure from what the stream reported: the relay's plain text, or a vendor's JSON error. */
function responseError(failure: unknown): CanonicalStreamEvent {
  if (failure === null || typeof failure !== 'object') {
    return { type: 'response_error', message: String(failure ?? '') || 'Upstream error', code: null };
  }
  const body = failure as Record<string, unknown>;
  const error = objectValue(body.error);
  const code = [error.code, error.type, body.code].find((value) => typeof value === 'string');
  return { type: 'response_error', message: extractErrorMessage(body), code: typeof code === 'string' ? code : null };
}

function extractCompletedResponseText(response: Record<string, unknown>): string {
  const items = Array.isArray(response.output) ? response.output : [];
  const parts: string[] = [];
  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;
    if (item.type !== 'message') continue;
    const text = textFromResponsesContent(item.content);
    if (text.length > 0) parts.push(text);
  }
  if (parts.length > 0) return parts.join('\n');
  return typeof response.output_text === 'string' ? response.output_text : '';
}

function emitCompletedResponseOutput(
  output: unknown,
  toolCalls: Map<number, CanonicalStreamToolCall>,
  toolOutputIndexes: Map<number, number>,
  emitted: CanonicalStreamEvent[],
): void {
  const items = Array.isArray(output) ? output : [];
  for (const [outputIndex, rawItem] of items.entries()) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;
    if (item.type !== 'function_call') continue;
    const rawId = item.call_id ?? item.id;
    const existingIndex = typeof rawId === 'string' && rawId.length > 0
      ? [...toolCalls.values()].find((call) => call.id === responseToolCallId(rawId, 0))?.index
      : toolOutputIndexes.get(outputIndex);
    const index = existingIndex ?? toolCalls.size;
    const existing = toolCalls.get(index);
    const id = responseToolCallId(rawId, index);
    const name = typeof item.name === 'string' ? item.name : existing?.name ?? 'tool';
    const args = typeof item.arguments === 'string' ? item.arguments : existing?.arguments ?? '';
    toolCalls.set(index, { index, id, name, arguments: args });
    if (!existing) {
      emitted.push({ type: 'tool_call_start', index, id, name });
      if (args.length > 0) emitted.push({ type: 'tool_call_delta', index, argumentsDelta: args });
    } else if (existing.arguments.length === 0 && args.length > 0) {
      emitted.push({ type: 'tool_call_delta', index, argumentsDelta: args });
    }
  }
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
    ...(output.reasoningTokens !== undefined ? { reasoningTokens: output.reasoningTokens } : {}),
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

function sortedToolCalls(toolCalls: Map<number, CanonicalStreamToolCall>): CanonicalStreamToolCall[] {
  return [...toolCalls.values()].sort((a, b) => a.index - b.index);
}

function fallbackAnthropicId(fallbackModel: string | null): string {
  return fallbackModel ? `msg_${fallbackModel}` : 'msg_stream';
}

function fallbackResponsesId(fallbackModel: string | null): string {
  return fallbackModel ? `resp_${fallbackModel}` : 'resp_stream';
}
