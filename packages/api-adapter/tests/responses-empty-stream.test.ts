import { describe, expect, it } from 'vitest';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter, type ServiceApiStreamTransformOptions } from '../src/stream-transform.js';
import { parseSseBuffer } from '../src/utils.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-x', object: 'chat.completion.chunk', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

/** The Responses events a chat seller's stream becomes, fed in one chunk and then the final chunk. */
type ResponsesEvent = { type: string; item?: { type: string }; response?: { status: string; output: unknown[]; error?: { code: string } } };

const parseEvents = (sse: string): ResponsesEvent[] => parseSseBuffer(sse).events
  .filter((e) => e.data !== '[DONE]')
  .map((e) => JSON.parse(e.data));

function responsesEvents(
  chatStream: string,
  options: Partial<ServiceApiStreamTransformOptions> = {},
  openingFrame = '',
): ResponsesEvent[] {
  const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to: 'openai-responses', fallbackModel: 'example-model', ...options })!;
  const start = adapter.adaptStart({ requestId: 'r', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: encoder.encode(openingFrame) });
  const out = [
    start,
    ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(chatStream), done: false }),
    ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
  ].map((c) => decoder.decode('body' in c ? c.body : c.data)).join('');
  return parseEvents(out);
}

const terminal = (events: ResponsesEvent[]) =>
  events.filter((e) => /^response\.(completed|failed|incomplete)$/.test(e.type));

describe('a translated Responses stream with no answer in it', () => {
  it.each([
    ['A: a role chunk, then the stream closes', chunk({ role: 'assistant' })],
    ['B: a role chunk, finish_reason "stop" and [DONE]', chunk({ role: 'assistant' }) + chunk({}, 'stop') + 'data: [DONE]\n\n'],
    ['C: one chunk with empty content and finish_reason "stop"', chunk({ role: 'assistant', content: '' }, 'stop') + 'data: [DONE]\n\n'],
    ['only [DONE]', 'data: [DONE]\n\n'],
    ['text that is only whitespace', chunk({ role: 'assistant', content: '\n  ' }) + chunk({}, 'stop') + 'data: [DONE]\n\n'],
    ['finish_reason "tool_calls" with no tool call', chunk({ role: 'assistant' }) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n'],
  ])('ends as failed with server_error, not completed: %s', (_name, stream) => {
    const ends = terminal(responsesEvents(stream));
    expect(ends.map((e) => e.type)).toEqual(['response.failed']);
    expect(ends[0]!.response!.status).toBe('failed');
    expect(ends[0]!.response!.error!.code).toBe('server_error');
    expect(ends[0]!.response!.output).toEqual([]);
  });

  it('still completes an answer with text, or with only a tool call', () => {
    const text = terminal(responsesEvents(chunk({ role: 'assistant', content: 'Hi.' }) + chunk({}, 'stop') + 'data: [DONE]\n\n'));
    expect(text.map((e) => e.type)).toEqual(['response.completed']);
    const tool = terminal(responsesEvents(
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'exec_command', arguments: '{}' } }] })
      + chunk({}, 'tool_calls') + 'data: [DONE]\n\n',
    ));
    expect(tool.map((e) => e.type)).toEqual(['response.completed']);
    expect(tool[0]!.response!.output).toHaveLength(1);
  });

  it('ends reasoning with no answer after it as failed, for a client that takes the reasoning', () => {
    const events = responsesEvents(chunk({ role: 'assistant', reasoning_content: 'Thinking it over.' }) + chunk({}, 'stop') + 'data: [DONE]\n\n', { includeReasoning: true });
    expect(terminal(events).map((e) => e.type)).toEqual(['response.failed']);
    // The reasoning item it streamed is left unfinished: the client retries the response whole.
    expect(events.some((e) => e.type === 'response.output_item.done')).toBe(false);
  });

  it('ends an empty answer as completed when the caller asks for that, but never a stream that broke off', () => {
    const ends = terminal(responsesEvents(chunk({ role: 'assistant' }) + chunk({}, 'stop') + 'data: [DONE]\n\n', { emptyAnswer: 'completed' }));
    expect(ends.map((e) => e.type)).toEqual(['response.completed']);
    // A seller's error frame, then the stream closes: no finish reason.
    const broken = terminal(responsesEvents(chunk({ role: 'assistant' }) + 'event: error\ndata: {"error":{"message":"upstream failed"}}\n\n', { emptyAnswer: 'completed' }));
    expect(broken.map((e) => e.type)).toEqual(['response.failed']);
  });

  it('tells its caller how a stream with no answer ended', () => {
    const noAnswerOf = (stream: string): unknown => {
      const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to: 'openai-responses', fallbackModel: 'example-model' })!;
      adapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false });
      const beforeEnd = adapter.noAnswer!();
      adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true });
      return [beforeEnd, adapter.noAnswer!()];
    };
    expect(noAnswerOf(chunk({ role: 'assistant' }) + chunk({}, 'stop'))).toEqual([null, 'empty']);
    expect(noAnswerOf(chunk({ role: 'assistant' }))).toEqual([null, 'cut_off']);
    expect(noAnswerOf(chunk({ role: 'assistant', content: 'Hi.' }) + chunk({}, 'stop'))).toEqual([null, null]);
    // Only a Responses client's adapter judges the answer.
    expect(createStreamingAdapter({ from: 'openai-chat-completions', to: 'anthropic-messages' })!.noAnswer).toBeUndefined();
  });

  it('keeps an answer the seller sent in the stream\'s opening frame', () => {
    const events = responsesEvents(chunk({}, 'stop') + 'data: [DONE]\n\n', {}, chunk({ role: 'assistant', content: 'Hi.' }));
    const ends = terminal(events);
    expect(ends.map((e) => e.type)).toEqual(['response.completed']);
    expect(JSON.stringify(ends[0]!.response!.output)).toContain('Hi.');
  });

  it.each(['length', 'content_filter'])('ends an empty answer stopped by %s as incomplete: the model\'s own outcome, not a failure to retry', (reason) => {
    const ends = terminal(responsesEvents(chunk({ role: 'assistant' }) + chunk({}, reason) + 'data: [DONE]\n\n'));
    expect(ends.map((e) => e.type)).toEqual(['response.incomplete']);
  });

  it('carries a streamed chat refusal through as the answer\'s text, not as a failure', () => {
    const events = responsesEvents(chunk({ role: 'assistant', refusal: 'I can not help with that.' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
    const ends = terminal(events);
    expect(ends.map((e) => e.type)).toEqual(['response.completed']);
    expect(JSON.stringify(ends[0]!.response!.output)).toContain('I can not help with that.');
  });
});

describe('an Anthropic stream with no answer, rendered for a Responses client', () => {
  const frame = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  const anthropicEvents = (stopReason: string, blocks = ''): ResponsesEvent[] => {
    const stream = frame({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], usage: { input_tokens: 5, output_tokens: 0 } } })
      + blocks
      + frame({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 0 } })
      + frame({ type: 'message_stop' });
    const adapter = createStreamingAdapter({ from: 'anthropic-messages', to: 'openai-responses', fallbackModel: 'example-model' })!;
    const out = [
      ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false }),
      ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    return parseEvents(out);
  };
  const textBlock = (...deltas: string[]) => frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    + deltas.map((text) => frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })).join('')
    + frame({ type: 'content_block_stop', index: 0 });

  it('ends an empty end_turn as failed', () => {
    expect(terminal(anthropicEvents('end_turn')).map((e) => e.type)).toEqual(['response.failed']);
  });

  it('ends a stream that broke off as failed, even when the caller asks for completed', () => {
    const stream = frame({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], usage: { input_tokens: 5, output_tokens: 0 } } })
      + 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
    const adapter = createStreamingAdapter({ from: 'anthropic-messages', to: 'openai-responses', fallbackModel: 'example-model', emptyAnswer: 'completed' })!;
    const out = [
      ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false }),
      ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    expect(terminal(parseEvents(out)).map((e) => e.type)).toEqual(['response.failed']);
    expect(adapter.noAnswer!()).toBe('cut_off');
  });

  it('ends an empty text block as failed, and keeps one with text in it', () => {
    const empty = anthropicEvents('end_turn', textBlock(''));
    expect(terminal(empty).map((e) => e.type)).toEqual(['response.failed']);
    // The empty delta opened no message.
    expect(empty.some((e) => e.type === 'response.output_item.added')).toBe(false);
    expect(terminal(anthropicEvents('end_turn', textBlock('', 'Hi.'))).map((e) => e.type)).toEqual(['response.completed']);
  });

  it.each([['refusal', 'response.completed'], ['pause_turn', 'response.completed'], ['max_tokens', 'response.incomplete']])('leaves an empty %s stop the model\'s own outcome (%s), not a failure', (stopReason, ending) => {
    expect(terminal(anthropicEvents(stopReason)).map((e) => e.type)).toEqual([ending]);
  });
});

describe('a whole chat answer streamed to a Responses client', () => {
  const streamed = (message: Record<string, unknown>, emptyAnswer?: 'failed' | 'completed'): ResponsesEvent[] => {
    const body = { id: 'chatcmpl-x', object: 'chat.completion', model: 'example-model', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: 'stop' }] };
    const out = transformResponse(
      { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) },
      { from: 'openai-chat-completions', to: 'openai-responses', streamRequested: true, fallbackModel: 'example-model', ...(emptyAnswer ? { emptyAnswer } : {}) },
    )!;
    return parseEvents(decoder.decode(out.body));
  };

  it('ends an answer with no content as failed, as a streamed one does', () => {
    const ends = terminal(streamed({ content: '' }));
    expect(ends.map((e) => e.type)).toEqual(['response.failed']);
    expect(ends[0]!.response!.error!.code).toBe('server_error');
  });

  it('completes an answer with text, an empty answer the caller wants completed, and a refusal', () => {
    expect(terminal(streamed({ content: 'Hi.' })).map((e) => e.type)).toEqual(['response.completed']);
    expect(terminal(streamed({ content: '' }, 'completed')).map((e) => e.type)).toEqual(['response.completed']);
    const refusal = terminal(streamed({ content: null, refusal: 'I can not help with that.' }));
    expect(refusal.map((e) => e.type)).toEqual(['response.completed']);
    expect(JSON.stringify(refusal[0]!.response!.output)).toContain('I can not help with that.');
  });
});
