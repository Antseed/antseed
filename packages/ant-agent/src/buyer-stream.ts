/**
 * Forwards the streamed rounds of the agent loop to the buyer as one response,
 * without the internal (antseed_*) tool calls.
 */

import type { ProviderStreamCallbacks, SerializedHttpResponseChunk } from '@antseed/node';
import { decodeSseEvent, rewriteSseData, type DecodedSseEvent } from './sse-parser.js';
import { TOOL_PREFIX, type RequestFormat } from './tools.js';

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

/**
 * Forward one raw network chunk as whole SSE events through an event-level
 * filter. Empty keep-alive chunks pass through untouched; nonempty fragments
 * stay buffered until an event completes so a partial event never reaches the
 * buyer. On the final chunk any buffered partial event is flushed through the
 * filter, then an empty terminal marker is forwarded instead of replaying the
 * payload that was already emitted as events.
 */
function forwardChunkAsEvents(
  chunk: SerializedHttpResponseChunk,
  eventBuffer: { push: (data: Uint8Array) => string[]; flush: () => string[] },
  forwardEvent: (event: string) => void,
  forwardRaw: (chunk: SerializedHttpResponseChunk) => void,
): void {
  const events = [
    ...(chunk.data.length > 0 ? eventBuffer.push(chunk.data) : []),
    ...(chunk.done ? eventBuffer.flush() : []),
  ];
  for (const event of events) forwardEvent(event);
  if (chunk.data.length === 0) {
    // Empty keep-alive or terminal marker — no new payload to frame, but a
    // terminal chunk may still flush a nonempty unterminated tail buffered
    // from an earlier chunk. Forward those events before the marker.
    forwardRaw(chunk);
    return;
  }
  if (chunk.done) {
    // Payload was drained through the event filter; forward only the
    // terminal marker so its bytes are not delivered a second time.
    forwardRaw({ ...chunk, data: new Uint8Array(0) });
  }
}

/** Rewrite a content block event's upstream index to its buyer-facing index. */
function remapAnthropicBlockIndex(
  event: DecodedSseEvent,
  indexes: Map<number, number>,
  allocateIndex: () => number,
): string {
  const { raw, type, payload } = event;
  if (type !== 'content_block_start' && type !== 'content_block_delta' && type !== 'content_block_stop') {
    return raw;
  }
  const index = payload?.index;
  if (typeof index !== 'number') return raw;

  let mapped = indexes.get(index);
  if (mapped === undefined && type === 'content_block_start') {
    mapped = allocateIndex();
    indexes.set(index, mapped);
  }
  if (mapped === undefined || mapped === index) return raw;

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

type StreamToolCall = { function?: { name?: unknown } } | null | undefined;

/**
 * Check if an SSE event contains an internal (antseed_*) tool call.
 * Used during streaming to decide whether to forward events to the buyer.
 */
function eventHasInternalToolCall({ type, payload }: DecodedSseEvent, format: RequestFormat): boolean {
  if (!payload) return false;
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
  const { output } = (payload.response ?? payload) as { output?: unknown };
  return isInternalFunctionCall(payload.item) || (Array.isArray(output) && output.some(isInternalFunctionCall));
}

/**
 * Forward the streams of all rounds to the buyer as one response. The returned function
 * starts a round: a tool round stops at its first internal tool call and drops everything
 * after it, including the provider's done chunk.
 */
export function createBuyerStreamForwarder(
  format: RequestFormat,
  requestId: string,
  onResponseChunk: ProviderStreamCallbacks['onResponseChunk'],
) {
  let envelopeStartSent = false;

  // Upstream starts each round at zero. The buyer sees one message, so
  // reserve indexes only for blocks we actually forward.
  let nextBuyerBlockIndex = 0;
  const allocateIndex = () => nextBuyerBlockIndex++;

  return (mode: 'tool-round' | 'final') => {
    const eventBuffer = createSseEventBuffer();
    const indexes = new Map<number, number>();
    let suppressing = false;

    const forwardEvent = (event: string): void => {
      if (suppressing) return;
      const decoded = decodeSseEvent(event);
      if (mode === 'tool-round' && eventHasInternalToolCall(decoded, format)) {
        suppressing = true;
        return;
      }
      // Clients ignore an event without data, so only a start with a payload counts.
      if (decoded.payload && decoded.type === ENVELOPE_START_TYPE[format]) {
        if (envelopeStartSent) return;
        if (mode === 'tool-round') envelopeStartSent = true;
      }
      const buyerEvent = format === 'anthropic' ? remapAnthropicBlockIndex(decoded, indexes, allocateIndex) : event;
      onResponseChunk({ requestId, data: encoder.encode(buyerEvent), done: false });
    };

    return {
      isSuppressing: () => suppressing,
      onResponseChunk: (chunk: SerializedHttpResponseChunk): void => {
        if (suppressing) return;
        forwardChunkAsEvents(chunk, eventBuffer, forwardEvent, (raw) => {
          if (!suppressing) onResponseChunk(raw);
        });
      },
    };
  };
}
