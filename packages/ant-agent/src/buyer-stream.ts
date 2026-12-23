/**
 * Forwards the agent loop's rounds as one buyer response, without the internal (antseed_*)
 * tool calls.
 */

import type { ProviderStreamCallbacks, SerializedHttpResponseChunk } from '@antseed/node';
import {
  RESPONSES_END_STATUS,
  decodeSseEvent,
  readChatToolDelta,
  rewriteSseData,
  unwrapResponsesEnvelope,
  type DecodedSseEvent,
} from './sse-parser.js';
import {
  hasInternalToolCall,
  isInternalToolName,
  isStoredResponse,
  reasonWithoutCalls,
  stripInternalToolCalls,
  type RequestFormat,
} from './tools.js';

const encoder = new TextEncoder();

/**
 * A blank line ends an SSE event. Lines end in CRLF, LF or CR (SSE spec), so
 * match two consecutive line endings in any mix. A CR followed by LF is one
 * CRLF ending, never two.
 */
const SSE_EVENT_DELIMITER = /(?:\r\n|\n|\r(?!\n))(?:\r\n|\n|\r(?!\n))/;

/**
 * Re-frame raw network chunks into complete SSE events.
 *
 * Network chunk boundaries don't align with SSE event boundaries, so a chunk
 * can end in the middle of an event. Suppression and message-envelope checks
 * must only ever see (and forward) whole events: buffering partial events
 * across chunks prevents a truncated event from reaching the buyer and a
 * legitimate event tail from being glued to (or dropped with) the next chunk.
 */
function createSseEventBuffer(): { push: (data: Uint8Array) => string[]; flush: () => string[] } {
  const streamDecoder = new TextDecoder();
  let buffer = '';

  function drain(final: boolean): string[] {
    const events: string[] = [];
    for (;;) {
      const match = SSE_EVENT_DELIMITER.exec(buffer);
      if (!match) break;
      const end = match.index + match[0].length;
      // A trailing CR may be the first half of a CRLF split across chunks;
      // wait for the next chunk so its LF stays with this event.
      if (!final && end === buffer.length && buffer.endsWith('\r')) break;
      events.push(buffer.slice(0, end));
      buffer = buffer.slice(end);
    }
    if (final && buffer.length > 0) {
      events.push(buffer);
      buffer = '';
    }
    return events;
  }

  return {
    push: (data: Uint8Array): string[] => {
      buffer += streamDecoder.decode(data, { stream: true });
      return drain(false);
    },
    flush: (): string[] => {
      buffer += streamDecoder.decode();
      return drain(true);
    },
  };
}

/** The events that open a response, each sent to the buyer once however many rounds run. */
const START_TYPES = new Set(['message_start', 'response.created', 'response.queued', 'response.in_progress']);

/** A provider may answer a streaming request with one plain JSON body instead of SSE events. */
function isJsonBody(raw: string): boolean {
  return raw.trimStart().startsWith('{');
}

function parseJsonBody(raw: string): Record<string, unknown> | undefined {
  if (!isJsonBody(raw)) return undefined;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Whether an event ends its round. The buyer may see that only for the last one. */
function endsRound({ raw, type, payload }: DecodedSseEvent, format: RequestFormat): boolean {
  if (!payload) return raw.includes('[DONE]') || isJsonBody(raw);
  if (format === 'openai') return !!readChatToolDelta(payload).choice?.finish_reason;
  if (format === 'anthropic') return type === 'message_delta' || type === 'message_stop';
  return RESPONSES_END_STATUS.has(type);
}

/** One round of the agent loop, as the buyer's stream sees it. Close it with `join` or `finish`. */
export interface BuyerStreamRound {
  onResponseChunk: (chunk: SerializedHttpResponseChunk) => void;
  /** Whether the provider sent any data for this round. */
  hasData: () => boolean;
  hasInternalCall: () => boolean;
  /** Close a round that another one follows, given its whole response. */
  join: (response: Record<string, unknown>) => void;
  /** Close the last round, and the buyer's stream with it. */
  finish: () => void;
}

/**
 * Forward the streams of all rounds to the buyer as one response. The returned function
 * starts a round. Events of internal calls are left out; everything else goes out as it
 * comes, except that a round with an internal call holds back its end until it is closed.
 *
 * Upstream counts blocks, calls and output items from zero in each round, so the buyer gets
 * indexes of its own. A Responses stream also keeps the first response ID, goes on counting
 * its events, and ends with the output of all rounds. A stored response ends with its own
 * ID instead, because upstream keeps the answer only under the ID of the last round.
 */
export function createBuyerStreamForwarder(
  format: RequestFormat,
  requestId: string,
  storeRequested: boolean,
  onResponseChunk: ProviderStreamCallbacks['onResponseChunk'],
): () => BuyerStreamRound {
  const startsSent = new Set<string>();
  let nextIndex = 0;
  let firstResponseId: string | undefined;
  let lastSequence = -1;
  /** The visible Responses output of the closed rounds. */
  const earlierItems: unknown[] = [];

  return () => {
    const eventBuffer = createSseEventBuffer();
    /** Buyer-facing index by upstream index, which may be missing; undefined for an internal call. */
    const indexes = new Map<unknown, number | undefined>();
    /** The finished visible Responses items of this round, by buyer-facing index. */
    const doneItems: unknown[] = [];
    /** The events from the round's end on, if it has an internal call. */
    const heldEvents: DecodedSseEvent[] = [];
    let hasData = false;
    let hasInternalCall = false;
    let hasBuyerCall = false;

    const buyerIndex = (index: unknown): number | undefined => {
      if (!indexes.has(index)) indexes.set(index, nextIndex++);
      return indexes.get(index);
    };

    const noteCall = (name: unknown, index: unknown): void => {
      if (isInternalToolName(name)) {
        hasInternalCall = true;
        indexes.set(index, undefined);
      } else if (name) {
        hasBuyerCall = true;
      }
    };

    /** Note the tool calls that an event starts, or holds in a whole response. */
    const noteCalls = ({ raw, type, payload }: DecodedSseEvent): void => {
      const response = payload ? unwrapResponsesEnvelope(payload) : parseJsonBody(raw);
      if (response && (!payload || format === 'openai-responses')) {
        hasInternalCall ||= hasInternalToolCall(response, format);
      }
      if (!payload) return;
      if (format === 'openai') {
        for (const call of readChatToolDelta(payload).toolCalls) noteCall(call.function?.name, call.index);
      } else if (format === 'anthropic') {
        const block = payload.content_block as { type?: string; name?: unknown } | undefined;
        if (type === 'content_block_start' && block?.type === 'tool_use') noteCall(block.name, payload.index);
      } else {
        const item = payload.item as { type?: string; name?: unknown } | undefined;
        if (item?.type === 'function_call') noteCall(item.name, payload.output_index);
      }
    };

    /** The reason to stop, which must not speak of tool calls that the buyer cannot see. */
    const visibleReason = <T>(reason: T): T | string =>
      (hasInternalCall && !hasBuyerCall ? reasonWithoutCalls(reason) : reason);

    const toBuyerChatEvent = (event: DecodedSseEvent, payload: Record<string, unknown>): DecodedSseEvent | undefined => {
      const { choice, toolCalls } = readChatToolDelta(payload);
      if (!choice) return event;
      const finishReason = visibleReason(choice.finish_reason);
      const calls = toolCalls.map(call => ({ ...call, index: buyerIndex(call.index) }));
      if (finishReason === choice.finish_reason && calls.every((call, i) => call.index === toolCalls[i]!.index)) return event;

      const { tool_calls: _toolCalls, ...delta } = choice.delta ?? {};
      const visibleCalls = calls.filter(call => call.index !== undefined);
      if (visibleCalls.length > 0) delta.tool_calls = visibleCalls;
      else if (Object.keys(delta).length === 0 && !finishReason) return undefined;
      const [, ...otherChoices] = payload.choices as unknown[];
      return rewriteSseData(event, {
        ...payload, choices: [{ ...choice, delta, finish_reason: finishReason }, ...otherChoices],
      });
    };

    const toBuyerAnthropicEvent = (event: DecodedSseEvent, payload: Record<string, unknown>): DecodedSseEvent | undefined => {
      if (event.type.startsWith('content_block_')) {
        const index = buyerIndex(payload.index);
        if (index === undefined) return undefined;
        return index === payload.index ? event : rewriteSseData(event, { ...payload, index });
      }
      const delta = payload.delta as { stop_reason?: unknown } | undefined;
      const stopReason = visibleReason(delta?.stop_reason);
      if (stopReason === delta?.stop_reason) return event;
      return rewriteSseData(event, { ...payload, delta: { ...delta, stop_reason: stopReason } });
    };

    const toBuyerResponsesEvent = (event: DecodedSseEvent, payload: Record<string, unknown>): DecodedSseEvent | undefined => {
      const { type } = event;
      const { item, sequence_number: sequence } = payload;
      const changes: Record<string, unknown> = {};

      if (item || 'item_id' in payload || 'output_index' in payload) {
        const index = buyerIndex(payload.output_index);
        if (index === undefined) return undefined;
        if (index !== payload.output_index) changes.output_index = index;
        if (type === 'response.output_item.done') doneItems[index] = item;
      }
      if (typeof sequence === 'number') {
        lastSequence = Math.max(sequence, lastSequence + 1);
        if (lastSequence !== sequence) changes.sequence_number = lastSequence;
      }

      const isEnd = RESPONSES_END_STATUS.has(type);
      if (isEnd || START_TYPES.has(type)) {
        const upstream = unwrapResponsesEnvelope(payload);
        let response = upstream;
        if (isEnd && (hasInternalCall || earlierItems.length > 0)) {
          response = stripInternalToolCalls(upstream, format);
          const { output } = response;
          // Some providers leave the output empty after sending the items one by one.
          const items = Array.isArray(output) && output.length > 0 ? output : doneItems.filter(Boolean);
          response = { ...response, output: [...earlierItems, ...items] };
        }
        if (typeof upstream.id === 'string') {
          firstResponseId ??= upstream.id;
          const keepsOwnId = isEnd && isStoredResponse(upstream, storeRequested);
          if (upstream.id !== firstResponseId && !keepsOwnId) response = { ...response, id: firstResponseId };
        }
        if (response !== upstream) Object.assign(changes, upstream === payload ? response : { response });
      }
      return Object.keys(changes).length > 0 ? rewriteSseData(event, { ...payload, ...changes }) : event;
    };

    /** What the buyer may see of an event, or undefined when nothing is left of it. */
    const toBuyerEvent = (event: DecodedSseEvent): DecodedSseEvent | undefined => {
      const { raw, type, payload } = event;
      if (!payload) {
        const body = hasInternalCall ? parseJsonBody(raw) : undefined;
        return body ? { ...event, raw: JSON.stringify(stripInternalToolCalls(body, format)) } : event;
      }
      if (START_TYPES.has(type)) {
        if (startsSent.has(type)) return undefined;
        startsSent.add(type);
      }
      if (format === 'openai') return toBuyerChatEvent(event, payload);
      return format === 'anthropic' ? toBuyerAnthropicEvent(event, payload) : toBuyerResponsesEvent(event, payload);
    };

    const sendEvent = (event: DecodedSseEvent): void => {
      const visible = toBuyerEvent(event);
      if (visible) onResponseChunk({ requestId, data: encoder.encode(visible.raw), done: false });
    };

    const forwardEvent = (raw: string): void => {
      const event = decodeSseEvent(raw);
      noteCalls(event);
      if (heldEvents.length > 0 || (hasInternalCall && endsRound(event, format))) heldEvents.push(event);
      else sendEvent(event);
    };

    return {
      // Partial events stay buffered, so the buyer only ever gets whole ones. The done
      // marker says nothing about the rounds to come, so `finish` sends the buyer's.
      onResponseChunk: ({ data }) => {
        if (data.length > 0) hasData = true;
        for (const event of eventBuffer.push(data)) forwardEvent(event);
      },
      hasData: () => hasData,
      hasInternalCall: () => hasInternalCall,
      join: (response) => {
        for (const event of eventBuffer.flush()) forwardEvent(event);
        const { choice } = readChatToolDelta(heldEvents[0]?.payload ?? {});
        if (choice?.delta?.content) {
          // The chunk that ends the round also holds text. Send it without the end.
          const event = heldEvents[0]!;
          sendEvent(rewriteSseData(event, { ...event.payload, choices: [{ ...choice, finish_reason: null }] }));
        }
        if (format !== 'openai-responses') return;
        const { output } = stripInternalToolCalls(response, format);
        if (Array.isArray(output)) earlierItems.push(...output);
        nextIndex = Math.max(nextIndex, earlierItems.length);
      },
      finish: () => {
        for (const event of eventBuffer.flush()) forwardEvent(event);
        for (const event of heldEvents) sendEvent(event);
        onResponseChunk({ requestId, data: new Uint8Array(0), done: true });
      },
    };
  };
}

/** Take the internal tool calls out of the whole body of one response, SSE or JSON. */
export function removeInternalCalls(body: Uint8Array, format: RequestFormat): Uint8Array {
  const parts: Uint8Array[] = [];
  const round = createBuyerStreamForwarder(format, '', false, ({ data }) => { parts.push(data); })();
  round.onResponseChunk({ requestId: '', data: body, done: true });
  round.finish();
  return Buffer.concat(parts);
}
