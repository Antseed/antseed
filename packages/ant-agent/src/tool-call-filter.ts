/**
 * Removes tool calls from the SSE events forwarded to the buyer.
 *
 * Dropping the buyer's tool definitions from the request is not enough. A
 * model can call a tool that the buyer's prompt merely names, and the buyer's
 * app runs whatever tool call it receives. The filter works on whole SSE
 * events (the agent loop re-frames network chunks first) and keeps state for
 * one upstream call, so create one per call.
 */

import {
  type RequestFormat,
  TOOL_PREFIX,
  DROPPED_TOOL_CALL_NOTICE,
  UNFINISHED_ANSWER_NOTICE,
  hasText,
  isBuyerResponsesCall,
  isInternalChatCall,
  isInternalResponsesCall,
  isResponsesCallItem,
  responsesNoticeItem,
} from './tools.js';
import { type Json, rewriteSseEvent, sseEvent, withIndex } from './sse-event.js';

/**
 * Which calls a filter removes:
 * - `buyer`: every call that is not the agent's (`buyerTools: 'drop'`).
 * - `internal`: the agent's own `antseed_*` calls, on a call whose tool calls
 *   the loop will not run.
 * - `all`: both.
 */
export type DroppedCalls = 'buyer' | 'internal' | 'all';

/** Returns the events to forward in place of `event`: none, the event (possibly rewritten), or more. */
export type ToolCallFilter = (event: string) => string[];

function isInternal(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX);
}

/** Whether a filter removes a call, given whether the call is to one of the agent's tools. */
function shouldDropCall(drop: DroppedCalls, internal: boolean): boolean {
  return drop === 'all' || drop === (internal ? 'internal' : 'buyer');
}

/**
 * The text sent when removing calls left the buyer nothing to read. An agent
 * call is only removed on a call whose tool calls the loop will not run.
 */
function noticeFor(droppedInternalCall: boolean): string {
  return droppedInternalCall ? UNFINISHED_ANSWER_NOTICE : DROPPED_TOOL_CALL_NOTICE;
}

/** Position of a kept item once the dropped ones before it are gone. */
function shifted(index: number, dropped: Set<number>): number {
  let before = 0;
  for (const d of dropped) if (d < index) before++;
  return index - before;
}

function renumber(data: Json, key: 'index' | 'output_index', dropped: Set<number>): Json {
  const index = data[key];
  return typeof index === 'number' ? withIndex(data, key, shifted(index, dropped)) : data;
}

/**
 * Returns the payload to forward, the same object when unchanged, or null to
 * drop the event. Whole events to send first are pushed to `before`.
 */
type PayloadFilter = (data: Json, eventName: string, before: string[]) => Json | null;

function anthropicFilter(drop: DroppedCalls): PayloadFilter {
  const dropped = new Set<number>();
  let keptToolUse = 0;
  let droppedInternalCall = false;
  let sawText = false;
  let blocksForwarded = 0;

  return (data, eventName, before) => {
    const type = typeof data.type === 'string' ? data.type : eventName;

    if (type === 'content_block_start') {
      const block = data.content_block as { type?: unknown; name?: unknown; text?: unknown } | undefined;
      if (block?.type === 'tool_use') {
        const internal = isInternal(block.name);
        if (shouldDropCall(drop, internal)) {
          if (typeof data.index === 'number') dropped.add(data.index);
          if (internal) droppedInternalCall = true;
          return null;
        }
        keptToolUse++;
      }
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) sawText = true;
      blocksForwarded++;
      return renumber(data, 'index', dropped);
    }

    if (type === 'content_block_delta' || type === 'content_block_stop') {
      if (typeof data.index === 'number' && dropped.has(data.index)) return null;
      const delta = data.delta as { type?: unknown; text?: unknown } | undefined;
      if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.trim()) sawText = true;
      return renumber(data, 'index', dropped);
    }

    if (type === 'message_delta' && dropped.size > 0 && keptToolUse === 0) {
      if (!sawText) {
        const index = blocksForwarded++;
        sawText = true;
        before.push(
          sseEvent({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }),
          sseEvent({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: noticeFor(droppedInternalCall) } }),
          sseEvent({ type: 'content_block_stop', index }),
        );
      }
      // Only a turn that stopped to call a tool is ended; `max_tokens` and the like stay.
      const delta = data.delta as Json | undefined;
      if (delta?.stop_reason === 'tool_use') {
        return { ...data, delta: { ...delta, stop_reason: 'end_turn' } };
      }
    }

    return data;
  };
}

function openAiFilter(drop: DroppedCalls): PayloadFilter {
  /** `${choice index}:${tool call index}` of every dropped call. */
  const dropped = new Set<string>();
  const keptCalls = new Set<number>();
  const droppedChoices = new Set<number>();
  const droppedInternalChoices = new Set<number>();
  const choicesWithText = new Set<number>();

  return (data, _eventName, before) => {
    const choices = data.choices as { index?: number; delta?: Json; finish_reason?: unknown }[] | undefined;
    if (!Array.isArray(choices)) return data;

    let changed = false;
    let hasPayload = data.usage != null;
    const cleaned = choices.map((choice) => {
      const choiceIndex = choice.index ?? 0;
      let next = choice;

      const calls = choice.delta?.tool_calls as { index?: number; function?: { name?: unknown }; custom?: { name?: unknown } }[] | undefined;
      if (Array.isArray(calls)) {
        const kept = calls.filter((call) => {
          const key = `${choiceIndex}:${call.index ?? 0}`;
          // Only the first chunk of a call carries its name; later ones are matched by index.
          // A function call is named under `function`, a custom tool call under `custom`.
          if (call.function?.name != null || call.custom?.name != null) {
            const internal = isInternalChatCall(call);
            if (shouldDropCall(drop, internal)) {
              dropped.add(key);
              droppedChoices.add(choiceIndex);
              if (internal) droppedInternalChoices.add(choiceIndex);
            }
          }
          if (dropped.has(key)) return false;
          keptCalls.add(choiceIndex);
          return true;
        });
        if (kept.length < calls.length) {
          changed = true;
          const delta: Json = { ...choice.delta };
          if (kept.length > 0) delta.tool_calls = kept;
          else delete delta.tool_calls;
          next = { ...next, delta };
        }
      }

      // The older single-call field. The agent's tools are never sent that way.
      if (drop !== 'internal' && next.delta?.function_call != null) {
        changed = true;
        droppedChoices.add(choiceIndex);
        const delta: Json = { ...next.delta };
        delete delta.function_call;
        next = { ...next, delta };
      }

      if (typeof next.delta?.content === 'string' && next.delta.content.trim()) choicesWithText.add(choiceIndex);

      if (next.finish_reason != null && droppedChoices.has(choiceIndex) && !keptCalls.has(choiceIndex)) {
        if (!choicesWithText.has(choiceIndex)) {
          choicesWithText.add(choiceIndex);
          before.push(`data: ${JSON.stringify({
            ...data,
            choices: [{ index: choiceIndex, delta: { content: noticeFor(droppedInternalChoices.has(choiceIndex)) }, finish_reason: null }],
            usage: undefined,
          })}\n\n`);
        }
        if (next.finish_reason === 'tool_calls' || next.finish_reason === 'function_call') {
          changed = true;
          next = { ...next, finish_reason: 'stop' };
        }
      }

      if (next.finish_reason != null || Object.keys(next.delta ?? {}).length > 0) hasPayload = true;
      return next;
    });

    if (!changed) return data;
    // A chunk that carried nothing but a dropped call has nothing left to say.
    return hasPayload ? { ...data, choices: cleaned } : null;
  };
}

function responsesFilter(drop: DroppedCalls): PayloadFilter {
  const droppedIndexes = new Set<number>();
  const droppedItemIds = new Set<string>();
  let droppedCall = false;
  let droppedInternalCall = false;
  let keptCall = false;
  let sawText = false;
  let itemsForwarded = 0;
  /** Events added minus events dropped so far: what keeps `sequence_number` consecutive. */
  let sequenceShift = 0;

  type Item = { type?: unknown; name?: unknown; id?: unknown; content?: unknown };

  const drops = (item: Item): boolean => {
    const internal = isInternalResponsesCall(item);
    if (internal) return drop !== 'buyer';
    return drop !== 'internal' && isBuyerResponsesCall(item);
  };
  const noteDropped = (item: Item): void => {
    droppedCall = true;
    if (isInternalResponsesCall(item)) droppedInternalCall = true;
  };

  /** Returns as a PayloadFilter does. Events to send first are pushed to `added` as payloads. */
  const filter = (data: Json, type: string, added: Json[]): Json | null => {
    const item = data.item as Item | undefined;
    if ((type === 'response.output_item.added' || type === 'response.output_item.done') && item) {
      if (drops(item)) {
        if (typeof data.output_index === 'number') droppedIndexes.add(data.output_index);
        if (typeof item.id === 'string') droppedItemIds.add(item.id);
        noteDropped(item);
        return null;
      }
      if (type === 'response.output_item.added') itemsForwarded++;
      if (isResponsesCallItem(item)) keptCall = true;
      if (item.type === 'message' && hasText(item.content)) sawText = true;
      return renumber(data, 'output_index', droppedIndexes);
    }

    // Argument deltas and the like belong to an item by output_index or item_id.
    if (typeof data.output_index === 'number' && droppedIndexes.has(data.output_index)) return null;
    if (typeof data.item_id === 'string' && droppedItemIds.has(data.item_id)) return null;

    if (type === 'response.output_text.delta' && typeof data.delta === 'string' && data.delta.trim()) sawText = true;

    // The closing event repeats the whole output. A call can appear there
    // without an item event of its own.
    const response = data.response as Json | undefined;
    if (Array.isArray(response?.output)) {
      const output = response.output as Item[];
      const kept: Json[] = [];
      for (const entry of output) {
        if (drops(entry)) {
          noteDropped(entry);
          continue;
        }
        kept.push(entry);
        if (isResponsesCallItem(entry)) keptCall = true;
        if (entry.type === 'message' && hasText(entry.content)) sawText = true;
      }
      let outputChanged = kept.length !== output.length;
      // Only a completed response gets the notice: an incomplete or failed one keeps its own ending.
      if (type === 'response.completed' && droppedCall && !keptCall && !sawText) {
        const notice = responsesNoticeItem(noticeFor(droppedInternalCall));
        const [part] = notice.content;
        const outputIndex = itemsForwarded++;
        const at = { item_id: notice.id, output_index: outputIndex, content_index: 0 };
        sawText = true;
        added.push(
          { type: 'response.output_item.added', output_index: outputIndex, item: { ...notice, status: 'in_progress', content: [] } },
          { type: 'response.content_part.added', ...at, part: { ...part, text: '' } },
          { type: 'response.output_text.delta', ...at, delta: part.text, logprobs: [] },
          { type: 'response.output_text.done', ...at, text: part.text, logprobs: [] },
          { type: 'response.content_part.done', ...at, part },
          { type: 'response.output_item.done', output_index: outputIndex, item: notice },
        );
        kept.push(notice);
        outputChanged = true;
      }
      if (outputChanged) return { ...data, response: { ...response, output: kept } };
    }

    return renumber(data, 'output_index', droppedIndexes);
  };

  return (data, eventName, before) => {
    const type = typeof data.type === 'string' ? data.type : eventName;
    // An upstream that numbers its events gets consecutive numbers back: the
    // added events are numbered, and the ones after a dropped or added event
    // are renumbered. One that does not number them is left that way.
    const sequence = typeof data.sequence_number === 'number' ? data.sequence_number : null;
    const added: Json[] = [];
    const result = filter(data, type, added);
    for (const event of added) {
      before.push(sseEvent(sequence === null ? event : { type: event.type, sequence_number: sequence + sequenceShift++, ...event }));
    }
    if (result === null) {
      if (sequence !== null) sequenceShift--;
      return null;
    }
    return sequence !== null && sequenceShift !== 0 ? { ...result, sequence_number: sequence + sequenceShift } : result;
  };
}

/**
 * Create a filter for one upstream streaming call. Events that are not JSON
 * (`data: [DONE]`, comments, keep-alives) and events it has no reason to
 * change are returned byte for byte.
 *
 * When removing calls leaves the buyer nothing to read (no text and no call),
 * the filter sends a notice as the answer's text before the event that ends
 * it: DROPPED_TOOL_CALL_NOTICE, or UNFINISHED_ANSWER_NOTICE when an agent call
 * was among them. A Responses stream gets it only when it ends `completed`.
 */
export function createToolCallFilter(format: RequestFormat, drop: DroppedCalls): ToolCallFilter {
  const filter = format === 'openai'
    ? openAiFilter(drop)
    : format === 'openai-responses' ? responsesFilter(drop) : anthropicFilter(drop);

  return (event) => {
    const before: string[] = [];
    const rewritten = rewriteSseEvent(event, (data, eventName) => filter(data, eventName, before));
    return rewritten === null ? before : [...before, rewritten];
  };
}
