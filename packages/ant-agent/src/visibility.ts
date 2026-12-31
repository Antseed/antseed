import { ChatReasoningReader } from '@antseed/api-adapter';
import { filterStream } from './agent-calls.js';
import { isItem, parseObject, resultOf, type Item } from './sse-parser.js';
import { chatCallName, isBuyerCallName, stripInternalToolCalls, type RequestFormat } from './tools.js';

/** Where a part of an answer, or a piece of one that is streamed, has what a buyer can read. The reasoning of chat is read apart: it can be sealed. */
const READABLE = ['text', 'content', 'thinking', 'reasoning_details', 'summary', 'refusal', 'transcript', 'images', 'tool_calls'];

/** Types that say nothing to a buyer without a readable field: arguments of a call, reasoning that is not shown, and parts that are only opened. */
const SAYS_NOTHING = /^(input_json_delta|signature_delta|citations_delta|redacted_thinking|reasoning\.encrypted|text|output_text|output_audio|thinking|reasoning|message)$/;

/** Types of a call that its name makes one. */
const NAMED_CALL = /^(function|custom|tool_use|function_call|custom_tool_call)$/;

/** Whether citations name a source, in any field but their type. */
const isCitation = (value: unknown): boolean => (Array.isArray(value) ? value.some(isCitation)
  : isItem(value) && Object.entries(value).some(([field, each]) => field !== 'type' && (typeof each === 'string' ? each.trim() !== '' : isItem(each) && isCitation(each))));

/** Whether the buyer gets anything from a part of an answer: text that is not blank, a call of its own tool, a citation, or data such as an image or a result. */
function isShown(part: unknown): boolean {
  if (typeof part === 'string') return part.trim() !== '';
  if (Array.isArray(part)) return part.some(isShown);
  if (!isItem(part)) return false;
  const type = typeof part.type === 'string' ? part.type : '';
  if (isItem(part.function) || NAMED_CALL.test(type)) return isBuyerCallName(chatCallName(part) ?? part.name);
  // The older field for a call in chat.
  if (isItem(part.function_call) && isBuyerCallName(part.function_call.name)) return true;
  // Sound can come without a transcript. Other data can be reasoning that is not shown.
  const sound = type === 'output_audio' ? part : part.audio;
  if (isItem(sound) && (isShown(sound.data) || isShown(sound.transcript))) return true;
  if ([part.annotations, part.citations, part.citation].some(isCitation)) return true;
  const readable = READABLE.filter((field) => field in part);
  return readable.length > 0 ? readable.some((field) => isShown(part[field])) : type !== '' && !SAYS_NOTHING.test(type);
}

/** The parts of a chat answer in its payloads, and the reasoning of each choice that is not sealed. */
function chatParts(payloads: Item[]): unknown[] {
  const reasoning = new Map<unknown, ChatReasoningReader>();
  const parts = payloads.flatMap(({ choices }) => (Array.isArray(choices) ? choices.filter(isItem) : [])).flatMap(({ index, message, delta }) => [message, delta].filter(isItem).flatMap((part) => {
    const reader = reasoning.get(index) ?? new ChatReasoningReader();
    reasoning.set(index, reader);
    return [part, reader.push(part)];
  }));
  return [...parts, ...[...reasoning.values()].map((reader) => reader.flush())];
}

/** The parts of a Responses answer in a payload: a stream's event, or the whole answer in JSON. */
function responsesParts(payload: Item): unknown[] {
  const type = typeof payload.type === 'string' ? payload.type : '';
  const result = resultOf(payload);
  // What a call is made with says nothing: its name does.
  const isInput = /^response\.(\w+_arguments|custom_tool_call_input)\./.test(type);
  // An event that ends a text repeats it whole, and can be the only one that tells it.
  const whole = type.endsWith('.done') ? [payload.text, payload.refusal, payload.transcript, payload.code] : [];
  return [result.output, result.output_text, payload.item, payload.part, payload.partial_image_b64, { annotations: payload.annotation }, ...(isInput ? [] : [payload.delta, ...whole])];
}

/**
 * What the buyer gets of the answer that ends a loop: whether calls of the agent's tools are taken out of it
 * (`hidesCalls`), and whether it has something for the buyer (`isAnswer`). It does not if it is nothing but calls of the
 * agent's tools: these are hidden. This is judged by what is left once they are taken out, with the code that takes
 * them out of what the buyer gets, so that no other reading of the answer can disagree. An answer that calls none of
 * them is the buyer's as it is, also an empty one.
 */
export function readAnswer(text: string, format: RequestFormat, requestedChoices = 1): { hidesCalls: boolean; isAnswer: boolean } {
  const json = parseObject(text);
  let payloads: Item[];
  let hidesCalls = true;
  if (json) {
    payloads = [stripInternalToolCalls(json, format)];
    if (payloads[0] === json) return { hidesCalls: false, isAnswer: true };
  } else {
    const { events, calls } = filterStream(new TextEncoder().encode(text), format, requestedChoices);
    hidesCalls = calls.hasAgentCall;
    if (!calls.callsAgentTool || calls.callsBuyerTool) return { hidesCalls, isAnswer: true };
    payloads = events.flatMap(({ read }) => read.payloads);
  }
  const parts = format === 'openai' ? chatParts(payloads) : payloads.flatMap((payload) => (format === 'openai-responses' ? responsesParts(payload) : [payload.content, payload.content_block, payload.delta]));
  return { hidesCalls, isAnswer: parts.some(isShown) };
}
