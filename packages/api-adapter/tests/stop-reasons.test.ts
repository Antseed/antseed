import { describe, expect, it } from 'vitest';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { parseSseBuffer } from '../src/utils.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Json = Record<string, any>;

const CHAT = 'openai-chat-completions' satisfies ServiceApiProtocol;
const MESSAGES = 'anthropic-messages' satisfies ServiceApiProtocol;

/** The upstream's frames, one read each and an empty final read, translated as the buyer does: the client's events. */
function translate(from: ServiceApiProtocol, to: ServiceApiProtocol, frames: string[]): Array<{ data: Json }> {
  const adapter = createStreamingAdapter({ from, to, fallbackModel: 'example-model' })!;
  let sse = '';
  for (const f of frames) for (const out of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(f), done: false })) sse += decoder.decode(out.data);
  for (const out of adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true })) sse += decoder.decode(out.data);
  return sseData(sse);
}

function sseData(sse: string): Array<{ data: Json }> {
  return parseSseBuffer(sse).events
    .filter((e) => e.data !== '[DONE]')
    .map((e) => ({ data: JSON.parse(e.data) as Json }));
}

const typed = (type: string, body: Json): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
const chatChunk = (delta: Json, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

/** The finish_reason a Chat Completions client reads from its stream. */
const chatFinish = (events: Array<{ data: Json }>): string | null =>
  events.map(({ data }) => data.choices?.[0]?.finish_reason).filter(Boolean).at(-1) ?? null;

/** The stop_reason a Messages client reads from its stream. */
const messagesStop = (events: Array<{ data: Json }>): string | null =>
  events.find(({ data }) => data.type === 'message_delta')?.data.delta.stop_reason ?? null;

describe('stop reasons outside the client\'s own set', () => {
  const messagesStream = (stopReason: string): string[] => [
    typed('message_start', { message: { id: 'msg_1', model: 'm', usage: { input_tokens: 10, output_tokens: 0 } } }),
    typed('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
    typed('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Done' } }),
    typed('content_block_stop', { index: 0 }),
    typed('message_delta', { delta: { stop_reason: stopReason, stop_sequence: stopReason === 'stop_sequence' ? 'END' : null }, usage: { output_tokens: 5 } }),
    typed('message_stop', {}),
  ];
  const messagesBody = (stopReason: string): Json => ({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'm',
    content: [{ type: 'text', text: 'Done' }], stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 },
  });
  const translateBody = (from: ServiceApiProtocol, to: ServiceApiProtocol, body: Json, streamRequested = false): Json | string => {
    const out = transformResponse(
      { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) },
      { from, to, streamRequested, fallbackModel: 'example-model' },
    )!;
    const text = decoder.decode(out.body);
    return streamRequested ? text : JSON.parse(text);
  };

  it.each(['stop_sequence', 'pause_turn', 'compaction', 'some_future_reason'])('a Messages seller\'s %s reaches a Chat client as stop', (stopReason) => {
    expect(chatFinish(translate(MESSAGES, CHAT, messagesStream(stopReason)))).toBe('stop');
    expect((translateBody(MESSAGES, CHAT, messagesBody(stopReason)) as Json).choices[0].finish_reason).toBe('stop');
    expect(chatFinish(sseData(translateBody(MESSAGES, CHAT, messagesBody(stopReason), true) as string))).toBe('stop');
  });

  it('a Messages seller\'s unknown reason with a tool call reaches a Chat client as tool_calls', () => {
    const body = { ...messagesBody('some_future_reason'), content: [{ type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } }] };
    expect((translateBody(MESSAGES, CHAT, body) as Json).choices[0].finish_reason).toBe('tool_calls');
  });

  it('a Chat seller\'s reason outside the Messages set reaches a Messages client as end_turn, or tool_use with a call', () => {
    const chatStream = (finishReason: string, withCall = false): string[] => [
      chatChunk({ role: 'assistant', content: '' }),
      withCall
        ? chatChunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] })
        : chatChunk({ content: 'Done' }),
      chatChunk({}, finishReason),
    ];
    expect(messagesStop(translate(CHAT, MESSAGES, chatStream('insufficient_system_resource')))).toBe('end_turn');
    expect(messagesStop(translate(CHAT, MESSAGES, chatStream('eos', true)))).toBe('tool_use');
    const chatBody = { id: 'chatcmpl-1', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'Done' }, finish_reason: 'eos' }] };
    expect((translateBody(CHAT, MESSAGES, chatBody) as Json).stop_reason).toBe('end_turn');
  });
});
