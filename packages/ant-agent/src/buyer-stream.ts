/**
 * Forwards the agent loop's rounds as one buyer response, without the internal (antseed_*)
 * tool calls.
 */

import type { ProviderStreamCallbacks } from '@antseed/node';
import {
  RESPONSES_END_STATUS,
  SSE_EVENT_DELIMITER,
  decodeSseEvent,
  encodeSseEvent,
  haveSameContent,
  plainBodyToSseEvents,
  readEnding,
  rewriteSseData,
  unwrapResponsesEnvelope,
  type DecodedSseEvent,
  type OutputItem,
} from './sse-parser.js';
import {
  isInternalToolName,
  keepFinishedChoices,
  readStoreSetting,
  reasonWithoutCalls,
  restoreBuyerRequest,
  stripInternalToolCalls,
  type RequestFormat,
} from './tools.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A line that says something: neither blank nor a comment. */
const CONTENT_LINE = /^[ \t]*[^:\s]/m;
const SSE_FIELD = /^(?:data|event|id|retry)(?=[:\r\n])/m;
const HTML_START = /^\s*<(?:!doctype|html)\b/i;

/**
 * Re-frame raw network chunks into complete SSE events.
 *
 * Network chunk boundaries don't align with SSE event boundaries, so a chunk
 * can end in the middle of an event. Suppression and message-envelope checks
 * must only ever see (and forward) whole events: buffering partial events
 * across chunks prevents a truncated event from reaching the buyer and a
 * legitimate event tail from being glued to (or dropped with) the next chunk.
 *
 * An answer may also be a plain body, which can hold blank lines and must not be split. A
 * stream may start with fields that SSE does not know, which clients skip. So the text from
 * the first line that says something waits for a known field. If none comes, it is plain.
 */
function createSseEventBuffer(): { push: (data: Uint8Array) => string[]; flush: () => string[]; isPlainBody: () => boolean } {
  const streamDecoder = new TextDecoder();
  let buffer = '';
  let isStream = false;
  let isPlainBody = false;

  function drain(final: boolean): string[] {
    const events: string[] = [];
    for (;;) {
      const match = SSE_EVENT_DELIMITER.exec(buffer);
      if (!match) break;
      const end = match.index + match[0].length;
      // A trailing CR may be the first half of a CRLF split across chunks;
      // wait for the next chunk so its LF stays with this event.
      if (!final && end === buffer.length && buffer.endsWith('\r')) break;
      isStream ||= SSE_FIELD.test(buffer) && !HTML_START.test(buffer);
      if (!isStream && CONTENT_LINE.test(buffer.slice(0, end))) break;
      events.push(buffer.slice(0, end));
      buffer = buffer.slice(end);
    }
    if (final && buffer.length > 0) {
      isPlainBody = !isStream && CONTENT_LINE.test(buffer) && (HTML_START.test(buffer) || !SSE_FIELD.test(buffer));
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
    isPlainBody: () => isPlainBody,
  };
}

/** The events that open a response, each sent to the buyer once however many rounds run. */
const START_TYPES = new Set(['message_start', 'response.created', 'response.queued', 'response.in_progress']);

/** The field that holds the text of a Responses content part, by the part's type. */
const PART_TEXT_FIELD = new Map<unknown, 'text' | 'refusal'>([
  ['output_text', 'text'],
  ['refusal', 'refusal'],
  ['reasoning_text', 'text'],
]);

/** Whether two items differ in a field that both have. */
function isOtherValue(a: unknown, b: unknown): boolean {
  return a !== undefined && b !== undefined && a !== b;
}

/** Whether a Chat Completions delta says something, such as text or reasoning. */
function hasContent(delta: Record<string, unknown>): boolean {
  return Object.entries(delta).some(([field, value]) =>
    field !== 'role' && value != null && value !== '' && !(Array.isArray(value) && value.length === 0));
}

/** The type of the content part that a Responses event is about, if it is about one. */
function readPartType({ type, payload }: DecodedSseEvent): string | undefined {
  const [, kind, step] = type.split('.');
  if (kind === 'content_part') return (payload?.part as { type?: string } | undefined)?.type;
  return PART_TEXT_FIELD.has(kind) && (step === 'delta' || step === 'done') ? kind : undefined;
}

/** What the forwarder needs to know of the buyer's request, as it was before the agent added to it. */
export interface BuyerRequest {
  format: RequestFormat;
  requestId: string;
  body: Record<string, unknown>;
}

/** One round of the agent loop, as the buyer's stream sees it. Close it with `join` or `finish`. */
export interface BuyerStreamRound {
  /** Take the next bytes of the provider's answer: a piece of an SSE stream, or a plain body. */
  pushData: (data: Uint8Array) => void;
  /** Whether the provider sent any data for this round. */
  hasData: () => boolean;
  /** Whether the provider's answer holds something of the agent's that the buyer must not get. */
  hidesData: () => boolean;
  /** Close a round that another one follows, which answers for all but the finished Chat Completions choices. */
  join: (finishedChoices?: ReadonlyMap<number, unknown>) => void;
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
 * its events, and ends with the output of all rounds. A response that is stored, or may be,
 * ends with its own ID instead: upstream keeps the answer only under the ID of the last round.
 *
 * Clients of a Responses stream can only add text to an item and a content part that were
 * announced, so the buyer gets those announcements even if upstream left them out.
 */
export function createBuyerStreamForwarder(
  { format, requestId, body: buyerBody }: BuyerRequest,
  onResponseChunk: ProviderStreamCallbacks['onResponseChunk'],
): () => BuyerStreamRound {
  const startsSent = new Set<string>();
  /** The next buyer-facing index, by Chat Completions choice. The other formats have no choices and use 0. */
  const nextIndexes = new Map<number, number>();
  /** The Chat Completions choices that earlier rounds finished. What later rounds say for them is left out. */
  const closedChoices = new Set<number>();
  let roundCount = 0;
  let firstResponseId: string | undefined;
  let lastSequence = -1;
  /** The finished visible Responses items of all rounds, by buyer-facing index. */
  const doneItems: OutputItem[] = [];

  return () => {
    const isFirstRound = roundCount++ === 0;
    const eventBuffer = createSseEventBuffer();
    /** Buyer-facing index by upstream index, or by `callKey`; undefined for an internal call. */
    const indexes = new Map<unknown, number | undefined>();
    const upstreamIndexById = new Map<unknown, unknown>();
    /** The IDs of the items that came without an index at first, by the index they got later. */
    const lateIndexes = new Map<unknown, unknown>();
    /** The last that was streamed of each Responses item, by upstream index. */
    const streamedItems = new Map<unknown, { item: OutputItem; isDone: boolean }>();
    /** The upstream indexes of the Responses items that the buyer was told of. */
    const announced = new Set<unknown>();
    /** The types of the events that the buyer got about each content part of a Responses item. */
    const partEvents = new Map<string, Set<string>>();
    /** The events from the round's end on, if it has an internal call. */
    const heldEvents: DecodedSseEvent[] = [];
    let hasData = false;
    /** The Chat Completions choices, or 0 in other formats, that made an internal call and one of the buyer's. */
    const internalCallers = new Set<number>();
    const buyerCallers = new Set<number>();
    let hasAgentRequest = false;
    /** Whether upstream sent events about a Responses item before it announced the item. */
    let hasUnannouncedItem = false;

    const buyerIndex = (index: unknown, choice = 0): number | undefined => {
      if (!indexes.has(index)) {
        const next = nextIndexes.get(choice) ?? 0;
        indexes.set(index, next);
        nextIndexes.set(choice, next + 1);
      }
      return indexes.get(index);
    };

    /** Each choice of a Chat Completions chunk numbers its calls from zero. */
    const callKey = (choice: number, call: number): string => `${choice}/${call}`;

    /** The upstream index of the item that a Responses event is about, or its ID if that came without one at first. */
    const upstreamItemIndex = (
      { type, output_index: index, item_id: itemId, item }: Record<string, unknown>,
    ): unknown => {
      const id = (item as OutputItem | undefined)?.id ?? itemId;
      const early = upstreamIndexById.get(id);
      if (id && early === id && index !== undefined) lateIndexes.set(index, id);
      const known = lateIndexes.get(index) ?? index ?? early ?? id;
      if (id) upstreamIndexById.set(id, known);
      if (item) streamedItems.set(known, { item: item as OutputItem, isDone: type === 'response.output_item.done' });
      return known;
    };

    const noteCall = (name: unknown, index: unknown, choice = 0): void => {
      if (isInternalToolName(name)) {
        internalCallers.add(choice);
        indexes.set(index, undefined);
      } else if (name) {
        buyerCallers.add(choice);
      }
    };

    /**
     * The items in the output of a whole response, each with its upstream index. The output may
     * also hold items that were never streamed, which move the others to later places. So an item
     * with an unknown ID has the index of its place only if no other item was streamed there.
     */
    const listOutput = (payload: Record<string, unknown>): [index: unknown, item: OutputItem][] => {
      const { output } = unwrapResponsesEnvelope(payload);
      if (!Array.isArray(output)) return [];
      const items = output as (OutputItem | null)[];
      const streamedIndexes = new Set(items.map(item => upstreamIndexById.get(item?.id)));
      return items.flatMap((item, position): [unknown, OutputItem][] => {
        if (!item) return [];
        const streamedIndex = upstreamIndexById.get(item.id);
        if (streamedIndex !== undefined) return [[streamedIndex, item]];
        const place = lateIndexes.get(position) ?? position;
        const streamed = streamedItems.get(place);
        const isOtherItem = streamedIndexes.has(place) || (streamed !== undefined && (streamed.item.type !== item.type
          || isOtherValue(streamed.item.name, item.name) || isOtherValue(streamed.item.call_id, item.call_id)
          || (streamed.isDone && !!item.id && !!streamed.item.id && !haveSameContent(streamed.item, item))));
        return [[isOtherItem ? item : place, item]];
      });
    };

    /** Note the tool calls that an event starts, or holds in a whole response. */
    const noteCalls = ({ type, payload, choices }: DecodedSseEvent): void => {
      if (!payload) return;
      if (choices) {
        for (const { index, toolCalls } of choices) {
          for (const call of toolCalls) noteCall(call.function?.name, callKey(index, call.index), index);
        }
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
    const visibleReason = <T>(reason: T, choice = 0): T | string =>
      (internalCallers.has(choice) && !buyerCallers.has(choice) ? reasonWithoutCalls(reason) : reason);

    /** Whether the buyer's last event lists other items than upstream's, so each must have been streamed. */
    const rewritesOutput = (): boolean => internalCallers.size > 0 || !isFirstRound || eventBuffer.isPlainBody();

    // Each of these gives what the buyer may see of an event, or undefined when nothing is left.

    /** With `finishedChoices` the event does not say that any other choice ends. */
    const toBuyerChatEvent = (
      { raw, payload, choices = [] }: DecodedSseEvent, finishedChoices?: ReadonlyMap<number, unknown>,
    ): string | undefined => {
      let changed = false;
      const visibleChoices = choices.flatMap(({ index: choiceIndex, choice, toolCalls }) => {
        if (closedChoices.has(choiceIndex)) {
          changed = true;
          return [];
        }
        const keepsEnd = !finishedChoices || finishedChoices.has(choiceIndex);
        const finishReason = keepsEnd ? visibleReason(choice.finish_reason, choiceIndex) : null;
        let keepsCalls = true;
        const visibleCalls = toolCalls.flatMap((call) => {
          const index = buyerIndex(callKey(choiceIndex, call.index), choiceIndex);
          if (index !== call.index) keepsCalls = false;
          return index === undefined ? [] : [{ ...call, index }];
        });
        if (keepsCalls && finishReason === choice.finish_reason) return [choice];

        changed = true;
        const { tool_calls: _toolCalls, ...delta } = choice.delta ?? {};
        if (visibleCalls.length > 0) delta.tool_calls = visibleCalls;
        else if (!finishReason && !(keepsEnd ? Object.keys(delta).length > 0 : hasContent(delta))) return [];
        return [{ ...choice, delta, finish_reason: finishReason }];
      });
      if (!changed) return raw;
      return visibleChoices.length > 0 ? rewriteSseData(raw, { ...payload, choices: visibleChoices }) : undefined;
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

    const partKey = (index: number | undefined, payload: Record<string, unknown>): string =>
      `${index}/${(payload.content_index as number | undefined) ?? 0}`;

    const toBuyerResponsesEvent = (event: DecodedSseEvent, payload: Record<string, unknown>): string | undefined => {
      const { raw, type } = event;
      const { item, sequence_number: sequence } = payload;
      const changes: Record<string, unknown> = {};

      if (item || 'item_id' in payload || 'output_index' in payload) {
        const upstreamIndex = upstreamItemIndex(payload);
        const index = buyerIndex(upstreamIndex);
        if (index === undefined) return undefined;
        if (index !== payload.output_index) changes.output_index = index;
        if (type === 'response.output_item.added') announced.add(upstreamIndex);
        else if (type === 'response.output_item.done') doneItems[index] = item as OutputItem;
        else if (readPartType(event)) {
          const key = partKey(index, payload);
          partEvents.set(key, (partEvents.get(key) ?? new Set()).add(type));
        }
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
          const keepsOwnId = isEnd && readStoreSetting(upstream, buyerBody) !== false;
          if (upstream.id !== firstResponseId && !keepsOwnId) response = { ...response, id: firstResponseId };
        }
        const restored = restoreBuyerRequest(response, buyerBody);
        if (restored !== response) hasAgentRequest = true;
        response = restored;
        if (response !== upstream) Object.assign(changes, upstream === payload ? response : { response });
      }
      // Once upstream numbers its events, those of our own get a number too. A response sent flat
      // brings the number of its event along, so this comes last.
      if (typeof sequence === 'number' || lastSequence >= 0) {
        lastSequence = Math.max(typeof sequence === 'number' ? sequence : 0, lastSequence + 1);
        if (lastSequence !== sequence) changes.sequence_number = lastSequence;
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
      return format === 'anthropic' ? toBuyerAnthropicEvent(raw, type, payload) : toBuyerResponsesEvent(event, payload);
    };

    const send = (raw: string | undefined): void => {
      if (raw) onResponseChunk({ requestId, data: encoder.encode(raw), done: false });
    };

    const sendEvent = (event: DecodedSseEvent): void => {
      const { type, payload } = event;
      if (format === 'openai-responses' && payload) {
        if (type === 'response.output_item.done') sendMissingParts(payload);
        else if (RESPONSES_END_STATUS.has(type)) {
          if (rewritesOutput() || hasUnannouncedItem) sendMissingItems(payload);
        } else if (!announceItem(event, payload)) return;
      }
      send(toBuyerEvent(event));
    };

    const sendNew = (payload: { type: string } & Record<string, unknown>): void =>
      sendEvent({ raw: encodeSseEvent(payload), type: payload.type, payload });

    /**
     * Tell the buyer of the item and the content part that a Responses event is about, if upstream
     * did not. Returns false if the event must not go out. It may repeat such an announcement. Or
     * its item is unknown and could be an internal call; then the buyer gets the item once it is done.
     */
    const announceItem = (event: DecodedSseEvent, payload: Record<string, unknown>): boolean => {
      if (!('item_id' in payload || 'output_index' in payload)) return true;
      const index = upstreamItemIndex(payload);
      if (indexes.has(index) && buyerIndex(index) === undefined) return true;
      if (event.type === 'response.output_item.added') return index === undefined || !announced.has(index);
      const partType = readPartType(event);
      if (!announced.has(index)) {
        hasUnannouncedItem = true;
        if (!partType) return false;
        const kind = partType === 'reasoning_text' ? { type: 'reasoning', summary: [] } : { type: 'message', role: 'assistant' };
        const item = { id: payload.item_id, ...kind, status: 'in_progress', content: [] };
        sendNew({ type: 'response.output_item.added', output_index: index, item });
      }
      if (event.type === 'response.content_part.added') return !partEvents.has(partKey(buyerIndex(index), payload));
      const field = PART_TEXT_FIELD.get(partType);
      if (field) {
        const { item_id, content_index = 0, part = { type: partType, [field]: payload[field] ?? '' } } = payload;
        sendPartEvents({ item_id, output_index: index, content_index }, part as Record<string, unknown>, event.type);
      }
      return true;
    };

    /** Send the events of a Responses content part that the buyer did not get, or only those that come before `end`. */
    const sendPartEvents = (place: Record<string, unknown>, part: Record<string, unknown>, end?: string): void => {
      const field = PART_TEXT_FIELD.get(part.type);
      const sent = partEvents.get(partKey(buyerIndex(place.output_index), place));
      if (!field || sent?.has('response.content_part.done')) return;
      const text = part[field];
      for (const event of [
        { type: 'response.content_part.added', ...place, part: { ...part, [field]: '' } },
        { type: `response.${part.type as string}.delta`, ...place, delta: text },
        { type: `response.${part.type as string}.done`, ...place, [field]: text },
        { type: 'response.content_part.done', ...place, part },
      ]) {
        if (event.type === end) return;
        if (!sent?.has(event.type) && (text || !('delta' in event))) sendNew(event);
      }
    };

    /**
     * Stream what upstream sent of a finished Responses item only with the whole item. The
     * buyer's adapter skips the text in there once any round has streamed some.
     */
    const sendMissingParts = (payload: Record<string, unknown>): void => {
      const item = payload.item as OutputItem | undefined;
      const index = upstreamItemIndex(payload);
      const parts = Array.isArray(item?.content) ? item.content as (Record<string, unknown> | null)[] : [];
      if (!announced.has(index)) {
        const content = parts.length > 0 ? { content: [] } : {};
        sendNew({ type: 'response.output_item.added', output_index: index, item: { ...item, status: 'in_progress', ...content } });
      }
      for (const [content_index, part] of parts.entries()) {
        if (part) sendPartEvents({ item_id: item?.id, output_index: index, content_index }, part);
      }
    };

    /**
     * Finish the items that upstream sent only in its last event, or never finished before it.
     * That event may also add to an item that was finished, such as the encrypted reasoning.
     */
    const sendMissingItems = (payload: Record<string, unknown>): void => {
      // Events that name no item cannot be told apart, so any of these may have been sent.
      if (indexes.has(undefined)) return;
      for (const [index, item] of listOutput(payload)) {
        const sentIndex = indexes.get(index);
        if (indexes.has(index) && sentIndex === undefined) continue;
        const sent = sentIndex === undefined ? undefined : doneItems[sentIndex];
        // The buyer knows the item by its first ID.
        if (sent) doneItems[sentIndex!] = { ...sent, ...item, id: sent.id ?? item.id };
        else sendNew({ type: 'response.output_item.done', output_index: index, item });
      }
    };

    const forwardEvent = (raw: string): void => {
      const event = decodeSseEvent(raw, format);
      noteCalls(event);
      if (heldEvents.length > 0 || (internalCallers.size > 0 && readEnding(event, format) === 'finished')) heldEvents.push(event);
      else sendEvent(event);
    };

    /** Forward one event, or the whole of a plain body. */
    const forward = (raw: string): void => {
      if (eventBuffer.isPlainBody()) plainBodyToSseEvents(raw, format).forEach(forwardEvent);
      else forwardEvent(raw);
    };

    return {
      // Partial events stay buffered, so the buyer only ever gets whole ones.
      pushData: (data) => {
        if (data.length > 0) hasData = true;
        eventBuffer.push(data).forEach(forward);
      },
      hasData: () => hasData,
      hidesData: () => internalCallers.size > 0 || hasAgentRequest,
      join: (finishedChoices = new Map()) => {
        eventBuffer.flush().forEach(forward);
        const [end] = heldEvents;
        if (format === 'openai-responses' && end?.payload) sendMissingItems(end.payload);
        // The chunk that ends a choice may also hold text or reasoning, and other choices may go on after it.
        for (const event of heldEvents) {
          if (event.choices?.length) send(toBuyerChatEvent(event, finishedChoices));
        }
        for (const index of finishedChoices.keys()) closedChoices.add(index);
      },
      finish: () => {
        eventBuffer.flush().forEach(forward);
        heldEvents.forEach(sendEvent);
        onResponseChunk({ requestId, data: new Uint8Array(0), done: true });
      },
    };
  };
}

/** Take the agent's tool calls and request out of the whole body of one response, SSE or JSON. */
export function hideAgentData(
  body: Uint8Array, request: BuyerRequest, finishedChoices?: ReadonlyMap<number, unknown>,
): Uint8Array {
  try {
    const response = JSON.parse(decoder.decode(body)) as Record<string, unknown>;
    return encoder.encode(JSON.stringify(toBuyerResponse(response, request, finishedChoices)));
  } catch { /* not JSON, so an SSE stream */ }
  const parts: Uint8Array[] = [];
  const round = createBuyerStreamForwarder(request, ({ data }) => { parts.push(data); })();
  round.pushData(body);
  round.finish();
  return Buffer.concat(parts);
}

/** What the buyer may see of a whole response, with the Chat Completions choices that earlier rounds finished. */
export function toBuyerResponse(
  response: Record<string, unknown>, { format, body }: BuyerRequest, finishedChoices: ReadonlyMap<number, unknown> = new Map(),
): Record<string, unknown> {
  const stripped = stripInternalToolCalls(keepFinishedChoices(response, finishedChoices), format);
  return format === 'openai-responses' ? restoreBuyerRequest(stripped, body) : stripped;
}
