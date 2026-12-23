/**
 * Forwards the agent loop's rounds as one buyer response, without the internal (antseed_*)
 * tool calls.
 */

import type { ProviderStreamCallbacks } from '@antseed/node';
import {
  RESPONSES_END_STATUS,
  decodeSseEvent,
  encodeSseEvent,
  plainBodyToSseEvents,
  readEnding,
  rewriteSseData,
  unwrapResponsesEnvelope,
  type DecodedSseEvent,
} from './sse-parser.js';
import {
  isInternalToolName,
  isStoredResponse,
  reasonWithoutCalls,
  stripInternalToolCalls,
  type RequestFormat,
} from './tools.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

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

/** A line that says something: neither blank nor a comment. */
const CONTENT_LINE = /^[ \t]*[^:\s]/m;
const SSE_FIELD = /^(?:data|event|id|retry)(?=:|$)/m;
const JSON_OR_HTML_START = /^\s*[{[<]/;

/**
 * Whether an answer is a plain body rather than an SSE stream, or undefined while its events
 * do not tell. An event may hold fields that SSE does not know, which clients skip. So other
 * text counts as a plain body only if no blank line ends it.
 */
function detectPlainBody(raw: string): boolean | undefined {
  if (JSON_OR_HTML_START.test(raw)) return true;
  if (SSE_FIELD.test(raw)) return false;
  return CONTENT_LINE.test(raw) && !SSE_EVENT_DELIMITER.test(raw) ? true : undefined;
}

/** The events that stream the text of an item's content part. */
const TEXT_DELTA = /^response\.(?:output_text|refusal|reasoning_text)\.delta$/;

/** An item of a Responses API output, of which any field may be missing. */
interface OutputItem extends Record<string, unknown> {
  content?: unknown;
}

/** One round of the agent loop, as the buyer's stream sees it. Close it with `join` or `finish`. */
export interface BuyerStreamRound {
  /** Take the next bytes of the provider's answer: a piece of an SSE stream, or a plain body. */
  pushData: (data: Uint8Array) => void;
  /** Whether the provider sent any data for this round. */
  hasData: () => boolean;
  hasInternalCall: () => boolean;
  /** Close a round that another one follows. */
  join: () => void;
  /** Close the last round, and the buyer's stream with it. */
  finish: () => void;
}

/**
 * Forward the streams of all rounds to the buyer as one response. The returned function
 * starts a round. Events of internal calls are left out; everything else goes out as it
 * comes, except that a round with an internal call holds back its end until it is closed.
 * A round that answers with a plain body goes out as the events of a stream.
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
  let roundCount = 0;
  let firstResponseId: string | undefined;
  let lastSequence = -1;
  /** The finished visible Responses items of all rounds, by buyer-facing index. */
  const doneItems: unknown[] = [];

  return () => {
    const isFirstRound = roundCount++ === 0;
    const eventBuffer = createSseEventBuffer();
    /** Buyer-facing index by upstream index; undefined for an internal call. */
    const indexes = new Map<unknown, number | undefined>();
    const upstreamIndexById = new Map<unknown, unknown>();
    /** The content parts of Responses items that were opened, and whether their text was sent. */
    const partHasText = new Map<string, boolean>();
    /** The events from the round's end on, if it has an internal call. */
    const heldEvents: DecodedSseEvent[] = [];
    let hasData = false;
    let isPlainBody: boolean | undefined;
    let hasInternalCall = false;
    let hasBuyerCall = false;

    const buyerIndex = (index: unknown): number | undefined => {
      if (!indexes.has(index)) indexes.set(index, nextIndex++);
      return indexes.get(index);
    };

    /** The upstream index of the item that a Responses event is about, or its ID if it has none. */
    const upstreamItemIndex = ({ output_index: index, item_id: itemId, item }: Record<string, unknown>): unknown => {
      const id = (item as OutputItem | undefined)?.id ?? itemId;
      const known = index ?? upstreamIndexById.get(id) ?? id;
      if (id) upstreamIndexById.set(id, known);
      return known;
    };

    const noteCall = (name: unknown, index: unknown): void => {
      if (isInternalToolName(name)) {
        hasInternalCall = true;
        indexes.set(index, undefined);
      } else if (name) {
        hasBuyerCall = true;
      }
    };

    /**
     * The items in the output of a whole response, each with its upstream index. The output may
     * also hold items that were never streamed, which move the others to later places. Such an
     * item stands for its own index if its place is that of another one in the list.
     */
    const listOutput = (payload: Record<string, unknown>): [index: unknown, item: OutputItem][] => {
      const { output } = unwrapResponsesEnvelope(payload);
      if (!Array.isArray(output)) return [];
      const items = output as (OutputItem | null)[];
      const streamedIndexes = new Set(items.map(item => upstreamIndexById.get(item?.id)));
      return items.flatMap((item, position) =>
        (item ? [[upstreamIndexById.get(item.id) ?? (streamedIndexes.has(position) ? item : position), item]] : []));
    };

    /** Note the tool calls that an event starts, or holds in a whole response. */
    const noteCalls = ({ type, payload, chat }: DecodedSseEvent): void => {
      if (!payload) return;
      if (chat) {
        for (const call of chat.toolCalls) noteCall(call.function?.name, call.index);
      } else if (format === 'anthropic') {
        const block = payload.content_block as { type?: string; name?: unknown } | undefined;
        if (type === 'content_block_start' && block?.type === 'tool_use') noteCall(block.name, payload.index);
      } else {
        const item = payload.item as OutputItem | undefined;
        const items = item ? [[upstreamItemIndex(payload), item] as const] : listOutput(payload);
        for (const [index, { type: itemType, name }] of items) {
          if (itemType === 'function_call') noteCall(name, index);
        }
      }
    };

    /** The reason to stop, which must not speak of tool calls that the buyer cannot see. */
    const visibleReason = <T>(reason: T): T | string =>
      (hasInternalCall && !hasBuyerCall ? reasonWithoutCalls(reason) : reason);

    /** Whether the buyer's last event lists other items than upstream's, so each must have been streamed. */
    const rewritesOutput = (): boolean => hasInternalCall || !isFirstRound || !!isPlainBody;

    // Each of these gives what the buyer may see of an event, or undefined when nothing is left.

    const toBuyerChatEvent = (
      { raw, payload, chat }: DecodedSseEvent, finishReason = visibleReason(chat?.choice?.finish_reason),
    ): string | undefined => {
      if (!payload || !chat?.choice) return raw;
      const { choice, toolCalls } = chat;
      let changed = finishReason !== choice.finish_reason;
      const visibleCalls: typeof toolCalls = [];
      for (const call of toolCalls) {
        const index = buyerIndex(call.index);
        if (index !== call.index) changed = true;
        if (index !== undefined) visibleCalls.push({ ...call, index });
      }
      if (!changed) return raw;

      const { tool_calls: _toolCalls, ...delta } = choice.delta ?? {};
      if (visibleCalls.length > 0) delta.tool_calls = visibleCalls;
      else if (Object.keys(delta).length === 0 && !finishReason) return undefined;
      const [, ...otherChoices] = payload.choices as unknown[];
      return rewriteSseData(raw, {
        ...payload, choices: [{ ...choice, delta, finish_reason: finishReason }, ...otherChoices],
      });
    };

    const toBuyerAnthropicEvent = (raw: string, type: string, payload: Record<string, unknown>): string | undefined => {
      if (type.startsWith('content_block_')) {
        const index = buyerIndex(payload.index);
        if (index === undefined) return undefined;
        return index === payload.index ? raw : rewriteSseData(raw, { ...payload, index });
      }
      const delta = payload.delta as { stop_reason?: unknown } | undefined;
      const stopReason = visibleReason(delta?.stop_reason);
      if (stopReason === delta?.stop_reason) return raw;
      return rewriteSseData(raw, { ...payload, delta: { ...delta, stop_reason: stopReason } });
    };

    const toBuyerResponsesEvent = (raw: string, type: string, payload: Record<string, unknown>): string | undefined => {
      const { item, sequence_number: sequence } = payload;
      const changes: Record<string, unknown> = {};

      if (item || 'item_id' in payload || 'output_index' in payload) {
        const index = buyerIndex(upstreamItemIndex(payload));
        if (index === undefined) return undefined;
        if (index !== payload.output_index) changes.output_index = index;
        if (type === 'response.output_item.done') doneItems[index] = item;
        const part = `${index}/${(payload.content_index as number | undefined) ?? 0}`;
        if (TEXT_DELTA.test(type)) partHasText.set(part, true);
        else if (type === 'response.content_part.added') partHasText.set(part, false);
      }
      // Once upstream numbers its events, those of our own get a number too.
      if (typeof sequence === 'number' || lastSequence >= 0) {
        lastSequence = Math.max(typeof sequence === 'number' ? sequence : 0, lastSequence + 1);
        if (lastSequence !== sequence) changes.sequence_number = lastSequence;
      }

      const isEnd = RESPONSES_END_STATUS.has(type);
      if (isEnd || START_TYPES.has(type)) {
        const upstream = unwrapResponsesEnvelope(payload);
        let response = upstream;
        if (isEnd && rewritesOutput()) {
          response = { ...stripInternalToolCalls(upstream, format), output: doneItems.filter(Boolean) };
        }
        if (typeof upstream.id === 'string') {
          firstResponseId ??= upstream.id;
          const keepsOwnId = isEnd && isStoredResponse(upstream, storeRequested);
          if (upstream.id !== firstResponseId && !keepsOwnId) response = { ...response, id: firstResponseId };
        }
        if (response !== upstream) Object.assign(changes, upstream === payload ? response : { response });
      }
      return Object.keys(changes).length > 0 ? rewriteSseData(raw, { ...payload, ...changes }) : raw;
    };

    const toBuyerEvent = (event: DecodedSseEvent): string | undefined => {
      const { raw, type, payload } = event;
      if (!payload) return raw;
      if (START_TYPES.has(type)) {
        if (startsSent.has(type)) return undefined;
        startsSent.add(type);
      }
      if (format === 'openai') return toBuyerChatEvent(event);
      return format === 'anthropic' ? toBuyerAnthropicEvent(raw, type, payload) : toBuyerResponsesEvent(raw, type, payload);
    };

    const send = (raw: string | undefined): void => {
      if (raw) onResponseChunk({ requestId, data: encoder.encode(raw), done: false });
    };

    const sendEvent = (event: DecodedSseEvent): void => {
      if (event.type === 'response.output_item.done' && event.payload) sendMissingParts(event.payload);
      else if (RESPONSES_END_STATUS.has(event.type) && event.payload && rewritesOutput()) sendMissingItems(event.payload);
      send(toBuyerEvent(event));
    };

    const sendNew = (payload: { type: string } & Record<string, unknown>): void =>
      sendEvent({ raw: encodeSseEvent(payload), type: payload.type, payload });

    /**
     * Stream the text of a finished Responses item that upstream sent only with the whole item.
     * The buyer's adapter skips such text once any round has streamed some.
     */
    const sendMissingParts = (payload: Record<string, unknown>): void => {
      const item = payload.item as OutputItem | undefined;
      const index = upstreamItemIndex(payload);
      const parts = Array.isArray(item?.content) ? item.content as (Record<string, unknown> | null)[] : [];
      if (!indexes.has(index)) {
        const content = parts.length > 0 ? { content: [] } : {};
        sendNew({ type: 'response.output_item.added', output_index: index, item: { ...item, status: 'in_progress', ...content } });
      }
      for (const [contentIndex, part] of parts.entries()) {
        const event = `response.${part?.type as string}`;
        const field = part?.type === 'refusal' ? 'refusal' : 'text';
        const hasText = partHasText.get(`${buyerIndex(index)}/${contentIndex}`);
        if (!part?.[field] || hasText || !TEXT_DELTA.test(`${event}.delta`)) continue;
        const place = { item_id: item?.id, output_index: index, content_index: contentIndex };
        if (hasText === undefined) sendNew({ type: 'response.content_part.added', ...place, part: { ...part, [field]: '' } });
        sendNew({ type: `${event}.delta`, ...place, delta: part[field] });
        if (hasText === undefined) {
          sendNew({ type: `${event}.done`, ...place, [field]: part[field] });
          sendNew({ type: 'response.content_part.done', ...place, part });
        }
      }
    };

    /** Finish the items that upstream sent only in its last event, or never finished before it. */
    const sendMissingItems = (payload: Record<string, unknown>): void => {
      // Events that name no item cannot be told apart, so any of these may have been sent.
      if (indexes.has(undefined)) return;
      for (const [index, item] of listOutput(payload)) {
        const sentIndex = indexes.get(index);
        const isOpen = sentIndex !== undefined && !doneItems[sentIndex];
        if (isOpen || !indexes.has(index)) sendNew({ type: 'response.output_item.done', output_index: index, item });
      }
    };

    const forwardEvent = (raw: string): void => {
      const event = decodeSseEvent(raw, format);
      noteCalls(event);
      if (heldEvents.length > 0 || (hasInternalCall && readEnding(event, format) === 'finished')) heldEvents.push(event);
      else sendEvent(event);
    };

    /** Forward one event, or the whole of a plain body, which has no blank lines if it is JSON. */
    const forward = (raw: string): void => {
      if (isPlainBody) return;
      isPlainBody ??= detectPlainBody(raw);
      if (isPlainBody) plainBodyToSseEvents(raw, format).forEach(forwardEvent);
      else forwardEvent(raw);
    };

    return {
      // Partial events stay buffered, so the buyer only ever gets whole ones.
      pushData: (data) => {
        if (data.length > 0) hasData = true;
        eventBuffer.push(data).forEach(forward);
      },
      hasData: () => hasData,
      hasInternalCall: () => hasInternalCall,
      join: () => {
        eventBuffer.flush().forEach(forward);
        const [end] = heldEvents;
        if (!end?.payload) return;
        if (format === 'openai-responses') sendMissingItems(end.payload);
        // The chunk that ends the round may also hold text. Send it without the end.
        else if (end.chat?.choice?.delta?.content) send(toBuyerChatEvent(end, null));
      },
      finish: () => {
        eventBuffer.flush().forEach(forward);
        heldEvents.forEach(sendEvent);
        onResponseChunk({ requestId, data: new Uint8Array(0), done: true });
      },
    };
  };
}

/** Take the internal tool calls out of the whole body of one response, SSE or JSON. */
export function removeInternalCalls(body: Uint8Array, format: RequestFormat): Uint8Array {
  try {
    const response = JSON.parse(decoder.decode(body)) as Record<string, unknown>;
    return encoder.encode(JSON.stringify(stripInternalToolCalls(response, format)));
  } catch { /* not JSON, so an SSE stream */ }
  const parts: Uint8Array[] = [];
  const round = createBuyerStreamForwarder(format, '', false, ({ data }) => { parts.push(data); })();
  round.pushData(body);
  round.finish();
  return Buffer.concat(parts);
}
