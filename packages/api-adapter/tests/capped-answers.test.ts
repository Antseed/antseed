import { describe, expect, it } from 'vitest';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { parseSseBuffer } from '../src/utils.js';
import { sseEvents, translateChatBody, translateChatStream } from './chat-stream-support.js';

// A chat seller's answer that its output cap (`finish_reason: "length"`) or a content filter
// (`finish_reason: "content_filter"`) cut off, translated for a Responses or a Messages client.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Json = Record<string, any>;

const RESPONSES: ServiceApiProtocol = 'openai-responses';
const MESSAGES: ServiceApiProtocol = 'anthropic-messages';
const USAGE = { prompt_tokens: 9, completion_tokens: 16 };

const frame = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-c', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;

/** The chat stream of an answer cut by `finish` after text, inside its reasoning, or inside a tool call. */
const cutStream = (finish: string, cut: 'text' | 'reasoning' | 'tool'): string[] => [
  frame({ role: 'assistant', reasoning_content: 'The user wants an essay.' }),
  ...(cut === 'reasoning' ? [] : [frame({ content: 'Essays are' })]),
  ...(cut === 'tool' ? [frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: '{"path":' } }] })] : []),
  frame({}, finish),
  `data: ${JSON.stringify({ id: 'chatcmpl-c', model: 'example-model', choices: [], usage: USAGE })}\n\n`,
];

const chatBody = (finish: string, cut: 'text' | 'reasoning' | 'tool'): Json => ({
  id: 'chatcmpl-c',
  object: 'chat.completion',
  model: 'example-model',
  choices: [{
    index: 0,
    message: {
      role: 'assistant',
      reasoning_content: 'The user wants an essay.',
      content: cut === 'reasoning' ? null : 'Essays are',
      ...(cut === 'tool' ? { tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'write', arguments: '{"path":' } }] } : {}),
    },
    finish_reason: finish,
  }],
  usage: USAGE,
});

const buffered = (to: ServiceApiProtocol, body: Json, includeReasoning = true): Json =>
  JSON.parse(decoder.decode(translateChatBody(to, body, false, includeReasoning))) as Json;

const bufferedAsStream = (to: ServiceApiProtocol, body: Json): Array<{ event: string | null; data: Json }> =>
  sseEvents(decoder.decode(translateChatBody(to, body, true)));

const REASONS: Array<{ finish: string; reason: string; stopReason: string }> = [
  { finish: 'length', reason: 'max_output_tokens', stopReason: 'max_tokens' },
  { finish: 'content_filter', reason: 'content_filter', stopReason: 'refusal' },
];

const lastResponseEvent = (events: Array<{ event: string | null; data: Json }>) =>
  events.filter((e) => e.event?.startsWith('response.') && (e.data.response as Json | undefined)?.status !== 'in_progress').at(-1)!;

const itemStatuses = (output: Json[]): Array<[string, unknown]> => output.map((item) => [item.type, item.status]);

describe.each(REASONS)('a chat answer cut by finish_reason $finish, for a Responses client', ({ finish, reason }) => {
  it('streams as response.incomplete with the reason, end_turn false, and the cut message incomplete', () => {
    const events = translateChatStream(RESPONSES, cutStream(finish, 'text'));
    const last = lastResponseEvent(events);

    expect(last.event).toBe('response.incomplete');
    expect(events.filter((e) => e.event === 'response.completed')).toEqual([]);
    expect(last.data.response).toMatchObject({ status: 'incomplete', incomplete_details: { reason }, end_turn: false, output_text: 'Essays are' });
    expect(itemStatuses(last.data.response.output)).toEqual([['reasoning', undefined], ['message', 'incomplete']]);
    const done = events.filter((e) => e.event === 'response.output_item.done').map((e) => e.data.item);
    expect(itemStatuses(done)).toEqual([['reasoning', undefined], ['message', 'incomplete']]);
    expect(events[0]!.data.response).not.toHaveProperty('incomplete_details');
  });

  it('is incomplete in the buffered answer too, sent as JSON or as a stream', () => {
    const answer = buffered(RESPONSES, chatBody(finish, 'text'));
    expect(answer).toMatchObject({ status: 'incomplete', incomplete_details: { reason }, end_turn: false, output_text: 'Essays are' });
    expect(itemStatuses(answer.output)).toEqual([['reasoning', undefined], ['message', 'incomplete']]);

    const events = bufferedAsStream(RESPONSES, chatBody(finish, 'text'));
    expect(events.at(-1)).toMatchObject({ event: 'response.incomplete', data: { response: { status: 'incomplete', incomplete_details: { reason }, end_turn: false } } });
    expect(events.filter((e) => e.event === 'response.completed')).toEqual([]);
  });

  it('keeps the reasoning item when the cap falls inside the reasoning, streamed and buffered', () => {
    const last = lastResponseEvent(translateChatStream(RESPONSES, cutStream(finish, 'reasoning')));
    expect(last.event).toBe('response.incomplete');
    expect(last.data.response).toMatchObject({ status: 'incomplete', incomplete_details: { reason }, end_turn: false, output_text: '' });
    expect(last.data.response.output).toEqual([expect.objectContaining({ type: 'reasoning', content: [{ type: 'reasoning_text', text: 'The user wants an essay.' }] })]);

    const answer = buffered(RESPONSES, chatBody(finish, 'reasoning'));
    expect(answer).toMatchObject({ status: 'incomplete', incomplete_details: { reason }, end_turn: false });
    expect(answer.output.map((item: Json) => item.type)).toEqual(['reasoning']);
  });

  it('is incomplete with an empty output for a client that keeps no reasoning state', () => {
    const last = lastResponseEvent(translateChatStream(RESPONSES, cutStream(finish, 'reasoning'), false));
    expect(last.event).toBe('response.incomplete');
    expect(last.data.response).toMatchObject({ status: 'incomplete', incomplete_details: { reason }, end_turn: false, output: [] });

    expect(buffered(RESPONSES, chatBody(finish, 'reasoning'), false)).toMatchObject({ status: 'incomplete', incomplete_details: { reason }, end_turn: false, output: [] });
  });

  it('marks a tool call cut mid-arguments incomplete, and the text before it whole', () => {
    const last = lastResponseEvent(translateChatStream(RESPONSES, cutStream(finish, 'tool')));
    expect(last.data.response).toMatchObject({ status: 'incomplete', incomplete_details: { reason }, end_turn: false });
    expect(itemStatuses(last.data.response.output)).toEqual([['reasoning', undefined], ['message', 'completed'], ['function_call', 'incomplete']]);

    const answer = buffered(RESPONSES, chatBody(finish, 'tool'));
    expect(answer).toMatchObject({ status: 'incomplete', end_turn: false });
    expect(itemStatuses(answer.output)).toEqual([['reasoning', undefined], ['message', 'completed'], ['function_call', 'incomplete']]);
  });
});

describe('a chat answer that finished, for a Responses client', () => {
  it('stays completed, with no incomplete_details, streamed and buffered', () => {
    const last = lastResponseEvent(translateChatStream(RESPONSES, cutStream('stop', 'text')));
    expect(last.event).toBe('response.completed');
    expect(last.data.response).toMatchObject({ status: 'completed', end_turn: true });
    expect(last.data.response).not.toHaveProperty('incomplete_details');
    expect(itemStatuses(last.data.response.output)).toEqual([['reasoning', undefined], ['message', 'completed']]);

    const answer = buffered(RESPONSES, chatBody('stop', 'text'));
    expect(answer).toMatchObject({ status: 'completed', end_turn: true });
    expect(answer).not.toHaveProperty('incomplete_details');
  });
});

describe.each(REASONS)('a chat answer cut by finish_reason $finish, for a Messages client', ({ finish, stopReason }) => {
  it(`streams a stop_reason ${stopReason}`, () => {
    const events = translateChatStream(MESSAGES, cutStream(finish, 'text'));
    const delta = events.find((e) => e.event === 'message_delta')!;
    expect(delta.data.delta.stop_reason).toBe(stopReason);
    expect(events.at(-1)!.event).toBe('message_stop');
  });

  it(`answers a stop_reason ${stopReason} buffered, sent as JSON or as a stream`, () => {
    expect(buffered(MESSAGES, chatBody(finish, 'text')).stop_reason).toBe(stopReason);
    const events = bufferedAsStream(MESSAGES, chatBody(finish, 'text'));
    expect(events.find((e) => e.event === 'message_delta')!.data.delta.stop_reason).toBe(stopReason);
  });
});

describe('a tool call the cap cut, which the seller calls finished', () => {
  // One seller ends an answer the cap cut inside a tool call with finish_reason "tool_calls", arguments cut mid-value.
  const answer = (args: string, completionTokens: number): Json => ({
    id: 'chatcmpl-c', object: 'chat.completion', model: 'example-model',
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'write', arguments: args } }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 9, completion_tokens: completionTokens },
  });
  const frames = (args: string, completionTokens: number): string[] => [
    frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: args } }] }),
    frame({}, 'tool_calls'),
    `data: ${JSON.stringify({ id: 'chatcmpl-c', model: 'example-model', choices: [], usage: { prompt_tokens: 9, completion_tokens: completionTokens } })}\n\n`,
  ];
  const bufferedWithCap = (body: Json, maxOutputTokens: number | null): Json => JSON.parse(decoder.decode(transformResponse(
    { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) },
    { from: 'openai-chat-completions', to: RESPONSES, fallbackModel: 'example-model', includeReasoning: true, maxOutputTokens },
  )!.body)) as Json;
  const streamedEventsWithCap = (f: string[], maxOutputTokens: number | null) => {
    const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to: RESPONSES, fallbackModel: 'example-model', includeReasoning: true, maxOutputTokens })!;
    let sse = '';
    for (const x of [...f, 'data: [DONE]\n\n']) for (const out of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(x), done: x.startsWith('data: [DONE]') })) sse += decoder.decode(out.data);
    return sseEvents(sse);
  };
  const streamedWithCap = (f: string[], maxOutputTokens: number | null): Json => {
    const last = streamedEventsWithCap(f, maxOutputTokens).at(-1)!;
    return { event: last.event, ...last.data.response };
  };

  it('is reported as cut by the cap when it used the whole cap and its arguments stop mid-value, streamed and buffered', () => {
    expect(bufferedWithCap(answer('{"path":', 600), 600)).toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, end_turn: false, output: [{ type: 'function_call', status: 'incomplete' }] });
    expect(streamedWithCap(frames('{"path":', 600), 600)).toMatchObject({ event: 'response.incomplete', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, end_turn: false });
  });

  it('checks the call written last, not the highest-numbered one, when parallel calls interleave', () => {
    // call_1 opens, call_2 is written whole, then call_1 goes on and is cut mid-value.
    const interleaved = [
      frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: '{"path":"a' } }] }),
      frame({ tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'write', arguments: '{"path":"b"}' } }] }),
      frame({ tool_calls: [{ index: 0, function: { arguments: '.txt","text":' } }] }),
      frame({}, 'tool_calls'),
      `data: ${JSON.stringify({ id: 'chatcmpl-c', model: 'example-model', choices: [], usage: { prompt_tokens: 9, completion_tokens: 600 } })}\n\n`,
    ];
    const final = streamedWithCap(interleaved, 600);
    expect(final).toMatchObject({ event: 'response.incomplete', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } });
    expect(Object.fromEntries(final.output.map((item: Json) => [item.call_id, item.status]))).toEqual({ call_1: 'incomplete', call_2: 'completed' });
  });

  it('ignores an empty delta for a whole call when it picks the call written last', () => {
    // The finish frame names call_2 again with no arguments: call_1 is still the one the cap cut.
    const withEmptyDelta = [
      frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: '{"path":"a' } }] }),
      frame({ tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'write', arguments: '{"path":"b"}' } }] }),
      frame({ tool_calls: [{ index: 0, function: { arguments: '.txt","text":' } }] }),
      frame({ tool_calls: [{ index: 1, function: { arguments: '' } }] }, 'tool_calls'),
      `data: ${JSON.stringify({ id: 'chatcmpl-c', model: 'example-model', choices: [], usage: { prompt_tokens: 9, completion_tokens: 600 } })}\n\n`,
    ];
    const final = streamedWithCap(withEmptyDelta, 600);
    expect(final).toMatchObject({ event: 'response.incomplete', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } });
    expect(Object.fromEntries(final.output.map((item: Json) => [item.call_id, item.status]))).toEqual({ call_1: 'incomplete', call_2: 'completed' });
  });

  it('is reported as cut by the cap when finish_reason is omitted (null) at the cap with cut arguments', () => {
    const nullFinishFrames = [
      frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: '{"path":' } }] }),
      `data: ${JSON.stringify({ id: 'chatcmpl-c', model: 'example-model', choices: [], usage: { prompt_tokens: 9, completion_tokens: 600 } })}\n\n`,
    ];
    expect(streamedWithCap(nullFinishFrames, 600)).toMatchObject({ event: 'response.incomplete', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, end_turn: false });
  });

  it('reports cut by the cap when an earlier parallel call is truncated even if the last call is complete, marking only the truncated call incomplete', () => {
    const parallelFrames = [
      frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: '{"path":' } }] }),
      frame({ tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'write', arguments: '{"path":"b"}' } }] }),
      frame({}, 'tool_calls'),
      `data: ${JSON.stringify({ id: 'chatcmpl-c', model: 'example-model', choices: [], usage: { prompt_tokens: 9, completion_tokens: 600 } })}\n\n`,
    ];
    const events = streamedEventsWithCap(parallelFrames, 600);
    const streamed = lastResponseEvent(events);
    expect({ event: streamed.event, ...streamed.data.response }).toMatchObject({
      event: 'response.incomplete', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, end_turn: false,
    });
    const statusesById = (items: Json[]) => Object.fromEntries(items.filter((item) => item.type === 'function_call').map((item) => [item.call_id, item.status]));
    expect(statusesById(streamed.data.response.output)).toEqual({ call_1: 'incomplete', call_2: 'completed' });
    expect(statusesById(events.filter((e) => e.event === 'response.output_item.done').map((e) => e.data.item))).toEqual({ call_1: 'incomplete', call_2: 'completed' });

    const parallelBody: Json = {
      id: 'chatcmpl-c', object: 'chat.completion', model: 'example-model',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'write', arguments: '{"path":' } },
            { id: 'call_2', type: 'function', function: { name: 'write', arguments: '{"path":"b"}' } },
          ],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 9, completion_tokens: 600 },
    };
    const buffered = bufferedWithCap(parallelBody, 600);
    expect(buffered).toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, end_turn: false });
    expect(statusesById(buffered.output)).toEqual({ call_1: 'incomplete', call_2: 'completed' });
  });

  it('is reported as cut by the cap when a Chat tool call has empty or whitespace arguments at the cap, while preserving native empty Messages inputs', () => {
    for (const emptyArgs of ['', '   ']) {
      expect(bufferedWithCap(answer(emptyArgs, 600), 600)).toMatchObject({
        status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, end_turn: false,
        output: [{ type: 'function_call', status: 'incomplete' }],
      });
      const streamed = streamedWithCap(frames(emptyArgs, 600), 600);
      expect(streamed).toMatchObject({
        event: 'response.incomplete', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, end_turn: false,
        output: [{ type: 'function_call', status: 'incomplete' }],
      });
    }

    // Parallel call cut before its first argument byte while a sibling is complete marks only the empty call incomplete.
    const parallelEmpty = [
      frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: '' } }] }),
      frame({ tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'write', arguments: '{"path":"b"}' } }] }),
      frame({}, 'tool_calls'),
      `data: ${JSON.stringify({ id: 'chatcmpl-c', model: 'example-model', choices: [], usage: { prompt_tokens: 9, completion_tokens: 600 } })}\n\n`,
    ];
    const parallelStream = streamedWithCap(parallelEmpty, 600);
    expect(parallelStream).toMatchObject({ event: 'response.incomplete', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } });
    expect(Object.fromEntries(parallelStream.output.map((item: Json) => [item.call_id, item.status]))).toEqual({ call_1: 'incomplete', call_2: 'completed' });

    // Under the cap, an empty Chat argument string is untouched.
    expect(bufferedWithCap(answer('', 200), 600)).toMatchObject({ status: 'completed' });
    expect(streamedWithCap(frames('', 200), 600)).toMatchObject({ event: 'response.completed' });

    // A Messages seller's native empty tool_use input ({}, with no input_json_delta) remains completed at the cap.
    const msgAdapter = createStreamingAdapter({ from: MESSAGES, to: RESPONSES, fallbackModel: 'example-model', maxOutputTokens: 600 })!;
    const msgSse = [
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_e', model: 'example-model', usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'ping', input: {} } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 600 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('');
    const msgOut = msgAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(msgSse), done: true }).map((c) => decoder.decode(c.data)).join('');
    expect(lastResponseEvent(sseEvents(msgOut))).toMatchObject({ event: 'response.completed' });
    const msgBuffered = JSON.parse(decoder.decode(transformResponse(
      {
        requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' },
        body: encoder.encode(JSON.stringify({
          id: 'msg_e', type: 'message', role: 'assistant', model: 'example-model',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'ping', input: {} }],
          stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 600 },
        })),
      },
      { from: MESSAGES, to: RESPONSES, fallbackModel: 'example-model', maxOutputTokens: 600 },
    )!.body)) as Json;
    expect(msgBuffered).toMatchObject({ status: 'completed', output: [{ type: 'function_call', status: 'completed' }] });
  });

  it('stays finished when its arguments are whole, when it stayed under the cap, or when no cap was set', () => {
    expect(bufferedWithCap(answer('{"path":"a"}', 600), 600)).toMatchObject({ status: 'completed' });
    expect(bufferedWithCap(answer('{"path":', 200), 600)).toMatchObject({ status: 'completed' });
    expect(bufferedWithCap(answer('{"path":', 600), null)).toMatchObject({ status: 'completed' });
    expect(streamedWithCap(frames('{"path":"a"}', 600), 600)).toMatchObject({ event: 'response.completed' });
    expect(streamedWithCap(frames('{"path":', 200), 600)).toMatchObject({ event: 'response.completed' });
  });
});

describe('a cap that cuts an answer with parallel tool calls', () => {
  // call_1 is whole, call_2 stopped mid-value before the last call started, call_3 was being written at the cut.
  const calls = [
    { id: 'call_1', args: '{"path":"a.txt"}' },
    { id: 'call_2', args: '{"path":' },
    { id: 'call_3', args: '{"path":"c.txt"}' },
  ];
  const expected = { call_1: 'completed', call_2: 'incomplete', call_3: 'incomplete' };
  const statusesById = (items: Json[]) => Object.fromEntries(items.filter((item) => item.type === 'function_call').map((item) => [item.call_id, item.status]));

  it('marks each call by itself: a whole earlier call completed, a cut earlier call and the last one incomplete', () => {
    const frames = [
      frame({ role: 'assistant' }),
      ...calls.map((call, index) => frame({ tool_calls: [{ index, id: call.id, type: 'function', function: { name: 'write', arguments: call.args } }] })),
      frame({}, 'length'),
    ];
    const events = translateChatStream(RESPONSES, frames);
    const final = events.find((e) => e.event === 'response.incomplete')!.data.response;
    expect(statusesById(final.output)).toEqual(expected);
    expect(statusesById(events.filter((e) => e.event === 'response.output_item.done').map((e) => e.data.item))).toEqual(expected);

    const body: Json = {
      id: 'chatcmpl-c', object: 'chat.completion', model: 'example-model',
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: calls.map((call) => ({ id: call.id, type: 'function', function: { name: 'write', arguments: call.args } })) }, finish_reason: 'length' }],
      usage: USAGE,
    };
    expect(statusesById(JSON.parse(decoder.decode(translateChatBody(RESPONSES, body))).output)).toEqual(expected);
  });
});

describe('a Messages seller answer stopped by refusal, for a Responses client', () => {
  it('maps refusal to incomplete with content_filter, streamed and buffered', () => {
    const adapter = createStreamingAdapter({ from: MESSAGES, to: RESPONSES, fallbackModel: 'example-model' })!;
    const sse = [
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_r', model: 'example-model', usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Cannot' } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 2 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('');
    const out = adapter.adaptChunk({ requestId: 'r', data: encoder.encode(sse), done: true }).map((c) => decoder.decode(c.data)).join('');
    const last = lastResponseEvent(sseEvents(out));
    expect(last.event).toBe('response.incomplete');
    expect(last.data.response).toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'content_filter' } });

    const bufferedRes = transformResponse(
      {
        requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' },
        body: encoder.encode(JSON.stringify({
          id: 'msg_r', type: 'message', role: 'assistant', model: 'example-model',
          content: [{ type: 'text', text: 'Cannot' }], stop_reason: 'refusal', usage: { input_tokens: 5, output_tokens: 2 },
        })),
      },
      { from: MESSAGES, to: RESPONSES, fallbackModel: 'example-model' },
    )!;
    expect(JSON.parse(decoder.decode(bufferedRes.body))).toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'content_filter' } });
  });
});

describe('a Responses seller answer ending with response.incomplete', () => {
  it.each([
    { reason: 'max_output_tokens', chatFinish: 'length', messagesStop: 'max_tokens' },
    { reason: 'content_filter', chatFinish: 'content_filter', messagesStop: 'refusal' },
  ])('completes Chat and Messages streams with the mapped finish reason for $reason', ({ reason, chatFinish, messagesStop }) => {
    const responsesSse = [
      `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_inc', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Partial' })}\n\n`,
      `event: response.incomplete\ndata: ${JSON.stringify({
        type: 'response.incomplete',
        response: {
          id: 'resp_inc', model: 'example-model', status: 'incomplete',
          incomplete_details: { reason },
          output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text: 'Partial' }] }],
          usage: { input_tokens: 6, output_tokens: 4 },
        },
      })}\n\n`,
    ].join('');

    const toChat = createStreamingAdapter({ from: RESPONSES, to: 'openai-chat-completions', fallbackModel: 'example-model' })!;
    const chatSse = toChat.adaptChunk({ requestId: 'r', data: encoder.encode(responsesSse), done: true }).map((c) => decoder.decode(c.data)).join('');
    const chatEvents = parseSseBuffer(chatSse).events;
    expect(chatEvents.at(-1)?.data).toBe('[DONE]');
    const chatPayloads = chatEvents.filter((e) => e.data !== '[DONE]').map((e) => JSON.parse(e.data) as Json);
    expect(chatPayloads.some((p) => p.choices?.[0]?.finish_reason === chatFinish)).toBe(true);

    const toMessages = createStreamingAdapter({ from: RESPONSES, to: MESSAGES, fallbackModel: 'example-model' })!;
    const messagesSse = toMessages.adaptChunk({ requestId: 'r', data: encoder.encode(responsesSse), done: true }).map((c) => decoder.decode(c.data)).join('');
    const msgEvents = sseEvents(messagesSse);
    expect(msgEvents.find((e) => e.event === 'message_delta')?.data.delta.stop_reason).toBe(messagesStop);
    expect(msgEvents.at(-1)?.event).toBe('message_stop');
  });
});
