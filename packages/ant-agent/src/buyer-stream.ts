/**
 * Forwards the agent loop's rounds as one buyer response. Tool rounds stop forwarding at
 * the first internal (antseed_*) tool call; the forced final round does not apply that filter.
 */

import type { ProviderStreamCallbacks, SerializedHttpResponseChunk } from '@antseed/node';
import {
  decodeSseEvent,
  rewriteSseData,
  toolCallIndex,
  unwrapResponsesEnvelope,
  type DecodedSseEvent,
} from './sse-parser.js';
import { TOOL_PREFIX, extractToolCalls, stripInternalToolCalls, type RequestFormat } from './tools.js';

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

/** Rewrite a content block event's upstream index to its buyer-facing index. */
function remapAnthropicBlockIndex(
  event: DecodedSseEvent,
  indexes: Map<number, number>,
  allocateIndex: () => number,
): DecodedSseEvent {
  const { type, payload } = event;
  if (type !== 'content_block_start' && type !== 'content_block_delta' && type !== 'content_block_stop') {
    return event;
  }
  const index = payload?.index;
  if (typeof index !== 'number') return event;

  let mapped = indexes.get(index);
  if (mapped === undefined && type === 'content_block_start') {
    mapped = allocateIndex();
    indexes.set(index, mapped);
  }
  if (mapped === undefined || mapped === index) return event;

  return rewriteSseData(event, { ...payload, index: mapped });
}

/** Upstream sends the name, so it may be missing or not a string. */
function isInternalToolName(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX);
}

/** Whether a Responses output item calls an internal tool. */
function isInternalFunctionCall(value: unknown): boolean {
  const item = value as { type?: string; name?: unknown } | null | undefined;
  return item?.type === 'function_call' && isInternalToolName(item.name);
}

/** The event that opens a response, sent to the buyer once however many rounds run. */
const ENVELOPE_START_TYPE: Record<RequestFormat, string | undefined> = {
  anthropic: 'message_start',
  'openai-responses': 'response.created',
  openai: undefined,
};

type StreamToolCall = { index?: unknown; function?: { name?: unknown } } | null | undefined;

/** A provider may answer a streaming request with one plain JSON body instead of SSE events. */
function parseJsonBody(raw: string): Record<string, unknown> | undefined {
  if (!raw.trimStart().startsWith('{')) return undefined;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Check if an SSE event contains an internal (antseed_*) tool call.
 * Used during streaming to decide whether to forward events to the buyer.
 */
function eventHasInternalToolCall({ raw, type, payload }: DecodedSseEvent, format: RequestFormat): boolean {
  if (!payload) {
    const body = parseJsonBody(raw);
    return !!body && extractToolCalls(body, format).some(call => isInternalToolName(call.name));
  }
  if (format === 'openai') {
    const choices = payload.choices as { delta?: { tool_calls?: unknown } }[] | undefined;
    const toolCalls = choices?.[0]?.delta?.tool_calls;
    if (!Array.isArray(toolCalls)) return false;
    return toolCalls.some((call: StreamToolCall) => isInternalToolName(call?.function?.name));
  }
  if (format === 'anthropic') {
    const block = payload.content_block as { type?: string; name?: unknown } | undefined;
    return type === 'content_block_start' && block?.type === 'tool_use' && isInternalToolName(block.name);
  }
  // Responses API: a call is an output item, sent alone or in a whole response.
  // Tool definitions carry the same names, and a response may echo those too.
  const { output } = unwrapResponsesEnvelope(payload);
  return isInternalFunctionCall(payload.item) || (Array.isArray(output) && output.some(isInternalFunctionCall));
}

/**
 * Take the internal tool calls out of the events of one round. The returned function gives
 * back what the buyer may see of an event, or undefined when nothing is left of it. The
 * Responses and Chat Completions calls that stay move up into the gaps; Anthropic blocks
 * get their buyer-facing index later.
 */
function createInternalCallFilter(format: RequestFormat): (event: DecodedSseEvent) => DecodedSseEvent | undefined {
  const hidden = new Set<number>();
  const hide = (index: unknown): void => {
    if (typeof index === 'number') hidden.add(index);
  };
  const isHidden = (index: unknown): boolean => typeof index === 'number' && hidden.has(index);
  const closeGaps = (index: number): number => index - [...hidden].filter(other => other < index).length;

  return (event) => {
    const { raw, payload } = event;
    if (!payload) {
      const body = parseJsonBody(raw);
      return body ? { ...event, raw: JSON.stringify(stripInternalToolCalls(body, format)) } : event;
    }

    if (format === 'anthropic') {
      if (eventHasInternalToolCall(event, format)) hide(payload.index);
      return isHidden(payload.index) ? undefined : event;
    }

    if (format === 'openai') {
      if (!Array.isArray(payload.choices)) return event;
      const [choice, ...others] = payload.choices as { delta?: { tool_calls?: unknown }; finish_reason?: unknown }[];
      const toolCalls = choice?.delta?.tool_calls;
      if (!Array.isArray(toolCalls)) return event;
      const calls = (toolCalls as StreamToolCall[]).map(call => ({ ...call, index: toolCallIndex(call) }));
      for (const call of calls) {
        if (isInternalToolName(call.function?.name)) hide(call.index);
      }
      const { tool_calls: _toolCalls, ...delta } = choice!.delta!;
      const visible = calls
        .filter(call => !isHidden(call.index))
        .map(call => ({ ...call, index: closeGaps(call.index) }));
      if (visible.length === 0 && Object.keys(delta).length === 0 && !choice!.finish_reason) return undefined;
      const visibleDelta = visible.length > 0 ? { ...delta, tool_calls: visible } : delta;
      return rewriteSseData(event, { ...payload, choices: [{ ...choice, delta: visibleDelta }, ...others] });
    }

    const { item, output_index: index } = payload;
    if (isInternalFunctionCall(item)) {
      hide(index);
      return undefined;
    }
    if (typeof index === 'number') {
      if (isHidden(index)) return undefined;
      const visibleIndex = closeGaps(index);
      return visibleIndex === index ? event : rewriteSseData(event, { ...payload, output_index: visibleIndex });
    }
    if (!eventHasInternalToolCall(event, format)) return event;
    const response = stripInternalToolCalls(unwrapResponsesEnvelope(payload), format);
    return rewriteSseData(event, payload.response ? { ...payload, response } : response);
  };
}

/** One round of the agent loop, as the buyer's stream sees it. */
interface BuyerStreamRound {
  onResponseChunk: (chunk: SerializedHttpResponseChunk) => void;
  /** End the buyer's stream with this round. Sends what was held back, without the internal calls. */
  endStream: () => void;
}

/**
 * Forward the streams of all rounds to the buyer as one response. The returned function
 * starts a round. A tool round holds back everything from its first internal tool call on,
 * including the provider's done chunk: when the loop goes on, the buyer never sees it.
 */
export function createBuyerStreamForwarder(
  format: RequestFormat,
  requestId: string,
  onResponseChunk: ProviderStreamCallbacks['onResponseChunk'],
): (mode: 'tool-round' | 'final') => BuyerStreamRound {
  let envelopeStartSent = false;

  // Upstream starts each round at zero. The buyer sees one message, so
  // reserve indexes only for blocks we actually forward.
  let nextBuyerBlockIndex = 0;
  const allocateIndex = () => nextBuyerBlockIndex++;

  return (mode) => {
    const eventBuffer = createSseEventBuffer();
    const indexes = new Map<number, number>();
    /** The round's events from its first internal tool call on. */
    let heldEvents: DecodedSseEvent[] | undefined;

    const sendEvent = (event: DecodedSseEvent): void => {
      // Clients ignore an event without data, so only a start with a payload counts.
      if (event.payload && event.type === ENVELOPE_START_TYPE[format]) {
        if (envelopeStartSent) return;
        envelopeStartSent = true;
      }
      const { raw } = format === 'anthropic' ? remapAnthropicBlockIndex(event, indexes, allocateIndex) : event;
      onResponseChunk({ requestId, data: encoder.encode(raw), done: false });
    };

    const forwardEvent = (raw: string): void => {
      const event = decodeSseEvent(raw);
      if (!heldEvents && mode === 'tool-round' && eventHasInternalToolCall(event, format)) heldEvents = [];
      if (heldEvents) heldEvents.push(event);
      else sendEvent(event);
    };

    return {
      onResponseChunk: (chunk) => {
        // Partial events stay buffered, so the buyer only ever gets whole ones. A final
        // chunk also flushes an unterminated tail before its marker goes out.
        const hasData = chunk.data.length > 0;
        const events = hasData ? eventBuffer.push(chunk.data) : undefined;
        const tail = chunk.done ? eventBuffer.flush() : undefined;
        if (events) for (const event of events) forwardEvent(event);
        if (tail) for (const event of tail) forwardEvent(event);

        if (heldEvents) return;
        if (!hasData) {
          onResponseChunk(chunk);
        } else if (chunk.done) {
          // The payload went out as events; send only the marker.
          onResponseChunk({ ...chunk, data: new Uint8Array(0) });
        }
      },
      endStream: () => {
        if (!heldEvents) return; // the provider's own done chunk went out
        const withoutInternalCalls = createInternalCallFilter(format);
        for (const event of heldEvents) {
          const visible = withoutInternalCalls(event);
          if (visible) sendEvent(visible);
        }
        onResponseChunk({ requestId, data: new Uint8Array(0), done: true });
      },
    };
  };
}
