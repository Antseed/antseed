import { describe, expect, it } from 'vitest';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { decoder, encoder, json, translate } from './buffered-support.js';
import { sseEvents, translateChatStream, type TranslatedEvent } from './chat-stream-support.js';

// Text a seller writes after a tool call, translated for a Responses client: each run of text between tool calls
// is its own `message` item, in the order the seller wrote it, never merged into the first message.

type Json = Record<string, any>;

const RESPONSES: ServiceApiProtocol = 'openai-responses';
const MESSAGES: ServiceApiProtocol = 'anthropic-messages';

const TOOL_INPUT = { path: 'README.md' };

/** A Messages seller's whole answer: text, a tool call, then more text. */
const messagesBody = (stopReason: string, after = 'I will read it next.'): Json => ({
  id: 'msg_seg',
  type: 'message',
  role: 'assistant',
  model: 'example-model',
  content: [
    { type: 'text', text: 'Checking the file.' },
    { type: 'tool_use', id: 'toolu_1', name: 'read', input: TOOL_INPUT },
    { type: 'text', text: after },
  ],
  stop_reason: stopReason,
  usage: { input_tokens: 5, output_tokens: 9 },
});

const anthropicSse = (event: string, data: Json): string => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;

/** The same answer as a Messages seller streams it. */
const messagesStream = (stopReason: string, after = 'I will read it next.'): string => [
  anthropicSse('message_start', { message: { id: 'msg_seg', type: 'message', role: 'assistant', model: 'example-model', content: [], usage: { input_tokens: 5, output_tokens: 1 } } }),
  anthropicSse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  anthropicSse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Checking the file.' } }),
  anthropicSse('content_block_stop', { index: 0 }),
  anthropicSse('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read', input: {} } }),
  anthropicSse('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(TOOL_INPUT) } }),
  anthropicSse('content_block_stop', { index: 1 }),
  anthropicSse('content_block_start', { index: 2, content_block: { type: 'text', text: '' } }),
  anthropicSse('content_block_delta', { index: 2, delta: { type: 'text_delta', text: after } }),
  ...(stopReason === 'max_tokens' ? [] : [anthropicSse('content_block_stop', { index: 2 })]),
  anthropicSse('message_delta', { delta: { stop_reason: stopReason }, usage: { output_tokens: 9 } }),
  anthropicSse('message_stop', {}),
].join('');

function translateMessagesStream(sse: string): TranslatedEvent[] {
  const adapter = createStreamingAdapter({ from: MESSAGES, to: RESPONSES, fallbackModel: 'example-model' })!;
  let out = '';
  for (const chunk of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(sse), done: true })) out += decoder.decode(chunk.data);
  return sseEvents(out);
}

const chatFrame = (delta: Json, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-seg', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** A Chat seller's stream that writes text, a tool call, then more text. */
const chatFrames = (finish: string): string[] => [
  chatFrame({ role: 'assistant', content: 'Checking the file.' }),
  chatFrame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: JSON.stringify(TOOL_INPUT) } }] }),
  chatFrame({ content: 'I will read it next.' }),
  chatFrame({}, finish),
];

const finalResponse = (events: TranslatedEvent[]): Json =>
  events.find((e) => e.event === 'response.completed' || e.event === 'response.incomplete')!.data.response;

const shape = (output: Json[]): Array<Record<string, unknown>> => output.map((item) => (item.type === 'message'
  ? { type: 'message', id: item.id, status: item.status, phase: item.phase, text: item.content.map((part: Json) => part.text).join('') }
  : { type: item.type, call_id: item.call_id, status: item.status }));

describe('text after a tool call, from a Messages seller, for a Responses client', () => {
  const expected = (callId: string, lastStatus: 'completed' | 'incomplete', responseId = 'msg_seg') => [
    { type: 'message', id: `msg_${responseId}_1`, status: 'completed', phase: 'commentary', text: 'Checking the file.' },
    { type: 'function_call', call_id: callId, status: 'completed' },
    { type: 'message', id: `msg_${responseId}_2`, status: lastStatus, phase: 'commentary', text: 'I will read it next.' },
  ];

  it('is its own message item after the call in a buffered answer, the first message keeping its id', () => {
    const body = json(translate(MESSAGES, RESPONSES, 200, messagesBody('tool_use')));
    expect(shape(body.output)).toEqual(expected('toolu_1', 'completed'));
    expect(body.output_text).toBe('Checking the file.I will read it next.');
  });

  it('is its own message item after the call in a buffered answer sent as a stream, with output_index in order', () => {
    const events = sseEvents(decoder.decode(translate(MESSAGES, RESPONSES, 200, messagesBody('tool_use'), { streamRequested: true }).body));
    const added = events.filter((e) => e.event === 'response.output_item.added').map((e) => [e.data.output_index, e.data.item.id]);
    expect(added).toEqual([[0, 'msg_msg_seg_1'], [1, 'fc_toolu_1'], [2, 'msg_msg_seg_2']]);
    expect(shape(finalResponse(events).output)).toEqual(expected('toolu_1', 'completed'));
  });

  it('is its own message item after the call in a stream, its deltas under its own id and output_index', () => {
    const events = translateMessagesStream(messagesStream('tool_use'));
    const added = events.filter((e) => e.event === 'response.output_item.added').map((e) => [e.data.output_index, e.data.item.id]);
    expect(added).toEqual([[0, 'msg_msg_seg_1'], [1, 'fc_toolu_1'], [2, 'msg_msg_seg_2']]);
    const deltas = events.filter((e) => e.event === 'response.output_text.delta').map((e) => [e.data.output_index, e.data.item_id, e.data.delta]);
    expect(deltas).toEqual([[0, 'msg_msg_seg_1', 'Checking the file.'], [2, 'msg_msg_seg_2', 'I will read it next.']]);
    const textDone = events.filter((e) => e.event === 'response.output_text.done').map((e) => [e.data.output_index, e.data.item_id, e.data.text]);
    expect(textDone).toEqual([[0, 'msg_msg_seg_1', 'Checking the file.'], [2, 'msg_msg_seg_2', 'I will read it next.']]);
    const itemDone = events.filter((e) => e.event === 'response.output_item.done').map((e) => [e.data.output_index, e.data.item.id]);
    expect(itemDone).toEqual([[0, 'msg_msg_seg_1'], [1, 'fc_toolu_1'], [2, 'msg_msg_seg_2']]);
    const response = finalResponse(events);
    expect(shape(response.output)).toEqual(expected('toolu_1', 'completed'));
    expect(response.output_text).toBe('Checking the file.I will read it next.');
  });

  it('marks only the message the cap cut incomplete, buffered and streamed', () => {
    const body = json(translate(MESSAGES, RESPONSES, 200, messagesBody('max_tokens', 'I will')));
    expect(body.status).toBe('incomplete');
    const cut = expected('toolu_1', 'incomplete').map((item) => (item.type === 'message' && item.id.endsWith('_2') ? { ...item, text: 'I will' } : item));
    expect(shape(body.output)).toEqual(cut);
    const streamed = finalResponse(translateMessagesStream(messagesStream('max_tokens', 'I will')));
    expect(streamed.status).toBe('incomplete');
    expect(shape(streamed.output)).toEqual(cut);
  });
});

describe('text after a tool call, from a Chat seller, for a Responses client', () => {
  it('is its own message item after the call in a stream', () => {
    const events = translateChatStream(RESPONSES, chatFrames('tool_calls'));
    const added = events.filter((e) => e.event === 'response.output_item.added').map((e) => [e.data.output_index, e.data.item.id]);
    expect(added).toEqual([[0, 'msg_chatcmpl-seg_1'], [1, 'fc_call_1'], [2, 'msg_chatcmpl-seg_2']]);
    expect(shape(finalResponse(events).output)).toEqual([
      { type: 'message', id: 'msg_chatcmpl-seg_1', status: 'completed', phase: 'commentary', text: 'Checking the file.' },
      { type: 'function_call', call_id: 'call_1', status: 'completed' },
      { type: 'message', id: 'msg_chatcmpl-seg_2', status: 'completed', phase: 'commentary', text: 'I will read it next.' },
    ]);
  });

  it('marks only the text the cap cut incomplete', () => {
    const response = finalResponse(translateChatStream(RESPONSES, chatFrames('length')));
    expect(response.status).toBe('incomplete');
    expect(shape(response.output).map((item) => [item.id ?? item.call_id, item.status])).toEqual([
      ['msg_chatcmpl-seg_1', 'completed'],
      ['call_1', 'completed'],
      ['msg_chatcmpl-seg_2', 'incomplete'],
    ]);
  });
});

describe('a refusal beside a tool call, from a Chat seller, for a Responses client', () => {
  const REFUSAL = "I can't run that.";
  const parts = (item: Json): Json[] => item.content.map((part: Json) => (part.type === 'refusal'
    ? { type: 'refusal', refusal: part.refusal }
    : { type: part.type, text: part.text }));

  it('stays a refusal part of the message before the call in a buffered answer, the call its own item', () => {
    const body = json(translate('openai-chat-completions', RESPONSES, 200, {
      id: 'chatcmpl-seg', object: 'chat.completion', created: 1, model: 'example-model',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: 'Checking the file.',
          refusal: REFUSAL,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: JSON.stringify(TOOL_INPUT) } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 },
    }));
    expect(body.output.map((item: Json) => [item.type, item.id])).toEqual([
      ['message', 'msg_chatcmpl-seg_1'],
      ['function_call', 'fc_call_1'],
    ]);
    expect(parts(body.output[0])).toEqual([
      { type: 'output_text', text: 'Checking the file.' },
      { type: 'refusal', refusal: REFUSAL },
    ]);
    expect(body.output[1]).toMatchObject({ call_id: 'call_1', name: 'read', arguments: JSON.stringify(TOOL_INPUT), status: 'completed' });
    expect(body.output_text).toBe('Checking the file.');
  });

  it('opens its own message after the call in a stream, its refusal part at content_index 0', () => {
    const events = translateChatStream(RESPONSES, [
      chatFrame({ role: 'assistant', content: 'Checking the file.' }),
      chatFrame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: JSON.stringify(TOOL_INPUT) } }] }),
      chatFrame({ refusal: REFUSAL }),
      chatFrame({}, 'tool_calls'),
    ]);
    const added = events.filter((e) => e.event === 'response.output_item.added').map((e) => [e.data.output_index, e.data.item.id]);
    expect(added).toEqual([[0, 'msg_chatcmpl-seg_1'], [1, 'fc_call_1'], [2, 'msg_chatcmpl-seg_2']]);
    const refusalDeltas = events.filter((e) => e.event === 'response.refusal.delta').map((e) => [e.data.output_index, e.data.item_id, e.data.content_index, e.data.delta]);
    expect(refusalDeltas).toEqual([[2, 'msg_chatcmpl-seg_2', 0, REFUSAL]]);
    const refusalDone = events.filter((e) => e.event === 'response.refusal.done').map((e) => [e.data.output_index, e.data.item_id, e.data.content_index, e.data.refusal]);
    expect(refusalDone).toEqual([[2, 'msg_chatcmpl-seg_2', 0, REFUSAL]]);
    const output = finalResponse(events).output;
    expect(output.map((item: Json) => [item.type, item.id, item.status])).toEqual([
      ['message', 'msg_chatcmpl-seg_1', 'completed'],
      ['function_call', 'fc_call_1', 'completed'],
      ['message', 'msg_chatcmpl-seg_2', 'completed'],
    ]);
    expect(parts(output[0])).toEqual([{ type: 'output_text', text: 'Checking the file.' }]);
    expect(parts(output[2])).toEqual([{ type: 'refusal', refusal: REFUSAL }]);
  });
});
