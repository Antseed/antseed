/**
 * Streaming side of `buyerTools: 'drop'`: remove calls to tools that are not
 * the agent's from the SSE events forwarded to the buyer.
 *
 * Dropping the buyer's tool definitions from the request is not enough. A
 * model can call a tool that the buyer's prompt merely names, and the buyer's
 * app runs whatever tool call it receives. The filter works on whole SSE
 * events (the agent loop re-frames network chunks first) and keeps state for
 * one upstream call, so create one per loop iteration.
 */

import { type RequestFormat, TOOL_PREFIX, isBuyerResponsesCall } from './tools.js';

/** Returns the event to forward (possibly rewritten), or null to drop it. */
export type BuyerToolCallFilter = (event: string) => string | null;

/**
 * SSE line endings. Lines are split by hand: in a regular expression `.`, `^`
 * and `$` also stop at U+2028 and U+2029, which JSON allows unescaped inside a
 * string, and a payload cut short there would pass through unfiltered.
 */
const LINE_ENDING = /(\r\n|\r|\n)/;
const DATA_FIELD = 'data:';
const EVENT_FIELD = 'event:';

function fieldValue(line: string, field: string): string {
  const value = line.slice(field.length);
  return value.startsWith(' ') ? value.slice(1) : value;
}

function parseObject(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;
  } catch {
    return null;
  }
}

function isInternal(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX);
}

/** Position of a kept item once the dropped ones before it are gone. */
function shifted(index: number, dropped: Set<number>): number {
  let before = 0;
  for (const d of dropped) if (d < index) before++;
  return index - before;
}

type Json = Record<string, unknown>;
/** Returns the payload to forward, the same object when unchanged, or null to drop the event. */
type PayloadFilter = (data: Json, eventName: string) => Json | null;

function anthropicFilter(): PayloadFilter {
  const dropped = new Set<number>();
  let keptToolUse = 0;

  const renumber = (data: Json): Json => {
    const index = data.index;
    if (typeof index !== 'number') return data;
    const next = shifted(index, dropped);
    return next === index ? data : { ...data, index: next };
  };

  return (data, eventName) => {
    const type = typeof data.type === 'string' ? data.type : eventName;

    if (type === 'content_block_start') {
      const block = data.content_block as { type?: unknown; name?: unknown } | undefined;
      if (block?.type === 'tool_use') {
        if (!isInternal(block.name)) {
          if (typeof data.index === 'number') dropped.add(data.index);
          return null;
        }
        keptToolUse++;
      }
      return renumber(data);
    }

    if (type === 'content_block_delta' || type === 'content_block_stop') {
      if (typeof data.index === 'number' && dropped.has(data.index)) return null;
      return renumber(data);
    }

    if (type === 'message_delta' && dropped.size > 0 && keptToolUse === 0) {
      const delta = data.delta as Json | undefined;
      if (delta?.stop_reason === 'tool_use') {
        return { ...data, delta: { ...delta, stop_reason: 'end_turn' } };
      }
    }

    return data;
  };
}

function openAiFilter(): PayloadFilter {
  /** `${choice index}:${tool call index}` of every dropped call. */
  const dropped = new Set<string>();
  const keptCalls = new Set<number>();
  const droppedChoices = new Set<number>();

  return (data) => {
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
          if (call.function?.name != null && !isInternal(call.function.name)) {
            dropped.add(key);
            droppedChoices.add(choiceIndex);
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
      if (next.delta?.function_call != null) {
        changed = true;
        droppedChoices.add(choiceIndex);
        const delta: Json = { ...next.delta };
        delete delta.function_call;
        next = { ...next, delta };
      }

      const endsOnToolCall = next.finish_reason === 'tool_calls' || next.finish_reason === 'function_call';
      if (endsOnToolCall && droppedChoices.has(choiceIndex) && !keptCalls.has(choiceIndex)) {
        changed = true;
        next = { ...next, finish_reason: 'stop' };
      }

      if (next.finish_reason != null || Object.keys(next.delta ?? {}).length > 0) hasPayload = true;
      return next;
    });

    if (!changed) return data;
    // A chunk that carried nothing but a dropped call has nothing left to say.
    return hasPayload ? { ...data, choices: cleaned } : null;
  };
}

function responsesFilter(): PayloadFilter {
  const droppedIndexes = new Set<number>();
  const droppedItemIds = new Set<string>();

  const renumber = (data: Json): Json => {
    const index = data.output_index;
    if (typeof index !== 'number') return data;
    const next = shifted(index, droppedIndexes);
    return next === index ? data : { ...data, output_index: next };
  };

  return (data, eventName) => {
    const type = typeof data.type === 'string' ? data.type : eventName;

    const item = data.item as { type?: unknown; name?: unknown; id?: unknown } | undefined;
    if ((type === 'response.output_item.added' || type === 'response.output_item.done') && item && isBuyerResponsesCall(item)) {
      if (typeof data.output_index === 'number') droppedIndexes.add(data.output_index);
      if (typeof item.id === 'string') droppedItemIds.add(item.id);
      return null;
    }

    // Argument deltas and the like belong to an item by output_index or item_id.
    if (typeof data.output_index === 'number' && droppedIndexes.has(data.output_index)) return null;
    if (typeof data.item_id === 'string' && droppedItemIds.has(data.item_id)) return null;

    // The closing event repeats the whole output.
    const response = data.response as Json | undefined;
    if (Array.isArray(response?.output)) {
      const output = response.output as { type?: unknown; name?: unknown }[];
      const kept = output.filter(entry => !isBuyerResponsesCall(entry));
      if (kept.length < output.length) return { ...data, response: { ...response, output: kept } };
    }

    return renumber(data);
  };
}

/**
 * Create a filter for one upstream streaming call. Events that are not JSON
 * (`data: [DONE]`, comments, keep-alives) and events it has no reason to
 * change are returned byte for byte.
 */
export function createBuyerToolCallFilter(format: RequestFormat): BuyerToolCallFilter {
  const filter = format === 'openai'
    ? openAiFilter()
    : format === 'openai-responses' ? responsesFilter() : anthropicFilter();

  return (event) => {
    // [line, ending, line, ending, …]: lines sit at the even positions.
    const parts = event.split(LINE_ENDING);
    const dataAt: number[] = [];
    let eventName = '';
    for (let i = 0; i < parts.length; i += 2) {
      const line = parts[i]!;
      if (line.startsWith(DATA_FIELD)) dataAt.push(i);
      else if (line.startsWith(EVENT_FIELD)) eventName = fieldValue(line, EVENT_FIELD).trim();
    }
    if (dataAt.length === 0) return event;

    let payloads = dataAt.map(i => parseObject(fieldValue(parts[i]!, DATA_FIELD)));
    let lines = dataAt.map(i => [i]);
    if (dataAt.length > 1 && payloads.some(payload => payload === null)) {
      // One payload written across several data lines, which SSE joins with a newline.
      const joined = parseObject(dataAt.map(i => fieldValue(parts[i]!, DATA_FIELD)).join('\n'));
      if (joined) {
        payloads = [joined];
        lines = [dataAt];
      }
    }

    let changed = false;
    let dataLinesLeft = dataAt.length;
    payloads.forEach((payload, n) => {
      if (payload === null) return;
      const next = filter(payload, eventName);
      if (next === payload) return;
      changed = true;
      const [first, ...rest] = lines[n]!;
      const removed = next === null ? lines[n]! : rest;
      if (next !== null) parts[first!] = `${DATA_FIELD} ${JSON.stringify(next)}`;
      for (const i of removed) {
        // Remove the line together with its ending.
        parts[i] = '';
        if (i + 1 < parts.length) parts[i + 1] = '';
        dataLinesLeft--;
      }
    });

    if (!changed) return event;
    return dataLinesLeft === 0 ? null : parts.join('');
  };
}
