import type { ServiceApiProtocol } from './types.js';
import { answerFailure, chatReasoningField, ENCRYPTED_REASONING_PREFIX, isSseFailure, messagesErrorFailure, MALFORMED_STREAM_EVENT_MESSAGE, parseJsonSafe, parseSseBuffer, STREAM_CUT_OFF_MESSAGE, type AnswerFailure } from './utils.js';

/**
 * A seller's whole event stream read as the JSON answer it stands for: `answer` when the stream reached its
 * protocol's end, `failure` when it failed or stopped before that end, or null when the text is no event stream.
 *
 * The rules are the ones a live stream follows (WHATWG server-sent events, and each API's own end):
 *
 * - Only events the stream ended with a blank line count: an event still pending when the text ends is
 *   discarded, never dispatched.
 * - A stream ends at its protocol's terminal event: a Chat choice's `finish_reason` (or `data: [DONE]` after
 *   one), Messages `message_stop` (or, when the text ends before one, a `message_delta` that carried its
 *   `stop_reason`), Responses
 *   `response.completed` or `response.incomplete`. Without it the stream was cut, which is a failure.
 * - An event that reports an error, or a frame whose data is not JSON, is a failure.
 * - What was streamed as deltas is kept: a Responses terminal record that lists no items gets the items the
 *   stream built.
 */
export type SseAnswer = { answer: Record<string, unknown> } | { failure: AnswerFailure & { statusCode?: number } };


export function answerFromSse(protocol: ServiceApiProtocol, text: string): SseAnswer | null {
  if (!looksLikeEventStream(text)) return null;
  // Only blocks the stream ended count: the remainder is an event still pending at the end, which is discarded.
  const { events } = parseSseBuffer(text);
  const reader = protocol === 'openai-chat-completions' ? chatReader()
    : protocol === 'anthropic-messages' ? messagesReader()
      : protocol === 'openai-responses' ? responsesReader()
        : null;
  if (!reader) return null;
  for (const event of events) {
    if (event.data === '[DONE]') {
      if (reader.done()) break;
      continue;
    }
    const parsed = parseJsonSafe(event.data);
    // A Messages error event has the status its type has in a JSON answer.
    if (isSseFailure(event, parsed)) return { failure: protocol === 'anthropic-messages' ? messagesErrorFailure(parsed) : answerFailure(parsed) };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { failure: { message: MALFORMED_STREAM_EVENT_MESSAGE, code: null } };
    const outcome = reader.read(parsed as Record<string, unknown>, event.event);
    if (outcome) return outcome;
    // A Messages stream ends at message_stop: a message_delta with the stop_reason may be followed by more
    // ("One or more `message_delta` events"), each with the cumulative counts.
    if (reader.closed?.()) break;
  }
  return reader.done() ? { answer: reader.answer() } : { failure: { message: STREAM_CUT_OFF_MESSAGE, code: null } };
}

/** Whether a body is an event stream: its first line is an SSE field or comment. */
function looksLikeEventStream(text: string): boolean {
  const first = text.replace(/^﻿/, '').trimStart();
  return /^(?::|data:|event:|id:|retry:)/.test(first);
}

interface StreamReader {
  /** Reads one event; returns an outcome only when the stream failed or its record ends it with an answer. */
  read(data: Record<string, unknown>, eventName: string | null): SseAnswer | null;
  done(): boolean;
  /** Whether the stream sent its last event, after which nothing it sends is read. */
  closed?(): boolean;
  answer(): Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A Chat Completions stream: each choice-0 delta joined into one message, as the OpenAI SDK's accumulator joins them. */
function chatReader(): StreamReader {
  const head: Record<string, unknown> = {};
  let content = '';
  let refusal = '';
  let reasoning = '';
  // Once reasoning is encrypted, the rest of the answer's reasoning is dropped, as the live stream drops it.
  let reasoningEncrypted = false;
  let sawContent = false;
  const calls = new Map<number, { id?: string; type: string; function: { name: string; arguments: string } }>();
  let finishReason: string | null = null;
  let usage: unknown;
  // The choice's log probabilities, as each chunk gives those of its own tokens.
  const contentLogprobs: unknown[] = [];
  const refusalLogprobs: unknown[] = [];
  return {
    read(data) {
      for (const field of ['id', 'model', 'created', 'system_fingerprint', 'service_tier']) {
        if (head[field] === undefined && data[field] !== undefined) head[field] = data[field];
      }
      if (data.usage && typeof data.usage === 'object') usage = data.usage;
      const choice = (Array.isArray(data.choices) ? data.choices : []).map(asRecord).find((entry) => (entry.index ?? 0) === 0);
      if (!choice) return null;
      // Content after the choice finished is not part of its answer.
      if (finishReason !== null) return null;
      const delta = asRecord(choice.delta);
      const logprobs = asRecord(choice.logprobs);
      if (Array.isArray(logprobs.content)) contentLogprobs.push(...logprobs.content);
      if (Array.isArray(logprobs.refusal)) refusalLogprobs.push(...logprobs.refusal);
      if (typeof delta.content === 'string') { content += delta.content; sawContent = true; }
      if (typeof delta.refusal === 'string') refusal += delta.refusal;
      // One reasoning field, as a JSON answer and the live stream read it (see chatReasoningText): a server that
      // sends both sends the same text twice. An encrypted reasoning item is no text.
      if (!reasoningEncrypted) {
        if (delta.reasoning_encrypted === true) {
          reasoningEncrypted = true;
        } else {
          const from = Math.max(0, reasoning.length - ENCRYPTED_REASONING_PREFIX.length + 1);
          reasoning += chatReasoningField(delta);
          const marker = reasoning.indexOf(ENCRYPTED_REASONING_PREFIX, from);
          if (marker >= 0) {
            reasoning = reasoning.slice(0, marker);
            reasoningEncrypted = true;
          }
        }
      }
      for (const raw of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        const call = asRecord(raw);
        const index = typeof call.index === 'number' ? call.index : calls.size;
        const fn = asRecord(call.function);
        const entry = calls.get(index) ?? { type: 'function', function: { name: '', arguments: '' } };
        if (typeof call.id === 'string' && call.id.length > 0 && entry.id === undefined) entry.id = call.id;
        // A name a delta repeats replaces the one before, as the openai SDK's accumulator takes it: only the
        // arguments come in pieces.
        if (typeof fn.name === 'string' && fn.name.length > 0) entry.function.name = fn.name;
        if (typeof fn.arguments === 'string') entry.function.arguments += fn.arguments;
        calls.set(index, entry);
      }
      if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) finishReason = choice.finish_reason;
      return null;
    },
    done: () => finishReason !== null,
    answer() {
      const toolCalls = [...calls.keys()].sort((a, b) => a - b).map((index) => calls.get(index)!);
      return {
        ...head,
        object: 'chat.completion',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: sawContent ? content : null,
            refusal: refusal.length > 0 ? refusal : null,
            ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: finishReason,
          logprobs: contentLogprobs.length > 0 || refusalLogprobs.length > 0
            ? { content: contentLogprobs.length > 0 ? contentLogprobs : null, refusal: refusalLogprobs.length > 0 ? refusalLogprobs : null }
            : null,
        }],
        ...(usage !== undefined ? { usage } : {}),
      };
    },
  };
}

/** A Messages stream: the message `message_start` opens, with each block built from its deltas. */
function messagesReader(): StreamReader {
  let message: Record<string, unknown> = {};
  const blocks = new Map<number, Record<string, unknown>>();
  const partialJson = new Map<number, string>();
  let stopped = false;
  let ended = false;
  return {
    read(data, eventName) {
      const type = typeof data.type === 'string' ? data.type : eventName;
      if (type === 'message_start') {
        message = { ...asRecord(data.message) };
        return null;
      }
      if (type === 'content_block_start' && typeof data.index === 'number') {
        blocks.set(data.index, { ...asRecord(data.content_block) });
        return null;
      }
      if (type === 'content_block_delta' && typeof data.index === 'number') {
        const block = blocks.get(data.index);
        if (!block) return null;
        const delta = asRecord(data.delta);
        if (delta.type === 'text_delta' && typeof delta.text === 'string') block.text = `${typeof block.text === 'string' ? block.text : ''}${delta.text}`;
        if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') block.thinking = `${typeof block.thinking === 'string' ? block.thinking : ''}${delta.thinking}`;
        if (delta.type === 'signature_delta' && typeof delta.signature === 'string') block.signature = delta.signature;
        if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          partialJson.set(data.index, (partialJson.get(data.index) ?? '') + delta.partial_json);
        }
        return null;
      }
      if (type === 'message_delta') {
        const delta = asRecord(data.delta);
        if (typeof delta.stop_reason === 'string') {
          message.stop_reason = delta.stop_reason;
          stopped = true;
        }
        if (delta.stop_sequence !== undefined) message.stop_sequence = delta.stop_sequence;
        if (delta.stop_details !== undefined) message.stop_details = delta.stop_details;
        // A message_delta's usage is cumulative: its counts replace the opening ones. A count it gives as null
        // (MessageDeltaUsage types the input and cache counts `number | null`) is no count, and the opening one stays.
        if (data.usage && typeof data.usage === 'object') {
          const reported = Object.entries(asRecord(data.usage)).filter(([, value]) => value !== null && value !== undefined);
          message.usage = { ...asRecord(message.usage), ...Object.fromEntries(reported) };
        }
        return null;
      }
      if (type === 'message_stop') ended = true;
      return null;
    },
    done: () => ended || stopped,
    closed: () => ended,
    answer() {
      const content = [...blocks.keys()].sort((a, b) => a - b).map((index) => {
        const block = blocks.get(index)!;
        const json = partialJson.get(index);
        // A call with no input streams none (the streaming guide's first delta is `partial_json: ""`): its input
        // is the object its block opened with, as the Anthropic SDK parses only input that arrived.
        if (json === undefined || json.trim().length === 0) {
          return block.type === 'tool_use' && !(block.input && typeof block.input === 'object' && !Array.isArray(block.input)) ? { ...block, input: {} } : block;
        }
        const input = parseJsonSafe(json);
        // Input that is not a whole object stays text, so a reader can see it is not a call to act on.
        return { ...block, input: input && typeof input === 'object' && !Array.isArray(input) ? input : json };
      });
      return { ...message, type: 'message', content };
    },
  };
}

/**
 * A Responses stream: the record of `response.completed` or `response.incomplete`, with the items the stream
 * built when the record lists none. `response.failed` is a failure.
 */
function responsesReader(): StreamReader {
  // Keyed by the seller's output_index, which no array is ever indexed with: a huge index would make one.
  const items = new Map<number, Record<string, unknown>>();
  let terminal: Record<string, unknown> | null = null;
  const item = (index: unknown): Record<string, unknown> | undefined => (typeof index === 'number' ? items.get(index) : undefined);
  const part = (data: Record<string, unknown>): Record<string, unknown> | undefined => {
    const owner = item(data.output_index);
    if (!owner || typeof data.content_index !== 'number') return undefined;
    const content = Array.isArray(owner.content) ? owner.content as Record<string, unknown>[] : (owner.content = []) as Record<string, unknown>[];
    return content[data.content_index] ?? (content[data.content_index] = {});
  };
  return {
    read(data, eventName) {
      const type = typeof data.type === 'string' ? data.type : eventName;
      if (!type) return null;
      const index = data.output_index;
      switch (type) {
        case 'response.output_item.added':
          if (typeof index === 'number' && !items.has(index)) items.set(index, { ...asRecord(data.item) });
          return null;
        case 'response.output_item.done':
          if (typeof index === 'number') items.set(index, { ...asRecord(data.item) });
          return null;
        case 'response.content_part.added':
        case 'response.content_part.done': {
          const target = part(data);
          if (target) Object.assign(target, asRecord(data.part));
          return null;
        }
        case 'response.output_text.delta': {
          const target = part(data);
          if (target && typeof data.delta === 'string') {
            target.type ??= 'output_text';
            target.text = `${typeof target.text === 'string' ? target.text : ''}${data.delta}`;
            if (Array.isArray(data.logprobs) && data.logprobs.length > 0) {
              target.logprobs = [...(Array.isArray(target.logprobs) ? target.logprobs : []), ...data.logprobs];
            }
          }
          return null;
        }
        case 'response.refusal.delta': {
          const target = part(data);
          if (target && typeof data.delta === 'string') {
            target.type = 'refusal';
            target.refusal = `${typeof target.refusal === 'string' ? target.refusal : ''}${data.delta}`;
          }
          return null;
        }
        case 'response.function_call_arguments.delta': {
          const owner = item(index);
          if (owner && typeof data.delta === 'string') owner.arguments = `${typeof owner.arguments === 'string' ? owner.arguments : ''}${data.delta}`;
          return null;
        }
        case 'response.custom_tool_call_input.delta': {
          const owner = item(index);
          if (owner && typeof data.delta === 'string') owner.input = `${typeof owner.input === 'string' ? owner.input : ''}${data.delta}`;
          return null;
        }
        case 'response.failed':
          return { failure: answerFailure(asRecord(data.response)) };
        case 'response.completed':
        case 'response.incomplete': {
          const response = asRecord(data.response);
          const listed = Array.isArray(response.output) && response.output.length > 0;
          const built = [...items.keys()].sort((a, b) => a - b).map((key) => items.get(key)!);
          terminal = {
            ...response,
            // The event says the answer is incomplete, whether its record repeats the status or not.
            status: type === 'response.incomplete' ? 'incomplete' : response.status ?? 'completed',
            output: listed ? response.output : built,
          };
          return { answer: terminal };
        }
        default:
          return null;
      }
    },
    done: () => terminal !== null,
    answer: () => terminal ?? {},
  };
}
