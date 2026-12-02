import { describe, expect, it } from 'vitest';
import { createStreamingAdapter, type ServiceApiStreamTransformOptions } from '../src/stream-transform.js';
import { createJsonObjectPrefixReader } from '../src/json-prefix.js';
import { transformRequest } from '../src/request-transform.js';
import { transformResponse } from '../src/response-transform.js';
import { parseSseBuffer } from '../src/utils.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const CHAT = 'openai-chat-completions';
const MESSAGES = 'anthropic-messages';
const RESPONSES = 'openai-responses';

type Event = { event: string | null; data: Record<string, any> };

/** Each chunk fed as it is (none is the last until `end`), and the client's events after each one. */
function run(options: ServiceApiStreamTransformOptions, chunks: string[], { end = true, requestId = 'r' } = {}): { perChunk: Event[][]; all: Event[] } {
  const adapter = createStreamingAdapter({ fallbackModel: 'example-model', includeReasoning: true, ...options })!;
  const perChunk: Event[][] = [];
  const feed = (text: string, done: boolean) => {
    let sse = '';
    for (const out of adapter.adaptChunk({ requestId, data: encoder.encode(text), done })) sse += decoder.decode(out.data);
    perChunk.push(parseSseBuffer(sse).events.filter((e) => e.data !== '[DONE]').map((e) => ({ event: e.event, data: JSON.parse(e.data) })));
  };
  for (const chunk of chunks) feed(chunk, false);
  if (end) feed('', true);
  return { perChunk, all: perChunk.flat() };
}

const chat = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) =>
  `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'example-model', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
const DONE = 'data: [DONE]\n\n';
const names = (events: Event[]) => events.map((e) => e.event ?? e.data.type);
const toolInputs = (events: Event[]) => {
  const inputs = new Map<number, string>();
  for (const e of events) if (e.data.type === 'content_block_delta' && e.data.delta.type === 'input_json_delta') inputs.set(e.data.index, (inputs.get(e.data.index) ?? '') + e.data.delta.partial_json);
  return inputs;
};

describe('a Chat stream\'s end (AS9, AS10)', () => {
  it('ends the client\'s stream at [DONE], before the connection closes', () => {
    const { perChunk } = run({ from: CHAT, to: MESSAGES }, [chat({ role: 'assistant', content: 'Hi' }), chat({}, 'stop'), DONE], { end: false });
    expect(names(perChunk[2]!)).toContain('message_stop');
  });

  it('takes [DONE] without a finish reason as a cut stream', () => {
    const { all } = run({ from: CHAT, to: MESSAGES }, [chat({ role: 'assistant', content: 'Hi' }), DONE]);
    expect(names(all)).toContain('error');
    expect(names(all)).not.toContain('message_stop');
  });

  it('ignores content a choice sends after it finished', () => {
    const { all } = run({ from: CHAT, to: MESSAGES }, [chat({ role: 'assistant', content: 'A' }), chat({}, 'stop'), chat({ content: 'B' }), DONE]);
    const text = all.filter((e) => e.data.delta?.type === 'text_delta').map((e) => e.data.delta.text).join('');
    expect(text).toBe('A');
  });
});

describe('a Chat stream that is not readable (AS7)', () => {
  it('fails on a frame whose data is not JSON', () => {
    const { all } = run({ from: CHAT, to: MESSAGES }, [chat({ role: 'assistant', content: 'A' }), 'data: {oops\n\n', chat({}, 'stop'), DONE]);
    expect(names(all)).toContain('error');
    expect(names(all)).not.toContain('message_stop');
  });

  it('fails on an error the seller reports after its finish reason, before [DONE]', () => {
    const { all } = run({ from: CHAT, to: MESSAGES }, [chat({ role: 'assistant', content: 'A' }), chat({}, 'stop'), 'data: {"error":{"message":"usage lost","type":"server_error"}}\n\n', DONE]);
    expect(names(all)).toContain('error');
    expect(names(all)).not.toContain('message_stop');
  });
});

describe('parallel calls of a Chat stream (AS18, AS4)', () => {
  it('keeps calls at different indexes apart even when they share an id', () => {
    const { all } = run({ from: CHAT, to: MESSAGES }, [
      chat({ role: 'assistant', tool_calls: [{ index: 0, id: 'tool_a', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] }),
      chat({ tool_calls: [{ index: 1, id: 'tool_a', type: 'function', function: { name: 'g', arguments: '{"b":2}' } }] }),
      chat({}, 'tool_calls'), DONE,
    ]);
    const starts = all.filter((e) => e.data.type === 'content_block_start' && e.data.content_block.type === 'tool_use');
    expect(starts.map((e) => e.data.content_block.name)).toEqual(['f', 'g']);
    expect([...toolInputs(all).values()]).toEqual(['{"a":1}', '{"b":2}']);
  });

  it('starts a call only once its id and name are known', () => {
    const { all } = run({ from: CHAT, to: MESSAGES }, [
      chat({ role: 'assistant', tool_calls: [{ index: 0 }] }),
      chat({ tool_calls: [{ index: 0, id: 'call_x', type: 'function', function: { name: 'look', arguments: '{}' } }] }),
      chat({}, 'tool_calls'), DONE,
    ]);
    const start = all.find((e) => e.data.type === 'content_block_start' && e.data.content_block.type === 'tool_use')!;
    expect(start.data.content_block).toMatchObject({ id: 'call_x', name: 'look' });
  });
});

describe('tool arguments a client can act on (AS3, AS1)', () => {
  it('fails a stream whose call arguments are not whole JSON when nothing cut them', () => {
    const { all } = run({ from: CHAT, to: MESSAGES }, [
      chat({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'rm', arguments: '{"path":"/tm' } }] }),
      chat({}, 'tool_calls'), DONE,
    ]);
    expect(names(all)).toContain('error');
    expect(names(all)).not.toContain('message_stop');
  });

  it('keeps a call\'s arguments whole when text arrives before they end', () => {
    const { all } = run({ from: CHAT, to: MESSAGES }, [
      chat({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":' } }] }),
      chat({ content: 'note' }),
      chat({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }),
      chat({}, 'tool_calls'), DONE,
    ]);
    expect([...toolInputs(all).values()]).toEqual(['{"a":1}']);
    expect(all.some((e) => e.data.delta?.text === 'note')).toBe(true);
  });
});

describe('tool arguments a Messages SDK parses at every step (AS2, NE2)', () => {
  it('never sends whitespace alone, and sends a number only once it has ended', () => {
    const { all } = run({ from: CHAT, to: MESSAGES }, [
      chat({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'f', arguments: ' ' } }] }),
      chat({ tool_calls: [{ index: 0, function: { arguments: '{"a":1e' } }] }),
      chat({ tool_calls: [{ index: 0, function: { arguments: '-2}' } }] }),
      chat({}, 'tool_calls'), DONE,
    ]);
    const deltas = all.filter((e) => e.data.delta?.type === 'input_json_delta').map((e) => e.data.delta.partial_json as string);
    expect(deltas.every((delta) => delta.trim().length > 0)).toBe(true);
    expect(deltas.some((delta) => /\de$/.test(delta))).toBe(false);
    expect(JSON.parse(deltas.join(''))).toEqual({ a: 0.01 });
  });

  it('accepts only number prefixes RFC 8259 allows', () => {
    // Each stops at the first character no number prefix may have: the `.` or `e` right after `-`, the `e` after `1.`.
    for (const [bad, valid] of [['{"a": -.5}', 7], ['{"a": -e1}', 7], ['{"a": 1.e2}', 8]] as const) {
      expect(createJsonObjectPrefixReader().feed(bad), bad).toBe(valid);
    }
    expect(createJsonObjectPrefixReader().feed('{"a": -0.5e-3}')).toBe('{"a": -0.5e-3}'.length);
  });
});

describe('ids, usage and headers of a translated stream (AS17b, AR30a, AS34)', () => {
  it('gives a stream without an id of its own one no other stream has', () => {
    const frame = `data: ${JSON.stringify({ object: 'chat.completion.chunk', model: 'example-model', choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'stop' }] })}\n\n`;
    const first = run({ from: CHAT, to: MESSAGES }, [frame, DONE], { requestId: 'req-1' }).all.find((e) => e.data.type === 'message_start')!;
    const second = run({ from: CHAT, to: MESSAGES }, [frame, DONE], { requestId: 'req-2' }).all.find((e) => e.data.type === 'message_start')!;
    expect(first.data.message.id).not.toBe(second.data.message.id);
  });

  it('gives a Chat client usage only when it asked, in a chunk of its own', () => {
    const messagesStream = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[],"usage":{"input_tokens":3,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    const without = run({ from: MESSAGES, to: CHAT, includeUsage: false }, messagesStream).all;
    expect(without.some((e) => e.data.usage)).toBe(false);
    const withUsage = run({ from: MESSAGES, to: CHAT, includeUsage: true }, messagesStream).all;
    const usageChunks = withUsage.filter((e) => e.data.usage);
    expect(usageChunks).toHaveLength(1);
    expect(usageChunks[0]!.data.choices).toEqual([]);
    expect(withUsage.filter((e) => !e.data.usage).every((e) => e.data.usage === null)).toBe(true);
  });

  it('tells transformRequest\'s caller whether a Chat client asked for usage', () => {
    const body = (streamOptions: unknown) => encoder.encode(JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }], ...(streamOptions ? { stream_options: streamOptions } : {}) }));
    const req = (streamOptions: unknown) => ({ requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: {}, body: body(streamOptions) });
    expect(transformRequest(req({ include_usage: true }), { from: CHAT, to: MESSAGES })!.includeUsage).toBe(true);
    expect(transformRequest(req(null), { from: CHAT, to: MESSAGES })!.includeUsage).toBe(false);
  });

  it('starts the client\'s stream with one content type and no stale length', () => {
    const adapter = createStreamingAdapter({ from: CHAT, to: MESSAGES })!;
    const start = adapter.adaptStart({ requestId: 'r', statusCode: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Content-Length': '99', 'Content-Encoding': 'gzip' }, body: new Uint8Array(0) });
    const names = Object.keys(start.headers).map((name) => name.toLowerCase());
    expect(names.filter((name) => name === 'content-type')).toHaveLength(1);
    expect(names).not.toContain('content-length');
    expect(names).not.toContain('content-encoding');
  });

  it('a buffered answer streamed to a Chat client follows include_usage too', () => {
    const answer = { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'Hi' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
    const sse = decoder.decode(transformResponse({ requestId: 'r', statusCode: 200, headers: {}, body: encoder.encode(JSON.stringify(answer)) }, { from: MESSAGES, to: CHAT, streamRequested: true, includeUsage: false })!.body);
    expect(sse).not.toMatch(/"usage":\{/);
  });
});
