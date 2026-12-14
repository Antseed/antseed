/**
 * Hide the agent's own (antseed_*) tool calls from a streamed response, one
 * SSE event at a time, for each of the three wire formats.
 */

import { type RequestFormat, TOOL_PREFIX } from './tools.js';
import { sseFieldValue } from './sse-parser.js';

type JsonObject = Record<string, unknown>;

/** What an editor did to an event's payload: left it alone, changed it, or dropped the event. */
type EditResult = 'keep' | 'rewrite' | 'drop';

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInternalName(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX);
}

/**
 * Check if an SSE event contains an internal (antseed_*) tool call. The
 * fallback for an event that does not carry exactly one JSON payload.
 */
function eventHasInternalToolCall(event: string, format: RequestFormat): boolean {
  if (format === 'openai') {
    // OpenAI: look for "name":"antseed_" in any choice's tool_calls deltas
    for (const line of event.split(/\r\n|\r|\n/)) {
      const payload = sseFieldValue(line, 'data')?.trimEnd();
      if (payload === undefined || payload === '[DONE]') continue;
      try {
        const chunk = JSON.parse(payload) as Record<string, unknown>;
        const choices = chunk.choices as { delta?: { tool_calls?: { function?: { name?: string } }[] } }[] | undefined;
        if (choices?.some(choice => choice?.delta?.tool_calls?.some(tc => tc.function?.name?.startsWith(TOOL_PREFIX)))) return true;
      } catch { /* ignore */ }
    }
  } else {
    // Anthropic & Responses API: look for antseed_ name in content blocks or output items
    if (event.includes(`"name":"${TOOL_PREFIX}`) || event.includes(`"name": "${TOOL_PREFIX}`)) return true;
  }
  return false;
}

/**
 * Find the event's one JSON `data:` line and let `edit` change the payload in
 * place. Returns the event as it was ('keep'), with that line serialized once
 * more ('rewrite'), or null ('drop'); undefined if the event does not carry
 * exactly one JSON payload.
 */
function editSseData(event: string, edit: (data: JsonObject) => EditResult): string | null | undefined {
  const dataLines = event.split(/\r\n|\r|\n/).filter(line => sseFieldValue(line, 'data') !== undefined);
  const line = dataLines.length === 1 ? dataLines[0]! : undefined;
  let data: unknown;
  try {
    data = line ? JSON.parse(sseFieldValue(line, 'data')!) : undefined;
  } catch {
    data = undefined;
  }
  if (!line || !isJsonObject(data)) return undefined;
  const result = edit(data);
  if (result === 'drop') return null;
  if (result === 'keep') return event;
  const space = line.startsWith('data: ') ? ' ' : '';
  return event.replace(line, () => `data:${space}${JSON.stringify(data)}`);
}

/**
 * Move an Anthropic event's block index up by `base`, the number of blocks the
 * buyer was already sent in earlier rounds of the same message.
 */
export function offsetBlockIndex(event: string, base: number): string {
  if (base === 0) return event;
  return editSseData(event, (data) => {
    if (typeof data.index !== 'number') return 'keep';
    data.index += base;
    return 'rewrite';
  }) ?? event;
}

/**
 * Hides a round's internal (antseed_*) tool calls from the buyer, one SSE event
 * at a time.
 *
 * Only the events of an internal call are dropped: its Anthropic content block,
 * its OpenAI `tool_calls` entry, or its Responses output item. Every later
 * block, call or item moves down by the internal ones before it, so its index
 * still matches its position in the response the buyer sees, and a final
 * `response.output` lists no internal call. The buyer's own tool calls and the
 * closing events pass through. This is the stream `stripInternalToolCalls`
 * describes for the buffered loop.
 *
 * Chat Completions tool indexes belong to one choice, so with several choices
 * each one is tracked on its own. Anthropic block indexes start at
 * `blockBase`: the buyer sees every round as one message, so a later round's
 * blocks follow the ones already sent.
 */
export interface InternalToolCallFilter {
  /** The event to forward, rewritten if an index moved, or null to drop it. */
  filter(event: string): string | null;
  /** Marks a closing event as ending the turn where no buyer tool call is left. */
  endTurn(event: string): string;
  /** An internal call started in this round. */
  readonly sawInternalCall: boolean;
  /** A buyer tool call appeared in this round, in any choice or in the terminal output. */
  readonly sawBuyerCall: boolean;
}

export function createInternalToolCallFilter(format: RequestFormat, blockBase = 0): InternalToolCallFilter {
  // Index of each internal block, call or item seen this round, per Chat
  // Completions choice (one scope, 0, for the other formats).
  const internal = new Map<number, Set<number>>();
  // Choices (scope 0 for the other formats) holding a buyer tool call.
  const buyerScopes = new Set<number>();
  let sawInternalCall = false;

  const markInternal = (index: unknown, scope = 0): void => {
    sawInternalCall = true;
    if (typeof index !== 'number') return;
    let hidden = internal.get(scope);
    if (!hidden) internal.set(scope, hidden = new Set());
    hidden.add(index);
  };
  const isInternalIndex = (index: unknown, scope = 0): boolean =>
    typeof index === 'number' && (internal.get(scope)?.has(index) ?? false);
  const shift = (index: number, scope = 0): number => {
    let shifted = index;
    for (const hidden of internal.get(scope) ?? []) if (hidden < index) shifted--;
    return shifted;
  };
  const choiceScope = (choice: JsonObject, position: number): number =>
    typeof choice.index === 'number' ? choice.index : position;

  function applyAnthropic(data: JsonObject): EditResult {
    if (data.type === 'content_block_start' && isJsonObject(data.content_block)
      && data.content_block.type === 'tool_use') {
      if (isInternalName(data.content_block.name)) {
        markInternal(data.index);
        return 'drop';
      }
      buyerScopes.add(0);
    }
    if (typeof data.index !== 'number') return 'keep';
    if (isInternalIndex(data.index)) return 'drop';
    const index = blockBase + shift(data.index);
    if (index === data.index) return 'keep';
    data.index = index;
    return 'rewrite';
  }

  function applyOpenAI(data: JsonObject): EditResult {
    const choices = Array.isArray(data.choices) ? data.choices : [];
    let changed = false;
    let removedAll = false;
    choices.forEach((choice: unknown, position: number) => {
      if (!isJsonObject(choice) || !isJsonObject(choice.delta)) return;
      const scope = choiceScope(choice, position);
      const delta = choice.delta;
      if (!Array.isArray(delta.tool_calls)) return;
      const kept: unknown[] = [];
      for (const call of delta.tool_calls) {
        if (!isJsonObject(call)) {
          kept.push(call);
          continue;
        }
        const name = isJsonObject(call.function) ? call.function.name : undefined;
        if (isInternalName(name)) {
          markInternal(call.index, scope);
          changed = true;
          continue;
        }
        if (isInternalIndex(call.index, scope)) {
          changed = true;
          continue;
        }
        if (typeof name === 'string') buyerScopes.add(scope);
        const index = typeof call.index === 'number' ? shift(call.index, scope) : call.index;
        if (index !== call.index) changed = true;
        kept.push(index === call.index ? call : { ...call, index });
      }
      if (kept.length > 0) {
        delta.tool_calls = kept;
      } else {
        delete delta.tool_calls;
        removedAll = true;
        changed = true;
      }
    });
    // A chunk that only carried internal call deltas has nothing left to send.
    if (removedAll && data.usage == null && choices.every(choice =>
      isJsonObject(choice)
      && (!isJsonObject(choice.delta) || Object.keys(choice.delta).length === 0)
      && choice.finish_reason == null)) {
      return 'drop';
    }
    return changed ? 'rewrite' : 'keep';
  }

  function applyResponses(data: JsonObject): EditResult {
    if ((data.type === 'response.output_item.added' || data.type === 'response.output_item.done')
      && isJsonObject(data.item) && data.item.type === 'function_call') {
      if (isInternalName(data.item.name)) {
        markInternal(data.output_index);
        return 'drop';
      }
      buyerScopes.add(0);
    }
    // response.completed (and its siblings) repeat the whole output, which can
    // hold calls that were never streamed item by item.
    let changed = false;
    const withoutInternal = (output: unknown[]): unknown[] => {
      const kept = output.filter((item) => {
        if (!isJsonObject(item) || item.type !== 'function_call') return true;
        if (isInternalName(item.name)) {
          sawInternalCall = true;
          return false;
        }
        buyerScopes.add(0);
        return true;
      });
      if (kept.length !== output.length) changed = true;
      return kept;
    };
    if (isJsonObject(data.response) && Array.isArray(data.response.output)) {
      data.response.output = withoutInternal(data.response.output);
    }
    if (Array.isArray(data.output)) data.output = withoutInternal(data.output);
    if (typeof data.output_index !== 'number') return changed ? 'rewrite' : 'keep';
    if (isInternalIndex(data.output_index)) return 'drop';
    const index = shift(data.output_index);
    if (index !== data.output_index) {
      data.output_index = index;
      changed = true;
    }
    return changed ? 'rewrite' : 'keep';
  }

  function rewriteData(event: string, edit: (data: JsonObject) => EditResult): string | null {
    const edited = editSseData(event, edit);
    if (edited !== undefined) return edited;
    // Not one JSON payload: hide it if it names an internal call, as before.
    if (eventHasInternalToolCall(event, format)) {
      sawInternalCall = true;
      return null;
    }
    return event;
  }

  const apply = format === 'openai' ? applyOpenAI
    : format === 'openai-responses' ? applyResponses
    : applyAnthropic;

  return {
    filter: (event) => rewriteData(event, apply),
    endTurn: (event) => editSseData(event, (data) => {
      if (format === 'anthropic' && !buyerScopes.has(0) && data.type === 'message_delta'
        && isJsonObject(data.delta) && data.delta.stop_reason === 'tool_use') {
        data.delta.stop_reason = 'end_turn';
        return 'rewrite';
      }
      let changed = false;
      if (format === 'openai' && Array.isArray(data.choices)) {
        data.choices.forEach((choice: unknown, position: number) => {
          if (isJsonObject(choice) && choice.finish_reason === 'tool_calls'
            && !buyerScopes.has(choiceScope(choice, position))) {
            choice.finish_reason = 'stop';
            changed = true;
          }
        });
      }
      return changed ? 'rewrite' : 'keep';
    }) ?? event,
    get sawInternalCall() { return sawInternalCall; },
    get sawBuyerCall() { return buyerScopes.size > 0; },
  };
}
