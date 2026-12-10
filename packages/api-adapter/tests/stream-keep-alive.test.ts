import { describe, expect, it } from 'vitest';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { sseEvents } from './chat-stream-support.js';
import { type StreamingResponseAdapter } from '../src/utils.js';

// While a seller is silent (some write a whole tool call's arguments in one chunk at the end), the translated
// stream asks for a keep-alive event: one the client's protocol defines, so its stream reader counts it as
// activity, and that changes nothing in the answer.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Json = Record<string, any>;

const frame = (delta: Record<string, unknown>, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-k', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

const adapterFor = (to: ServiceApiProtocol): StreamingResponseAdapter =>
  createStreamingAdapter({ from: 'openai-chat-completions', to, fallbackModel: 'example-model', includeReasoning: true })!;

const feed = (adapter: StreamingResponseAdapter, data: string, done = false): string =>
  adapter.adaptChunk({ requestId: 'r', data: encoder.encode(data), done }).map((out) => decoder.decode(out.data)).join('');

const keepAlive = (adapter: StreamingResponseAdapter): string | null => {
  const bytes = adapter.keepAlive?.() ?? null;
  return bytes === null ? null : decoder.decode(bytes);
};

const events = (sse: string): Array<{ event: string | null; data: Json }> =>
  sseEvents(sse);

/** A stream where the seller goes silent after the text, then sends a whole tool call at once. */
function silentToolCallStream(to: ServiceApiProtocol, silences: number): { sse: string; keepAlives: string[]; before: string | null; after: string | null } {
  const adapter = adapterFor(to);
  const before = keepAlive(adapter);
  let sse = feed(adapter, frame({ role: 'assistant', content: 'Writing the file.' }));
  const keepAlives: string[] = [];
  for (let i = 0; i < silences; i++) {
    const bytes = keepAlive(adapter);
    if (bytes !== null) keepAlives.push(bytes);
    sse += bytes ?? '';
  }
  sse += feed(adapter, frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: '{"path":"a.txt","text":"hello"}' } }] }));
  sse += feed(adapter, frame({}, 'tool_calls'));
  sse += feed(adapter, 'data: [DONE]\n\n', true);
  return { sse, keepAlives, before, after: keepAlive(adapter) };
}

describe('a keep-alive in a translated Responses stream', () => {
  it('is a response.in_progress event for the same response, numbered in sequence with the rest', () => {
    const { sse, keepAlives } = silentToolCallStream('openai-responses', 3);
    expect(keepAlives).toHaveLength(3);

    const all = events(sse);
    const created = all.find((e) => e.event === 'response.created')!.data.response;
    const inProgress = all.filter((e) => e.event === 'response.in_progress');
    expect(inProgress).toHaveLength(3);
    for (const { data } of inProgress) {
      expect(data.type).toBe('response.in_progress');
      expect(data.response).toMatchObject({ id: created.id, object: 'response', model: created.model, status: 'in_progress' });
    }
    expect(all.map((e) => e.data.sequence_number)).toEqual(all.map((_, i) => i));
  });

  it('leaves the answer as it is without keep-alives', () => {
    const plain = silentToolCallStream('openai-responses', 0).sse;
    const kept = silentToolCallStream('openai-responses', 2).sse;
    // Two adapters made a moment apart can straddle a second: the clock is not what is compared.
    const withoutClock = (sse: string) => sse.replace(/"created_at":\d+/g, '"created_at":0');
    const strip = (sse: string) => events(withoutClock(sse))
      .filter((e) => e.event !== 'response.in_progress')
      .map(({ event, data: { sequence_number: _n, ...data } }) => ({ event, data }));
    expect(strip(kept)).toEqual(strip(plain));
    const completed = events(kept).find((e) => e.event === 'response.completed')!.data.response;
    expect(completed.output.map((item: Json) => item.type)).toEqual(['message', 'function_call']);
  });

  it('is not sent before the response started, nor after it ended', () => {
    const { before, after } = silentToolCallStream('openai-responses', 1);
    expect(before).toBeNull();
    expect(after).toBeNull();
  });
});

describe('a keep-alive in a translated Messages stream', () => {
  it('is Anthropic\'s ping event, between message_start and message_stop only', () => {
    const { sse, keepAlives, before, after } = silentToolCallStream('anthropic-messages', 2);
    expect(before).toBeNull();
    expect(after).toBeNull();
    expect(keepAlives).toEqual(['event: ping\ndata: {"type":"ping"}\n\n', 'event: ping\ndata: {"type":"ping"}\n\n']);
    const names = events(sse).map((e) => e.event);
    expect(names.indexOf('ping')).toBeGreaterThan(names.indexOf('message_start'));
    expect(names.lastIndexOf('ping')).toBeLessThan(names.indexOf('message_stop'));
  });
});

describe('a keep-alive in a translated Chat Completions stream', () => {
  it('is never exposed: Chat Completions defines no keep-alive event', () => {
    const adapter = createStreamingAdapter({ from: 'anthropic-messages', to: 'openai-chat-completions' })!;
    expect(adapter.keepAlive).toBeUndefined();
    feed(adapter, `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`);
    expect(keepAlive(adapter)).toBeNull();
  });
});

describe('a chat seller that opens with only the assistant role, then pauses', () => {
  for (const to of ['openai-responses', 'anthropic-messages'] as ServiceApiProtocol[]) {
    it(`starts the ${to} stream at once, so the pause gets keep-alives`, () => {
      const adapter = adapterFor(to);
      const opened = feed(adapter, frame({ role: 'assistant', content: '' }));
      expect(events(opened).map((e) => e.event)[0]).toBe(to === 'openai-responses' ? 'response.created' : 'message_start');
      expect(keepAlive(adapter)).not.toBeNull();
    });

    it(`preserves real id and model for ${to} when the opening role-only frame lacks metadata`, () => {
      const adapter = adapterFor(to);
      const opening = feed(adapter, `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
      expect(opening).toBe('');
      const content = feed(adapter, `data: ${JSON.stringify({ id: 'chatcmpl-real', model: 'real-model', choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: null }] })}\n\n`);
      const first = events(content)[0]!;
      if (to === 'openai-responses') {
        expect(first.event).toBe('response.created');
        expect(first.data.response).toMatchObject({ id: 'chatcmpl-real', model: 'real-model' });
      } else {
        expect(first.event).toBe('message_start');
        expect(first.data.message).toMatchObject({ id: 'chatcmpl-real', model: 'real-model' });
      }
    });

    it(`uses the seller's model for ${to} when it arrives after an id-only role frame before any heartbeat`, () => {
      const adapter = adapterFor(to);
      const opening = feed(adapter, `data: ${JSON.stringify({ id: 'chatcmpl-id-only', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
      expect(opening).toBe('');
      let sse = feed(adapter, `data: ${JSON.stringify({ model: 'seller-real-model', choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: null }] })}\n\n`);
      sse += feed(adapter, `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      sse += feed(adapter, 'data: [DONE]\n\n', true);
      const all = events(sse);
      const first = all[0]!;
      if (to === 'openai-responses') {
        expect(first.event).toBe('response.created');
        expect(first.data.response).toMatchObject({ id: 'chatcmpl-id-only', model: 'seller-real-model' });
        expect(all.at(-1)!.event).toBe('response.completed');
        expect(all.at(-1)!.data.response).toMatchObject({ id: 'chatcmpl-id-only', model: 'seller-real-model' });
      } else {
        expect(first.event).toBe('message_start');
        expect(first.data.message).toMatchObject({ id: 'chatcmpl-id-only', model: 'seller-real-model' });
      }
    });

    it(`still sends keep-alives for ${to} after an id-only role frame when a heartbeat fires before model metadata arrives`, () => {
      const adapter = adapterFor(to);
      adapter.adaptStart({ requestId: 'req-id-only', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() });
      expect(feed(adapter, `data: ${JSON.stringify({ id: 'chatcmpl-id-only', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`)).toBe('');
      const hb = keepAlive(adapter);
      expect(hb).not.toBeNull();
      if (to === 'openai-responses') {
        expect(events(hb!)[0]!.data.response).toMatchObject({ id: 'resp_req-id-only', model: 'example-model' });
      } else {
        expect(hb).toBe('event: ping\ndata: {"type":"ping"}\n\n');
      }
    });
  }
});

describe('keep-alives after 2xx SSE headers before the first seller event', () => {
  const start200 = { requestId: 'r', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() };
  const start500 = { requestId: 'r', statusCode: 500, headers: { 'content-type': 'application/json' }, body: new Uint8Array() };

  it('opens a Responses stream with a locked response ID on the first heartbeat and keeps it consistent through completion', () => {
    const adapter = adapterFor('openai-responses');
    expect(keepAlive(adapter)).toBeNull();
    adapter.adaptStart(start200);
    const firstHb = keepAlive(adapter)!;
    const secondHb = keepAlive(adapter)!;
    expect(firstHb).not.toBeNull();
    expect(secondHb).not.toBeNull();

    let sse = firstHb + secondHb;
    sse += feed(adapter, frame({ role: 'assistant', content: 'Hello.' }));
    sse += feed(adapter, frame({}, 'stop'));
    sse += feed(adapter, 'data: [DONE]\n\n', true);

    const all = events(sse);
    expect(all.filter((e) => e.event === 'response.created')).toHaveLength(1);
    expect(all.filter((e) => e.event === 'response.in_progress')).toHaveLength(2);
    const createdId = all.find((e) => e.event === 'response.created')!.data.response.id;
    expect(createdId).toBe('resp_r');
    for (const ev of all.filter((e) => e.data.response)) {
      expect(ev.data.response.id).toBe(createdId);
    }
    expect(all.map((e) => e.data.sequence_number)).toEqual(all.map((_, i) => i));
    expect(all.at(-1)!.event).toBe('response.completed');
    expect(all.at(-1)!.data.response.output_text).toBe('Hello.');
    expect(keepAlive(adapter)).toBeNull();

    // Two slow-starting streams for the same model lock distinct per-request response IDs.
    const second = adapterFor('openai-responses');
    second.adaptStart({ ...start200, requestId: 'r-2' });
    const secondCreatedId = events(keepAlive(second)!).find((e) => e.event === 'response.created')!.data.response.id;
    expect(secondCreatedId).toBe('resp_r-2');
    expect(secondCreatedId).not.toBe(createdId);
  });

  it('sends Anthropic ping before message_start and preserves the seller id/model when message_start arrives', () => {
    const adapter = adapterFor('anthropic-messages');
    expect(keepAlive(adapter)).toBeNull();
    adapter.adaptStart(start200);
    const hb = keepAlive(adapter)!;
    expect(hb).toBe('event: ping\ndata: {"type":"ping"}\n\n');

    let sse = hb;
    sse += feed(adapter, frame({ role: 'assistant', content: 'Hello.' }));
    sse += feed(adapter, frame({}, 'stop'));
    sse += feed(adapter, 'data: [DONE]\n\n', true);

    const all = events(sse);
    expect(all[0]!.event).toBe('ping');
    const start = all.find((e) => e.event === 'message_start')!;
    expect(start.data.message).toMatchObject({ id: 'chatcmpl-k', model: 'example-model' });
    expect(all.at(-1)!.event).toBe('message_stop');
    expect(keepAlive(adapter)).toBeNull();
  });

  it('does not send keep-alives after a non-2xx start response', () => {
    for (const to of ['openai-responses', 'anthropic-messages'] as ServiceApiProtocol[]) {
      const adapter = adapterFor(to);
      adapter.adaptStart(start500);
      expect(keepAlive(adapter)).toBeNull();
    }
  });
});
