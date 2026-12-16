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
  droppedToolCallNoticeItem,
  hasText,
  isBuyerResponsesCall,
  isInternalResponsesCall,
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
  let droppedBuyerCall = false;
  let sawText = false;
  let blocksForwarded = 0;

  return (data, eventName, before) => {
    const type = typeof data.type === 'string' ? data.type : eventName;

    if (type === 'content_block_start') {
      const block = data.content_block as { type?: unknown; name?: unknown; text?: unknown } | undefined;
      if (block?.type === 'tool_use') {
        const internal = isInternal(block.name);
        if (drop === 'all' || (drop === 'internal') === internal) {
          if (typeof data.index === 'number') dropped.add(data.index);
          if (!internal) droppedBuyerCall = true;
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
      if (droppedBuyerCall && !sawText) {
        const index = blocksForwarded++;
        sawText = true;
        before.push(
          sseEvent({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }),
          sseEvent({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: DROPPED_TOOL_CALL_NOTICE } }),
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
  const droppedBuyerChoices = new Set<number>();
  const choicesWithText = new Set<number>();

  return (data, _eventName, before) => {
    const choices = data.choices as { index?: number; delta?: Json; finish_reason?: unknown }[] | undefined;
    if (!Array.isArray(choices)) return data;

    let changed = false;
    let hasPayload = data.usage != null;
    const cleaned = choices.map((choice) => {
      const choiceIndex = choice.index ?? 0;
      let next = choice;

      const calls = choice.delta?.tool_calls as { index?: number; function?: { name?: unknown } }[] | undefined;
      if (Array.isArray(calls)) {
        const kept = calls.filter((call) => {
          const key = `${choiceIndex}:${call.index ?? 0}`;
          // Only the first chunk of a call carries its name; later ones are matched by index.
          if (call.function?.name != null) {
            const internal = isInternal(call.function.name);
            if (drop === 'all' || (drop === 'internal') === internal) {
              dropped.add(key);
              droppedChoices.add(choiceIndex);
              if (!internal) droppedBuyerChoices.add(choiceIndex);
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
        droppedBuyerChoices.add(choiceIndex);
        const delta: Json = { ...next.delta };
        delete delta.function_call;
        next = { ...next, delta };
      }

      if (typeof next.delta?.content === 'string' && next.delta.content.trim()) choicesWithText.add(choiceIndex);

      if (next.finish_reason != null && droppedChoices.has(choiceIndex) && !keptCalls.has(choiceIndex)) {
        if (droppedBuyerChoices.has(choiceIndex) && !choicesWithText.has(choiceIndex)) {
          choicesWithText.add(choiceIndex);
          before.push(`data: ${JSON.stringify({
            ...data,
            choices: [{ index: choiceIndex, delta: { content: DROPPED_TOOL_CALL_NOTICE }, finish_reason: null }],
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
  let droppedBuyerCall = false;
  let keptCall = false;
  let sawText = false;
  let itemsForwarded = 0;

  const drops = (item: { type?: unknown; name?: unknown }): boolean => {
    const internal = isInternalResponsesCall(item);
    if (internal) return drop !== 'buyer';
    return drop !== 'internal' && isBuyerResponsesCall(item);
  };

  return (data, eventName, before) => {
    const type = typeof data.type === 'string' ? data.type : eventName;

    const item = data.item as { type?: unknown; name?: unknown; id?: unknown; content?: unknown } | undefined;
    if ((type === 'response.output_item.added' || type === 'response.output_item.done') && item) {
      if (drops(item)) {
        if (typeof data.output_index === 'number') droppedIndexes.add(data.output_index);
        if (typeof item.id === 'string') droppedItemIds.add(item.id);
        if (!isInternalResponsesCall(item)) droppedBuyerCall = true;
        return null;
      }
      if (type === 'response.output_item.added') itemsForwarded++;
      if (isInternalResponsesCall(item)) keptCall = true;
      if (item.type === 'message' && hasText(item.content)) sawText = true;
      return renumber(data, 'output_index', droppedIndexes);
    }

    // Argument deltas and the like belong to an item by output_index or item_id.
    if (typeof data.output_index === 'number' && droppedIndexes.has(data.output_index)) return null;
    if (typeof data.item_id === 'string' && droppedItemIds.has(data.item_id)) return null;

    if (type === 'response.output_text.delta' && typeof data.delta === 'string' && data.delta.trim()) sawText = true;

    // The closing event repeats the whole output.
    const response = data.response as Json | undefined;
    if (Array.isArray(response?.output)) {
      const output = response.output as { type?: unknown; name?: unknown }[];
      const kept: Json[] = output.filter(entry => !drops(entry));
      if (kept.some(entry => entry.type === 'message' && hasText(entry.content))) sawText = true;
      if (type === 'response.completed' && droppedBuyerCall && !keptCall && !sawText) {
        const notice = droppedToolCallNoticeItem();
        const part = (notice.content as Json[])[0]!;
        const at = { item_id: notice.id, output_index: itemsForwarded++, content_index: 0 };
        sawText = true;
        before.push(
          sseEvent({ type: 'response.output_item.added', output_index: at.output_index, item: { ...notice, status: 'in_progress', content: [] } }),
          sseEvent({ type: 'response.content_part.added', ...at, part: { ...part, text: '' } }),
          sseEvent({ type: 'response.output_text.delta', ...at, delta: DROPPED_TOOL_CALL_NOTICE }),
          sseEvent({ type: 'response.output_text.done', ...at, text: DROPPED_TOOL_CALL_NOTICE }),
          sseEvent({ type: 'response.content_part.done', ...at, part }),
          sseEvent({ type: 'response.output_item.done', output_index: at.output_index, item: notice }),
        );
        kept.push(notice);
      }
      if (kept.length !== output.length || kept.some((entry, i) => entry !== output[i])) {
        return { ...data, response: { ...response, output: kept } };
      }
    }

    return renumber(data, 'output_index', droppedIndexes);
  };
}

/**
 * Create a filter for one upstream streaming call. Events that are not JSON
 * (`data: [DONE]`, comments, keep-alives) and events it has no reason to
 * change are returned byte for byte.
 *
 * When removing a call that was not the agent's leaves the buyer nothing to
 * read (no text and no call), the filter sends DROPPED_TOOL_CALL_NOTICE as the
 * answer's text before the event that ends it.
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
