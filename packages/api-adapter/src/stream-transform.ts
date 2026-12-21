import type { SerializedHttpResponseChunk, ServiceApiProtocol } from './types.js';
import { normalizeResponseMessagePhase, type CanonicalResponseMessagePhase, type OpenAIResponsesRenderedOutputItem } from './canonical.js';
import {
  adapterThinkingSignature,
  anthropicStopReason,
  anthropicStopReasonToCanonical,
  createChatStreamParser,
  emitResponsesContentDelta,
  emitResponsesContentDone,
  encodeSseEvents,
  extractErrorMessage,
  extractReportedUsage,
  hasReasoningText,
  isSseFailure,
  openAIResponsesReasoningItem,
  makeStreamingStartResponse,
  openAIChatFinishReason,
  openAIResponsesEnding,
  openAIResponsesItemStatus,
  openAIResponsesFunctionCallId,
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
  readResponsesContentPart,
  responsesContentParts,
  responsesEndTurn,
  responsesMessagePart,
  type ReportedUsage,
  type ResponsesContentPart,
} from './utils.js';

export interface ServiceApiStreamTransformOptions {
  from: ServiceApiProtocol;
  to: ServiceApiProtocol;
  fallbackModel?: string | null;
  /** The client takes the model's reasoning (see `includeReasoning` on transformRequest). */
  includeReasoning?: boolean;
  /** The client asked for JSON output (see `structuredOutput` on transformRequest). */
  structuredOutput?: boolean;
  /** Whether the request allows tool calls (see `mayCallTools` on transformRequest). Defaults to `true` when omitted. */
  mayCallTools?: boolean;
}

interface CanonicalStreamToolCall {
  index: number;
  id: string;
  name: string;
  arguments: string;
}

type CanonicalStreamEvent =
  | { type: 'response_start'; id: string; model: string; usage: ReportedUsage }
  // The source opened a text item, which may stay empty.
  | { type: 'text_start' }
  | { type: 'text_delta'; delta: string }
  // The model's refusal, kept out of the text a structured output client parses.
  | { type: 'refusal_delta'; delta: string }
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
    usage: ReportedUsage;
    toolCalls: CanonicalStreamToolCall[];
  }
  // The stream failed before the answer finished. `code` is the upstream's error code or type, if it names one.
  | { type: 'response_error'; message: string; code: string | null };

type AnswerDelta = Extract<CanonicalStreamEvent, { type: 'text_delta' | 'refusal_delta' }>;

type CanonicalStreamNormalizer = (options: StreamTransformInternals) => ProtocolStreamNormalizer;
type CanonicalStreamRenderer = (options: StreamTransformInternals) => ProtocolStreamRenderer;

interface StreamTransformInternals {
  to: ServiceApiProtocol;
  fallbackModel: string | null;
  includeReasoning: boolean;
  structuredOutput: boolean;
  mayCallTools: boolean;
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

  const internals = {
    to: options.to,
    fallbackModel: options.fallbackModel ?? null,
    includeReasoning: options.includeReasoning === true,
    structuredOutput: options.structuredOutput === true,
    mayCallTools: options.mayCallTools !== false,
  };
  const normalizer = createNormalizer(internals);
  const renderer = createRenderer(internals);
  // A stream ends exactly once, and says how. Normalizers report what the source said: the first ending
  // stands, nothing after it reaches the client, and a source that stopped without one was cut off.
  let ending: StreamingResponseOutcome | null = null;
  let sawText = false;
  let sawRefusal = false;
  let sawToolCall = false;
  const adaptChunk = (chunk: SerializedHttpResponseChunk): SerializedHttpResponseChunk[] => {
    // Once ended, the source is no longer read; the renderer still gets the final chunk.
    if (ending !== null) return renderer.render([], chunk, ending);
    const events: CanonicalStreamEvent[] = [];
    for (const event of normalizer.feed(chunk)) {
      if (ending !== null) break;
      events.push(event);
      // A refusal is the model's answer, as text is.
      if (event.type === 'text_delta' || event.type === 'refusal_delta') {
        if (event.delta.trim().length > 0) sawText = true;
        if (event.type === 'refusal_delta' && event.delta.length > 0) sawRefusal = true;
      } else if (event.type === 'tool_call_start' || event.type === 'tool_call_delta') {
        sawToolCall = true;
      } else if (event.type === 'response_done') {
        if (event.incomplete || openAIResponsesEnding(event.finishReason, sawRefusal).status === 'incomplete') {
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

  return {
    adaptStart(response) {
      const start = makeStreamingStartResponse(response);
      // A seller may send the stream's first events in its opening frame: they are part of the answer.
      if (response.body.length === 0) return start;
      const [part] = adaptChunk({ requestId: response.requestId, data: response.body, done: false });
      return part ? { ...start, body: part.data } : start;
    },
    adaptChunk,
    outcome: () => ending,
  };
}

function createChatStreamNormalizer(options: StreamTransformInternals): ProtocolStreamNormalizer {
  const emitted: CanonicalStreamEvent[] = [];
  let responseStarted = false;
  // For a structured Responses client that allows tool calls, hold Chat text and refusal deltas in wire
  // order until we know the turn has no tool calls, so tool-turn commentary never reaches its JSON parser.
  const holdToolText = options.structuredOutput && options.to === 'openai-responses' && options.mayCallTools;
  let held: AnswerDelta[] | null = holdToolText ? [] : null;
  let hasHeldAnswer = false;
  let sawToolCall = false;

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

  const appendAnswer = (answer: AnswerDelta): void => {
    emitStart(parser.getId(), parser.getModel());
    if (held !== null) {
      held.push(answer);
      if (answer.delta.length > 0) hasHeldAnswer = true;
    } else {
      emitted.push(answer);
    }
  };

  const parser = createChatStreamParser({
    onText(delta) {
      if (holdToolText && sawToolCall) return;
      appendAnswer({ type: 'text_delta', delta });
    },
    onRefusal(delta) {
      appendAnswer({ type: 'refusal_delta', delta });
    },
    onReasoning(delta) {
      if (hasHeldAnswer) return;
      emitStart(parser.getId(), parser.getModel());
      emitted.push({ type: 'reasoning_delta', delta });
    },
    onToolCallStart(index, id, name) {
      sawToolCall = true;
      hasHeldAnswer = false;
      emitStart(parser.getId(), parser.getModel());
      if (held !== null) {
        for (const entry of held) {
          if (entry.type === 'refusal_delta') emitted.push(entry);
        }
        held = null;
      }
      emitted.push({ type: 'tool_call_start', index, id, name });
    },
    onToolCallDelta(index, _id, argumentsDelta) {
      emitted.push({ type: 'tool_call_delta', index, argumentsDelta });
    },
    onFinish(info) {
      emitStart(info.id, info.model, info.usage);
      if (held !== null) {
        for (const entry of held) emitted.push(entry);
        held = null;
        hasHeldAnswer = false;
      }
      emitted.push({
        type: 'response_done',
        id: info.id,
        model: info.model,
        finishReason: info.finishReason,
        endTurn: responsesEndTurn(info.toolCalls.length),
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
  // Visible text sent as ordinary text, before any stop reason.
  let sentPlainText = false;
  const toolBlockIndexes = new Map<number, number>();
  const toolCalls = new Map<number, CanonicalStreamToolCall>();
  // Thoughts of a later thinking block start on a new line, as a buffered answer joins them.
  let thoughtsSent = false;
  let newThinkingBlock = false;
  // Messages names a refusal only by its stop reason, after the refused text. For a JSON client the
  // text waits for it, so refusal prose never reaches the answer the client parses.
  let held: { started: boolean; deltas: string[]; hasText: boolean } | null = options.structuredOutput
    ? { started: false, deltas: [], hasText: false }
    : null;

  const releaseText = (emitted: CanonicalStreamEvent[], refused: boolean): void => {
    const pending = held;
    held = null;
    if (!pending) return;
    if (refused) {
      for (const delta of pending.deltas) if (delta.length > 0) emitted.push({ type: 'refusal_delta', delta });
    } else {
      if (pending.started) emitted.push({ type: 'text_start' });
      for (const delta of pending.deltas) emitted.push({ type: 'text_delta', delta });
    }
  };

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
    // A Responses client already holds refused prose as a finished message, as a buffered answer gives it;
    // Chat clients still learn of the refusal from its stop.
    finishReason: finishReason === 'refusal' && options.to === 'openai-responses'
      && !options.structuredOutput && sentPlainText && toolCalls.size === 0
      ? 'stop'
      : finishReason ?? 'stop',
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
            if (options.structuredOutput && toolCalls.size > 0) continue;
            emitStart(emitted);
            if (held) held.started = true;
            else emitted.push({ type: 'text_start' });
          }
          if (block.type === 'thinking') newThinkingBlock = thoughtsSent;
          if (block.type === 'tool_use') {
            emitStart(emitted);
            // Structured OpenAI clients parse text as JSON: drop tool-turn preambles instead of releasing them.
            held = null;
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
            // Thinking after held text would jump ahead of it: dropped, as it is once text is out.
            if (delta.thinking.length > 0 && !held?.hasText) {
              emitted.push({ type: 'reasoning_delta', delta: newThinkingBlock ? `\n${delta.thinking}` : delta.thinking });
              thoughtsSent = true;
              newThinkingBlock = false;
            }
            continue;
          }
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            if (options.structuredOutput && toolCalls.size > 0) continue;
            emitStart(emitted);
            if (held) {
              held.deltas.push(delta.text);
              held.hasText ||= delta.text.length > 0;
            } else {
              sentPlainText ||= delta.text.trim().length > 0;
              emitted.push({ type: 'text_delta', delta: delta.text });
            }
            continue;
          }
          if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            emitStart(emitted);
            held = null;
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
            // A usage-only message_delta names no stop reason: held text waits for one.
            if (finishReason !== null) releaseText(emitted, delta.stop_reason === 'refusal');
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
          // Text no stop reason ever classified may be a refusal: never release it as JSON.
          if (finishReason === null && held?.hasText) {
            emitted.push({
              type: 'response_error',
              message: 'The upstream ended a structured response without a stop reason.',
              code: null,
            });
            continue;
          }
          releaseText(emitted, false);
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
  // What streamed so far of each kind, and its latest run at one position.
  const streamed: Record<AnswerDelta['type'], StreamedAnswer> = {
    text_delta: { sent: '' },
    refusal_delta: { sent: '' },
  };
  // Text and refusals as they went out together, in wire order (only Messages shares one block).
  let sentInOrder = '';
  const doneItems = new Map<number, Record<string, unknown>>();
  const toolOutputIndexes = new Map<number, number>();
  const toolCalls = new Map<number, CanonicalStreamToolCall>();
  const emitAnswerDelta = (answer: AnswerDelta, position: PartPosition, emitted: CanonicalStreamEvent[]): void => {
    const state = streamed[answer.type];
    const run = state.latestRun;
    // One position is one run, even when the item id appears, disappears or changes between its deltas.
    if (run && run.outputIndex === position.outputIndex && run.contentIndex === position.contentIndex) {
      if (!run.itemIdConflict && position.itemId !== undefined) {
        if (run.itemId === undefined) {
          run.itemId = position.itemId;
        } else if (run.itemId !== position.itemId) {
          // Ids that disagree name no item: the run keeps only its position.
          run.itemId = undefined;
          run.itemIdConflict = true;
        }
      }
    } else {
      state.latestRun = { ...position, startOffset: state.sent.length, itemIdConflict: false };
    }
    state.sent += answer.delta;
    if (options.to === 'anthropic-messages') sentInOrder += answer.delta;
    emitted.push(answer);
  };
  const phaseBuffer = options.structuredOutput ? createStructuredPhaseBuffer(emitAnswerDelta) : null;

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
          // An empty delta carries nothing: it neither counts as streamed nor marks a refusal.
          if (typeof data.delta === 'string' && data.delta.length > 0) {
            const answer: AnswerDelta = { type: type === 'response.refusal.delta' ? 'refusal_delta' : 'text_delta', delta: data.delta };
            const position = partPosition(data);
            if (phaseBuffer) phaseBuffer.onAnswer(answer, position, emitted);
            else emitAnswerDelta(answer, position, emitted);
          }
          continue;
        }

        if (type === 'response.output_item.added') {
          const item = objectValue(data.item);
          if (item.type === 'message') {
            emitStart(emitted);
            const outputIndex = typeof data.output_index === 'number' ? data.output_index : undefined;
            const itemId = readResponsesItemId(item.id);
            const phase = phaseBuffer
              ? phaseBuffer.onMessagePhase(
                  outputIndex,
                  itemId,
                  item.phase,
                  emitted,
                  () => emitStart(emitted),
                  () => outputIndex !== undefined && doneItems.has(outputIndex),
                )
              : undefined;
            if (phase === 'leaked') continue;
            if (phase !== 'commentary') emitted.push({ type: 'text_start' });
          }
          if (item.type === 'function_call') {
            emitStart(emitted);
            const outputIndex = typeof data.output_index === 'number' ? data.output_index : 0;
            const index = toolIndexForOutput(outputIndex);
            const id = responseToolCallId(item.call_id ?? item.id, index);
            const name = typeof item.name === 'string' ? item.name : 'tool';
            toolCalls.set(index, { index, id, name, arguments: '' });
            const startEvent: Extract<CanonicalStreamEvent, { type: 'tool_call_start' }> = { type: 'tool_call_start', index, id, name };
            if (phaseBuffer) phaseBuffer.onToolEvent(startEvent, emitted);
            else emitted.push(startEvent);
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
          if (argumentsDelta.length > 0) {
            const deltaEvent: Extract<CanonicalStreamEvent, { type: 'tool_call_delta' }> = { type: 'tool_call_delta', index, argumentsDelta };
            if (phaseBuffer) phaseBuffer.onToolEvent(deltaEvent, emitted);
            else emitted.push(deltaEvent);
          }
          continue;
        }

        if (type === 'response.output_item.done') {
          const item = objectValue(data.item);
          if (item.type === 'message' || item.type === 'function_call') {
            const outputIndex = typeof data.output_index === 'number' ? data.output_index : doneItems.size;
            doneItems.set(outputIndex, item);
            if (phaseBuffer && item.type === 'message') {
              const phase = phaseBuffer.onMessagePhase(
                outputIndex,
                readResponsesItemId(item.id),
                item.phase,
                emitted,
                () => emitStart(emitted),
              );
              if (phase === 'leaked') continue;
            }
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
          // Each item with its output index.
          const terminalOutput: Array<[number, unknown]> = Array.isArray(response.output) && response.output.length > 0
            ? [...response.output.entries()]
            : [...doneItems.entries()].sort((a, b) => a[0] - b[0]);
          emitStart(emitted);
          const omitToolText = options.structuredOutput
            && options.to !== 'anthropic-messages'
            && (toolCalls.size > 0 || terminalOutput.some(([, rawItem]) => objectValue(rawItem).type === 'function_call'));
          const terminalPhase = phaseBuffer
            ? phaseBuffer.flushTerminal(terminalOutput, omitToolText, emitted, () => emitStart(emitted))
            : null;
          if (terminalPhase?.leaked) continue;
          // Text and refusals the stream left out come from the terminal response, in its order.
          const replay = unstreamedAnswerParts(
            completedAnswerParts(
              terminalOutput,
              response.output_text,
              options.structuredOutput,
              terminalPhase?.dropMessageText ?? (() => false),
              terminalPhase?.sawCommentary ?? false,
            ),
            streamed,
            sentInOrder,
            options,
          );
          emitted.push(...replay.deltas);
          // Text missing before a part that already went out cannot be sent in its place: the answer is incomplete.
          if (replay.missingPrefix) {
            emitted.push({ type: 'response_error', message: 'The upstream omitted part of the streamed answer.', code: null });
            continue;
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

/**
 * Buffers untagged Responses text and subsequent tool events in structured-output mode so late-tagged
 * `commentary` never leaks into JSON and late-tagged `final_answer` stays intact.
 */
function createStructuredPhaseBuffer(
  emitAnswerDelta: (answer: AnswerDelta, position: PartPosition, emitted: CanonicalStreamEvent[]) => void,
) {
  type PendingEntry =
    | { kind: 'answer'; answer: AnswerDelta; position: PartPosition }
    | { kind: 'event'; event: Extract<CanonicalStreamEvent, { type: 'tool_call_start' | 'tool_call_delta' }> };

  const phaseByItemId = new Map<string, CanonicalResponseMessagePhase>();
  const phaseByOutputIndex = new Map<number, { phase: CanonicalResponseMessagePhase; itemId?: string }>();
  const pending: PendingEntry[] = [];
  const emittedTextItemIds = new Set<string>();
  const emittedTextByOutputIndex = new Map<number, Set<string | undefined>>();
  let sawCommentary = false;

  const phaseOf = ({ itemId, outputIndex }: PartPosition): CanonicalResponseMessagePhase | undefined => {
    if (itemId !== undefined) {
      const byId = phaseByItemId.get(itemId);
      if (byId !== undefined) return byId;
    }
    if (outputIndex !== undefined) {
      const byIndex = phaseByOutputIndex.get(outputIndex);
      if (byIndex && (itemId === undefined || byIndex.itemId === undefined || byIndex.itemId === itemId)) {
        return byIndex.phase;
      }
    }
    return undefined;
  };

  const recordPhase = (
    outputIndex: number | undefined,
    itemId: string | undefined,
    phase: CanonicalResponseMessagePhase,
  ): void => {
    if (phase === 'commentary') sawCommentary = true;
    if (itemId !== undefined) phaseByItemId.set(itemId, phase);
    if (outputIndex !== undefined) {
      const existing = phaseByOutputIndex.get(outputIndex);
      const id = itemId ?? (existing?.phase === phase ? existing.itemId : undefined);
      phaseByOutputIndex.set(outputIndex, { phase, itemId: id });
    }
  };

  const hasEmittedTextFor = (outputIndex: number | undefined, itemId: string | undefined): boolean => {
    if (itemId !== undefined && emittedTextItemIds.has(itemId)) return true;
    if (outputIndex !== undefined) {
      const ids = emittedTextByOutputIndex.get(outputIndex);
      if (ids && (itemId === undefined ? ids.size > 0 : ids.has(undefined) || ids.has(itemId))) return true;
    }
    return false;
  };

  const emitAnswer = (answer: AnswerDelta, position: PartPosition, emitted: CanonicalStreamEvent[]): void => {
    if (answer.type === 'text_delta') {
      if (position.itemId !== undefined) emittedTextItemIds.add(position.itemId);
      if (position.outputIndex !== undefined) {
        const ids = emittedTextByOutputIndex.get(position.outputIndex);
        if (ids) ids.add(position.itemId);
        else emittedTextByOutputIndex.set(position.outputIndex, new Set([position.itemId]));
      }
    }
    emitAnswerDelta(answer, position, emitted);
  };

  const flush = (emitted: CanonicalStreamEvent[], mode: 'resolved' | 'all' | 'final-only'): void => {
    let index = 0;
    while (index < pending.length) {
      const entry = pending[index];
      if (!entry) break;
      if (entry.kind === 'event') {
        emitted.push(entry.event);
        index++;
        continue;
      }
      const phase = phaseOf(entry.position);
      if (entry.answer.type === 'text_delta' && (phase === 'commentary' || (mode === 'final-only' && phase !== 'final_answer'))) {
        index++;
        continue;
      }
      if (mode === 'resolved' && entry.answer.type === 'text_delta' && phase !== 'final_answer') break;
      emitAnswer(entry.answer, entry.position, emitted);
      index++;
    }
    if (index > 0) pending.splice(0, index);
  };

  const applyPhase = (
    outputIndex: number | undefined,
    itemId: string | undefined,
    rawPhase: unknown,
    emitted: CanonicalStreamEvent[],
    onLeak: () => void,
  ): CanonicalResponseMessagePhase | 'leaked' | undefined => {
    const phase = normalizeResponseMessagePhase(rawPhase);
    if (!phase) return undefined;
    recordPhase(outputIndex, itemId, phase);
    if (phase === 'commentary' && hasEmittedTextFor(outputIndex, itemId)) {
      onLeak();
      emitted.push({ type: 'response_error', message: 'The upstream tagged streamed answer text as commentary.', code: null });
      return 'leaked';
    }
    return phase;
  };

  return {
    onAnswer(answer: AnswerDelta, position: PartPosition, emitted: CanonicalStreamEvent[]): void {
      if (answer.type === 'text_delta') {
        const phase = phaseOf(position);
        if (phase === 'commentary') {
          sawCommentary = true;
          return;
        }
        if (pending.length > 0 || phase !== 'final_answer') {
          pending.push({ kind: 'answer', answer, position });
          return;
        }
      } else if (pending.length > 0) {
        pending.push({ kind: 'answer', answer, position });
        return;
      }
      emitAnswer(answer, position, emitted);
    },
    onToolEvent(
      event: Extract<CanonicalStreamEvent, { type: 'tool_call_start' | 'tool_call_delta' }>,
      emitted: CanonicalStreamEvent[],
    ): void {
      if (pending.length > 0) pending.push({ kind: 'event', event });
      else emitted.push(event);
    },
    onMessagePhase(
      outputIndex: number | undefined,
      itemId: string | undefined,
      rawPhase: unknown,
      emitted: CanonicalStreamEvent[],
      onLeak: () => void,
      clearStaleAtIndex?: () => boolean,
    ): CanonicalResponseMessagePhase | 'leaked' | undefined {
      const phase = applyPhase(outputIndex, itemId, rawPhase, emitted, onLeak);
      if (phase === 'leaked') return 'leaked';
      if (phase) {
        flush(emitted, 'resolved');
      } else if (outputIndex !== undefined && clearStaleAtIndex) {
        const existing = phaseByOutputIndex.get(outputIndex);
        if (existing && (clearStaleAtIndex() || (itemId !== undefined && existing.itemId !== undefined && existing.itemId !== itemId))) {
          phaseByOutputIndex.delete(outputIndex);
        }
      }
      return phase;
    },
    flushTerminal(
      terminalOutput: Array<[number, unknown]>,
      omitToolText: boolean,
      emitted: CanonicalStreamEvent[],
      onLeak: () => void,
    ): { leaked: boolean; dropMessageText: (outputIndex: number, itemId: string | undefined, phase: unknown) => boolean; sawCommentary: boolean } {
      for (const [outputIndex, rawItem] of terminalOutput) {
        const item = objectValue(rawItem);
        if (item.type !== 'message') continue;
        if (applyPhase(outputIndex, readResponsesItemId(item.id), item.phase, emitted, onLeak) === 'leaked') {
          return { leaked: true, dropMessageText: () => false, sawCommentary };
        }
      }
      flush(emitted, omitToolText ? 'final-only' : 'all');
      return {
        leaked: false,
        dropMessageText: (outputIndex, itemId, phase) => {
          const resolved = normalizeResponseMessagePhase(phase) ?? phaseOf({ outputIndex, itemId });
          return resolved === 'commentary' || (omitToolText && resolved !== 'final_answer');
        },
        sawCommentary: sawCommentary || omitToolText,
      };
    },
  };
}

function createChatStreamRenderer(options: StreamTransformInternals): ProtocolStreamRenderer {
  const encoder = new TextEncoder();
  const createdTimestamp = Math.floor(Date.now() / 1000);
  const fallbackId = `chatcmpl-${createdTimestamp}`;
  let responseId = '';
  let responseModel = options.fallbackModel ?? 'unknown';
  let sawRefusal = false;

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

        if (event.type === 'refusal_delta') {
          sawRefusal = true;
          chunks.push(renderChunk({ refusal: event.delta }));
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
          chunks.push(renderChunk({}, openAIChatFinishReason(event.finishReason, event.incomplete === true, event.toolCalls.length > 0, sawRefusal), openAIChatUsage(event.usage)));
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
  // Messages has no refusal block: a refusal streams as text and ends with the refusal stop reason.
  let sawRefusal = false;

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

  const isWholeJson = (text: string): boolean => {
    if (text.trim().length === 0) return false;
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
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
    while (heldTools.size > 0 && (all || openToolIndex === null || isWholeJson(openToolArguments))) {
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

        if (event.type === 'text_delta' || event.type === 'refusal_delta') {
          if (event.type === 'refusal_delta') sawRefusal = true;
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
          if (openToolIndex !== null && (heldTools.size > 0 || !isWholeJson(openToolArguments))) {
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
              delta: {
                stop_reason: anthropicStopReason(event.finishReason, sawRefusal && event.toolCalls.length === 0),
                stop_sequence: null,
              },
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
          continue;
        }

        if (event.type === 'response_error') {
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
  // The message's content parts, in content_index order: the message is open once it has one.
  type ContentPart = { kind: 'output_text' | 'refusal'; text: string };
  const contentParts: ContentPart[] = [];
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
  // The item the answer opened or wrote to last, its message or a tool call's index: where a cut at a limit fell.
  let lastWritten: 'message' | number | null = null;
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
  type AnswerItem = Extract<OpenAIResponsesRenderedOutputItem, { type: 'message' | 'function_call' }>;
  const answerItems = (ending: ReturnType<typeof openAIResponsesEnding>): Array<{ index: number; item: AnswerItem }> => {
    const phase = toolCalls.size > 0 ? { phase: 'commentary' as const } : {};
    const items: Array<{ index: number; item: AnswerItem }> = [];
    if (contentParts.length > 0) {
      items.push({
        index: getMessageOutputIndex(),
        item: { type: 'message', id: getMessageId(), role: 'assistant', status: openAIResponsesItemStatus(ending, lastWritten === 'message'), content: contentParts.map(({ kind, text }) => responsesMessagePart(kind, text)), ...phase },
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
          arguments: toolCall.arguments,
          status: openAIResponsesItemStatus(ending, toolCall.index === lastWritten, toolCall.arguments, closedToolCalls.has(toolCall.index)),
        },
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
        created_at: createdAt,
        output: [],
        output_text: '',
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

  /** The last content part, when it is of this kind; otherwise opens a new one, and the message with the first. */
  const ensureContentPart = (emitted: Array<{ event?: string; data: unknown | string }>, kind: ContentPart['kind']): ContentPart => {
    ensureResponseCreated(emitted, null);
    const msgId = getMessageId();
    const last = contentParts.at(-1);
    if (last?.kind === kind) return last;
    if (contentParts.length === 0) {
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
    }
    const part: ContentPart = { kind, text: '' };
    contentParts.push(part);
    pushEvent(emitted, 'response.content_part.added', {
      output_index: getMessageOutputIndex(),
      item_id: msgId,
      content_index: contentParts.length - 1,
      part: responsesMessagePart(kind, ''),
    });
    return part;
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
          lastWritten = 'message';
          continue;
        }

        if (event.type === 'text_delta' || event.type === 'refusal_delta') {
          // An empty delta opens nothing: an empty text block is no answer.
          if (event.delta.length === 0) continue;
          closeReasoning(emitted);
          const kind = event.type === 'refusal_delta' ? 'refusal' : 'output_text';
          ensureContentPart(emitted, kind).text += event.delta;
          const location = {
            output_index: getMessageOutputIndex(),
            item_id: getMessageId(),
            content_index: contentParts.length - 1,
          };
          lastWritten = 'message';
          emitResponsesContentDelta((name, data) => pushEvent(emitted, name, data), location, kind, event.delta);
          continue;
        }

        if (event.type === 'reasoning_delta') {
          if (!options.includeReasoning) continue;
          ensureResponseCreated(emitted, null);
          // Only reasoning before the answer has a place before it in the client's history: once text or
          // a tool call has started, more reasoning is dropped.
          if (reasoning === 'closed' || contentParts.length > 0 || toolCalls.size > 0) continue;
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
          const toolCall = {
            index: event.index,
            id: event.id || `call_${event.index + 1}`,
            name: event.name || 'tool',
            arguments: '',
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
          const ending = openAIResponsesEnding(event.finishReason, contentParts.some((part) => part.kind === 'refusal'));
          const items = answerItems(ending);
          const msgId = getMessageId();
          closeReasoning(emitted);
          // Each finished item, as both its `.done` event and the final response list it.
          for (const { index: outputIndex, item } of items) {
            if (item.type === 'message') {
              for (const [contentIndex, part] of item.content.entries()) {
                emitResponsesContentDone((name, data) => pushEvent(emitted, name, data), { output_index: outputIndex, item_id: msgId, content_index: contentIndex }, part);
              }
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
              output_text: contentParts.map((part) => (part.kind === 'output_text' ? part.text : '')).join(''),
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

/** Where a streamed delta or a finished content part sits in a Responses answer. */
type PartPosition = { itemId?: string; outputIndex?: number; contentIndex?: number };
/** The latest run of deltas of one kind streamed at one position, and where it starts in what streamed. */
type StreamedRun = PartPosition & { startOffset: number; itemIdConflict: boolean };
/** Everything streamed of one kind, and the run that kind streamed last, to continue the finished part it belongs to. */
type StreamedAnswer = { sent: string; latestRun?: StreamedRun };
type AnswerPart = PartPosition & { type: AnswerDelta['type']; value: string };

function readResponsesItemId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function partPosition(data: Record<string, unknown>): PartPosition {
  return {
    itemId: readResponsesItemId(data.item_id),
    outputIndex: typeof data.output_index === 'number' ? data.output_index : undefined,
    contentIndex: typeof data.content_index === 'number' ? data.content_index : undefined,
  };
}

/** The visible text and refusals of a finished response's messages, each content part on its own and in order. */
function completedAnswerParts(
  output: Array<[number, unknown]>,
  outputText: unknown,
  structuredOutput: boolean,
  isCommentary: (outputIndex: number, itemId: string | undefined, phase: unknown) => boolean,
  sawStructuredCommentary: boolean,
): AnswerPart[] {
  let droppedCommentary = sawStructuredCommentary;
  const parts = output.flatMap(([outputIndex, rawItem]): AnswerPart[] => {
    const item = objectValue(rawItem);
    if (item.type !== 'message') return [];
    const itemId = readResponsesItemId(item.id);
    const skipText = structuredOutput && isCommentary(outputIndex, itemId, item.phase);
    if (skipText) droppedCommentary = true;
    const content: unknown[] = typeof item.content === 'string' ? [{ text: item.content }] : Array.isArray(item.content) ? item.content : [];
    return content.flatMap((entry, contentIndex): AnswerPart[] => {
      const part = readResponsesContentPart(entry);
      if (!part || (skipText && part.type === 'text')) return [];
      return [{ ...answerPart(part), itemId, outputIndex, contentIndex }];
    });
  });
  // `output_text` stands in only for a response that lists no message content at all,
  // and never brings back commentary a structured answer excluded.
  if (parts.length > 0 || droppedCommentary) return parts;
  return responsesContentParts(outputText).map(answerPart);
}

function answerPart(part: ResponsesContentPart): AnswerPart {
  return part.type === 'refusal' ? { type: 'refusal_delta', value: part.refusal } : { type: 'text_delta', value: part.text };
}

/** How much of a text a reader sees, whitespace aside. */
const visibleLength = (value: string): number => value.replace(/\s/g, '').length;

/**
 * What a finished answer holds beyond what was streamed, in the finished answer's order, and whether some of it
 * can no longer be sent: text missing before a part that already went out. A kind whose latest streamed run sits
 * at one finished part, and agrees with it, continues from that part; otherwise its parts are matched in order
 * against everything streamed of their kind, so text on the wire is neither reordered nor repeated. Messages
 * shows text and refusals in one block, so there nothing missing before the furthest part streamed of either kind
 * can be replayed. JSON is always matched in order and must equal the finished answer exactly, whitespace inside
 * it too, apart from surrounding whitespace; plain text sent only now keeps its parts on separate lines, as a
 * buffered answer does.
 */
function unstreamedAnswerParts(
  parts: AnswerPart[],
  streamed: Record<AnswerDelta['type'], StreamedAnswer>,
  sentInOrder: string,
  { to, structuredOutput }: Pick<StreamTransformInternals, 'to' | 'structuredOutput'>,
): { deltas: AnswerDelta[]; missingPrefix: boolean } {
  // A finished answer of only whitespace adds nothing to say.
  if (!parts.some(({ value }) => value.trim().length > 0)) return { deltas: [], missingPrefix: false };
  const replayed = new Map<AnswerPart, string>();
  let missingPrefix = false;
  // The furthest finished part, of either kind, that streamed data reached.
  let lastMatched = -1;
  const indexedParts = parts.map((part, index) => ({ part, index }));
  // In Messages, text after a streamed refusal shares its block: a text boundary may not shift across the refusal.
  const refusalInBlock = to === 'anthropic-messages' && streamed.refusal_delta.sent.length > 0;
  for (const type of ['text_delta', 'refusal_delta'] as const) {
    const ofType = indexedParts.filter(({ part }) => part.type === type);
    const expected = ofType.map(({ part }) => part.value).join('');
    const { sent, latestRun: run } = streamed[type];
    const runText = run ? sent.slice(run.startOffset) : '';
    // JSON, and plain text whose runs together begin the finished answer, match in order: a part boundary
    // that moved between stream and finished answer must not repeat or drop text.
    const jsonText = structuredOutput && type === 'text_delta';
    const allowBoundaryShift = !(refusalInBlock && type === 'text_delta');
    const index = run && (!allowBoundaryShift || (!jsonText && !(run.startOffset > 0 && expected.startsWith(sent))))
      ? anchoredPartIndex(ofType, run, runText)
      : -1;
    const anchored = ofType[index];
    if (run && anchored) {
      const before = ofType.slice(0, index).map(({ part }) => part.value).join('');
      const streamedBefore = sent.slice(0, run.startOffset);
      const beforeStripped = before.replace(/\s/g, '');
      const streamedBeforeStripped = streamedBefore.replace(/\s/g, '');
      const beforeMatches = jsonText
        ? streamedBefore.trim() === before.trim()
        : streamedBeforeStripped === beforeStripped;
      const beforeConflicts = jsonText
        ? !before.trim().startsWith(streamedBefore.trim())
        : !beforeStripped.startsWith(streamedBeforeStripped);
      if (!beforeConflicts) {
        // The anchored part continues where its run stopped; every part after it is new.
        ofType.slice(index).forEach(({ part }, i) => replayed.set(part, i === 0 ? part.value.slice(runText.length) : part.value));
      }
      lastMatched = Math.max(lastMatched, anchored.index);
      if (!beforeMatches) missingPrefix = true;
    } else {
      lastMatched = Math.max(lastMatched, matchPartsInOrder(ofType, sent, expected, structuredOutput, jsonText, replayed));
    }
    const delivered = sent + ofType.map(({ part }) => replayed.get(part) ?? '').join('');
    if (index < 0 && delivered.replace(/\s/g, '') !== expected.replace(/\s/g, '')) missingPrefix = true;
    // JSON that differs from the finished answer by even one character, apart from surrounding whitespace, has another value;
    // a terminal refusal with no final text contradicts JSON that already streamed.
    if (jsonText && (ofType.length > 0 || parts.some((part) => part.type === 'refusal_delta')) && delivered.trim() !== expected.trim()) {
      missingPrefix = true;
    }
  }
  if (to === 'anthropic-messages') {
    // Anything left before the furthest part streamed would arrive after it, out of order.
    // Plain text loses nothing by dropping whitespace there; JSON would change its value.
    parts.slice(0, Math.max(lastMatched, 0)).forEach((part) => {
      const missed = replayed.get(part) ?? '';
      if (visibleLength(missed) > 0 || (structuredOutput && missed.length > 0)) missingPrefix = true;
      replayed.delete(part);
    });
  }
  const separateLines = !structuredOutput && streamed.text_delta.sent.trim().length === 0;
  const deltas = parts.flatMap((part, i): AnswerDelta[] => {
    const delta = replayed.get(part) ?? '';
    if (delta.length === 0) return [];
    const previous = i > 0 ? parts[i - 1] : undefined;
    const newLine = separateLines && part.type === 'text_delta' && previous?.type === 'text_delta'
      && (replayed.get(previous) ?? '').length > 0;
    return [{ type: part.type, delta: newLine ? `\n${delta}` : delta }];
  });
  if (refusalInBlock && streamed.text_delta.sent.length > 0) {
    // Text and refusals streamed into one Messages block must read as the finished answer in its order:
    // JSON apart from surrounding whitespace, plain text apart from any whitespace.
    const wireDelivered = sentInOrder + deltas.map((d) => d.delta).join('');
    const wireExpected = parts.map((p) => p.value).join('');
    const wireMatches = structuredOutput
      ? wireDelivered.trim() === wireExpected.trim()
      : wireDelivered.replace(/\s/g, '') === wireExpected.replace(/\s/g, '');
    if (!wireMatches) missingPrefix = true;
  }
  return { deltas, missingPrefix };
}

/** Matches finished parts of one kind in order against streamed text, recording unstreamed suffixes in `replayed`. */
function matchPartsInOrder(
  ofType: ReadonlyArray<{ part: AnswerPart; index: number }>,
  sent: string,
  expected: string,
  structuredOutput: boolean,
  jsonText: boolean,
  replayed: Map<AnswerPart, string>,
): number {
  // JSON may stream with other leading whitespace than the finished answer holds.
  let left = jsonText && sent.trimStart().length > 0
    ? expected.slice(0, expected.length - expected.trimStart().length) + sent.trimStart()
    : sent;
  let lastMatched = -1;
  const agrees = (streamText: string, part: AnswerPart) => streamText.startsWith(part.value) || part.value.startsWith(streamText);
  for (const { part, index: partIndex } of ofType) {
    // Plain text may stream with other whitespace before a part than the finished answer holds.
    const streamLeft = !agrees(left, part) && !structuredOutput && visibleLength(left) > 0 ? left.trimStart() : left;
    const matches = agrees(streamLeft, part);
    // Streamed text that differs from this part, in more than whitespace, may belong to a later part.
    if (!matches && left.trim().length > 0) continue;
    if (matches && streamLeft.length > 0) lastMatched = Math.max(lastMatched, partIndex);
    replayed.set(part, matches ? part.value.slice(streamLeft.length) : part.value);
    left = matches ? streamLeft.slice(part.value.length) : '';
  }
  // Visible text streamed that no part took went out after every part of its kind that streamed before it.
  const lastOfType = ofType[ofType.length - 1];
  if (visibleLength(left) > 0 && lastOfType) lastMatched = Math.max(lastMatched, lastOfType.index);
  return lastMatched;
}

/**
 * The one finished part a streamed run sits at, if it agrees; else -1. A part with the run's item id and content
 * index decides alone; only without one does the output and content index place the run.
 */
function anchoredPartIndex(parts: ReadonlyArray<{ part: AnswerPart }>, run: StreamedRun, runText: string): number {
  const { contentIndex, itemId, outputIndex } = run;
  if (contentIndex === undefined) return -1;
  const at = (keep: (part: AnswerPart) => boolean) =>
    parts.flatMap(({ part }, index) => (part.contentIndex === contentIndex && keep(part) ? [{ index, part }] : []));
  const byId = itemId === undefined ? [] : at((part) => part.itemId === itemId);
  const matches = byId.length > 0
    ? byId
    : at((part) => outputIndex !== undefined && part.outputIndex === outputIndex
      && (itemId === undefined || part.itemId === undefined || part.itemId === itemId));
  const [match] = matches;
  return matches.length === 1 && match && match.part.value.startsWith(runText) ? match.index : -1;
}

function emitCompletedResponseOutput(
  output: Array<[number, unknown]>,
  toolCalls: Map<number, CanonicalStreamToolCall>,
  toolOutputIndexes: Map<number, number>,
  emitted: CanonicalStreamEvent[],
): void {
  for (const [outputIndex, rawItem] of output) {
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
