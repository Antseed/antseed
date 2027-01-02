import { describe, expect, it } from 'vitest';
import { chatResponseFailure, createStreamingAdapter, isStreamError, isStreamErrorType, SseLineScanner } from '../src/index.js';
import { isSseFailure } from '../src/utils.js';

describe('stream errors', () => {
  it('names an Anthropic error event and a failed OpenAI Responses event', () => {
    expect(isStreamErrorType('error')).toBe(true);
    expect(isStreamErrorType('response.failed')).toBe(true);
    expect(isStreamErrorType('response.completed')).toBe(false);
    expect(isStreamErrorType(undefined)).toBe(false);
  });

  it('reads an error event in every protocol, and an error on any event', () => {
    expect(isStreamError({ type: 'error', error: { type: 'overloaded_error' } })).toBe(true);
    expect(isStreamError({ type: 'response.failed', response: { status: 'failed' } })).toBe(true);
    expect(isStreamError({ error: { message: 'boom' } })).toBe(true);
    expect(isStreamError({ choices: [{ delta: { content: 'ok' } }], error: null })).toBe(false);
    expect(isStreamError({ error: 'model crashed' })).toBe(true);
    expect(isStreamError({ type: 'response.completed' })).toBe(false);
  });

  const chunk = { id: 'c1', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] };
  it.each([
    // Its only field, with nothing in it: there is nothing else the event can be.
    [{ error: null }, true],
    [{ error: '' }, true],
    [{ error: {} }, true],
    [{ error: [] }, true],
    [{ error: null, message: '', code: null }, true],
    // Beside a normal event's own fields, `null` and `""` say that there is no error.
    [{ ...chunk, error: null }, false],
    [{ ...chunk, error: '' }, false],
    [{ type: 'ping', error: null }, false],
    [{ ...chunk, error: {} }, true],
    [{ ...chunk, error: [] }, true],
    [{ ...chunk, error: ['boom'] }, true],
    [{ ...chunk, error: 'boom' }, true],
    [{ error: false }, false],
    [{}, false],
    // A Responses answer that went well has an `error` of `null` in its `response`.
    [{ type: 'response.completed', response: { status: 'completed', error: null } }, false],
    [{ response: { status: 'completed', error: null } }, false],
  ])('reads %j as an error: %s, with either reader', (event, failed) => {
    expect(isStreamError(event)).toBe(failed);
    expect(isSseFailure({ event: null, data: JSON.stringify(event) }, event)).toBe(failed);
  });

  const failedChoice = { index: 0, delta: { content: 'ok' }, finish_reason: 'error' };
  it.each([
    [failedChoice, true],
    [{ ...failedChoice, finish_reason: null, error: { message: 'boom' } }, true],
    [{ ...failedChoice, finish_reason: 'stop', error: 'boom' }, true],
    [{ ...failedChoice, finish_reason: null, error: {} }, true],
    ...['stop', 'length', 'tool_calls', 'function_call', 'content_filter', '', null].map((reason) => [{ ...failedChoice, finish_reason: reason }, false] as const),
    ...[null, false, '', 0].map((error) => [{ ...failedChoice, finish_reason: 'stop', error }, false] as const),
    // Text about an error is text.
    [{ index: 0, delta: { content: '{"finish_reason":"error"}' }, finish_reason: 'stop' }, false],
    [null, false],
  ])('reads a chat chunk with the choice %j as an error: %s, first or not', (choice, failed) => {
    const whole = { index: 1, delta: {}, finish_reason: 'stop' };
    for (const choices of [[choice], [choice, whole], [whole, choice]]) {
      expect(isStreamError({ id: 'c1', choices })).toBe(failed);
      expect(chatResponseFailure({ id: 'c1', choices }, null, 'all') !== null).toBe(failed);
    }
    // A probe reads the first choice only.
    expect(chatResponseFailure({ id: 'c1', choices: [whole, choice] }, null, 'first')).toBeNull();
  });
});

describe('SseLineScanner', () => {
  function collectLines(chunks: string[]): { lines: string[]; trailing: string } {
    const scanner = new SseLineScanner();
    const lines: string[] = [];
    let partial = '';
    for (const chunk of chunks) {
      scanner.push(chunk, (start, end, endsLine) => {
        partial += chunk.slice(start, end);
        if (endsLine) {
          lines.push(partial);
          partial = '';
        }
      });
    }
    return { lines, trailing: partial };
  }

  it('splits LF, bare CR, and CRLF identically across arbitrary chunk boundaries', () => {
    const body = 'event: msg\ndata: one\n\ndata: two\ntrailing';
    for (const variant of [body, body.replace(/\n/g, '\r\n'), body.replace(/\n/g, '\r')]) {
      for (const step of [variant.length, 1, 2, 5]) {
        const chunks: string[] = [];
        for (let i = 0; i < variant.length; i += step) chunks.push(variant.slice(i, i + step));
        expect(collectLines(chunks)).toEqual({
          lines: ['event: msg', 'data: one', '', 'data: two'],
          trailing: 'trailing',
        });
      }
    }
  });

  it('keeps a CRLF split by an empty chunk as one line break, while CR+CR produces a blank line', () => {
    expect(collectLines(['a\r', '', '\nb\r', '', '\n\r', '', '\nc'])).toEqual({
      lines: ['a', 'b', ''],
      trailing: 'c',
    });
    expect(collectLines(['a\r', '\r', 'b'])).toEqual({
      lines: ['a', ''],
      trailing: 'b',
    });
  });
});

describe('createStreamingAdapter.failStream', () => {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  it.each([
    { from: 'openai-chat-completions', to: 'anthropic-messages', expectEvent: 'event: error' },
    { from: 'anthropic-messages', to: 'openai-chat-completions', expectEvent: '"type":"buyer_stream_limit"' },
    { from: 'openai-chat-completions', to: 'openai-responses', expectEvent: 'event: response.failed' },
  ] as const)('renders explicit failure reason for $from -> $to and returns [] once failed', ({ from, to, expectEvent }) => {
    const adapter = createStreamingAdapter({ from, to, fallbackModel: 'test-model' })!;
    const msg = 'Response exceeded local stream buffer limit';
    const chunks = adapter.failStream('req-1', msg, 'buyer_stream_limit');
    const text = chunks.map((c) => decoder.decode(c.data)).join('');
    expect(text).toContain(expectEvent);
    expect(text).toContain(msg);
    expect(adapter.outcome()).toBe('error');
    // A failure is told once.
    expect(adapter.failStream('req-1', 'second error', 'buyer_stream_limit')).toEqual([]);
  });

  it.each([['end_turn', 'completed'], ['max_tokens', 'incomplete']])('with the stop reason %s, fails an answer that had ended only for a caller that held its end back', (reason, outcome) => {
    const adapter = createStreamingAdapter({
      from: 'anthropic-messages',
      to: 'openai-chat-completions',
      fallbackModel: 'test-model',
    })!;
    adapter.adaptChunk({
      requestId: 'req-done',
      data: encoder.encode(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"test-model","usage":{"input_tokens":5,"output_tokens":0}}}\n\n'
        + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n'
        + `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"${reason}"},"usage":{"output_tokens":1}}\n\n`
        + 'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ),
      done: false,
    });
    expect(adapter.outcome()).toBe(outcome);
    expect(adapter.failStream('req-done', 'Response exceeded local stream buffer limit', 'buyer_stream_limit')).toEqual([]);
    expect(adapter.outcome()).toBe(outcome);
    const chunks = adapter.failStream('req-done', 'Response exceeded local stream buffer limit', 'buyer_stream_limit', { replaceHeldEnd: true });
    expect(chunks.map((chunk) => decoder.decode(chunk.data)).join('')).toBe(
      'data: {"error":{"message":"Response exceeded local stream buffer limit","type":"buyer_stream_limit"}}\n\n',
    );
    expect(adapter.outcome()).toBe('error');
    expect(adapter.failStream('req-done', 'second error', null, { replaceHeldEnd: true })).toEqual([]);
  });

  it('fails a stream that was cut off once, also for a caller that held its end back', () => {
    const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to: 'anthropic-messages', fallbackModel: 'test-model' })!;
    adapter.adaptChunk({ requestId: 'req-cut', data: encoder.encode('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'), done: true });
    expect(adapter.outcome()).toBe('cut_off');
    expect(adapter.failStream('req-cut', 'second error', null, { replaceHeldEnd: true })).toEqual([]);
  });

  it.each([
    { from: 'anthropic-messages', to: 'openai-chat-completions', told: 'data: {"error":' },
    { from: 'openai-responses', to: 'openai-chat-completions', told: 'data: {"error":' },
    { from: 'openai-responses', to: 'anthropic-messages', told: 'event: error' },
    { from: 'openai-chat-completions', to: 'anthropic-messages', told: 'event: error' },
    { from: 'anthropic-messages', to: 'openai-responses', told: null },
    { from: 'openai-chat-completions', to: 'openai-responses', told: null },
  ] as const)('fails an answer with nothing in it, $from -> $to, unless it ended as a failure, for a caller that held its end back', ({ from, to, told }) => {
    const empty = {
      'anthropic-messages': 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      'openai-responses': 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
      'openai-chat-completions': 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    }[from];
    const adapter = createStreamingAdapter({ from, to, fallbackModel: 'test-model' })!;
    const ended = adapter.adaptChunk({ requestId: 'req-empty', data: encoder.encode(empty), done: from === 'openai-chat-completions' });
    expect(adapter.outcome()).toBe('no_answer');
    const text = (chunks: typeof ended) => chunks.map((chunk) => decoder.decode(chunk.data)).join('');
    expect(text(ended).includes('response.failed')).toBe(told === null);
    expect(adapter.failStream('req-empty', 'The seller did not finish the answer')).toEqual([]);
    const failure = text(adapter.failStream('req-empty', 'The seller did not finish the answer', null, { replaceHeldEnd: true }));
    if (told === null) expect(failure).toBe('');
    else expect(failure).toContain(told);
    expect(adapter.failStream('req-empty', 'second error', null, { replaceHeldEnd: true })).toEqual([]);
  });
});
