import { describe, it, expect } from 'vitest';
import { parseResponseUsage, readStreamEvents } from '../src/utils/response-usage.js';

const enc = new TextEncoder();

describe('parseResponseUsage', () => {
  it('extracts usage from a multi-event Responses SSE stream', () => {
    // Mirrors the shape of a real Codex `response.completed` event:
    // usage is nested under `response`, and cached tokens live under
    // `input_tokens_details.cached_tokens`.
    const stream = [
      'event: response.created',
      'data: {"type":"response.created","response":{"id":"r1","model":"gpt-5.5"}}',
      '',
      'event: response.in_progress',
      'data: {"type":"response.in_progress","response":{"id":"r1","model":"gpt-5.5"}}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"Hi"}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"id":"r1","model":"gpt-5.5","usage":{"input_tokens":42,"input_tokens_details":{"cached_tokens":10},"output_tokens":7}}}',
      '',
    ].join('\n');
    const usage = parseResponseUsage(enc.encode(stream));
    expect(usage.inputTokens).toBe(42);
    expect(usage.outputTokens).toBe(7);
    expect(usage.cachedInputTokens).toBe(10);
    expect(usage.freshInputTokens).toBe(32);
  });

  it('extracts total input tokens from Anthropic cached usage', () => {
    const usage = parseResponseUsage(enc.encode(JSON.stringify({
      usage: {
        input_tokens: 200,
        cache_read_input_tokens: 800,
        output_tokens: 100,
      },
    })));
    expect(usage).toEqual({
      inputTokens: 1000,
      outputTokens: 100,
      freshInputTokens: 200,
      cachedInputTokens: 800,
    });
  });

  it('extracts cached + fresh + output from a real Anthropic streaming SSE', () => {
    // Mirrors the shape Anthropic returns when the SDK sends a request that
    // hits prompt cache: `message_start` carries the input/cache counts under
    // `message.usage`, and `message_delta` carries only the running
    // output_tokens. This was the exact failure mode reported on chain:
    // inputTokens=23, outputTokens=21747 — the 15k cached tokens were dropped.
    const stream = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_123","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":23,"cache_creation_input_tokens":0,"cache_read_input_tokens":15000,"output_tokens":1}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":21747}}',
      '',
    ].join('\n');
    const usage = parseResponseUsage(enc.encode(stream));
    expect(usage).toEqual({
      inputTokens: 15023,
      outputTokens: 21747,
      freshInputTokens: 23,
      cachedInputTokens: 15000,
    });
  });

  it('meters an answer cut at the token limit like a finished one', () => {
    const final = (type: string, status: string) => [
      `event: ${type}`,
      `data: {"type":"${type}","response":{"id":"r1","status":"${status}","usage":{"input_tokens":42,"input_tokens_details":{"cached_tokens":10},"output_tokens":7}}}`,
      '',
    ].join('\n');
    expect(parseResponseUsage(enc.encode(final('response.incomplete', 'incomplete'))))
      .toEqual(parseResponseUsage(enc.encode(final('response.completed', 'completed'))));
    expect(parseResponseUsage(enc.encode(final('response.incomplete', 'incomplete'))))
      .toEqual({ inputTokens: 42, outputTokens: 7, freshInputTokens: 32, cachedInputTokens: 10 });
  });

  describe('an event written over several data lines', () => {
    const USAGE = { inputTokens: 3, outputTokens: 2, freshInputTokens: 3, cachedInputTokens: 0 };

    it('joins the data lines of one event into one payload', () => {
      const sse = [
        'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}',
        '',
        'data: {"choices":[],',
        'data: "usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}',
        '',
        'data: [DONE]',
        '',
      ].join('\n');
      expect(parseResponseUsage(enc.encode(sse))).toEqual(USAGE);
    });

    it('joins them across CRLF line endings and other fields of the event', () => {
      const sse = 'event: message\r\ndata:{"choices":[],\r\nid: 7\r\ndata:"usage":{"prompt_tokens":3,"completion_tokens":2}}\r\n\r\n';
      expect(parseResponseUsage(enc.encode(sse))).toEqual(USAGE);
    });

    it('reads an event whose usage object fills a line of its own', () => {
      const sse = 'data: {"usage":\ndata: {"prompt_tokens":3,"completion_tokens":2}\ndata: }\n\n';
      expect(parseResponseUsage(enc.encode(sse))).toEqual(USAGE);
    });

    it('reads the event at the end of a stream that has no closing blank line', () => {
      const sse = 'data: {"choices":[],\ndata: "usage":{"prompt_tokens":3,"completion_tokens":2}}';
      expect(parseResponseUsage(enc.encode(sse))).toEqual(USAGE);
    });

    it('still reads each line of a stream written with no blank lines between its events', () => {
      const sse = [
        'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}',
        'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}',
        'data: [DONE]',
      ].join('\n');
      expect(parseResponseUsage(enc.encode(sse))).toEqual(USAGE);
    });
  });

  it('returns zeros when the body has no usage field', () => {
    const usage = parseResponseUsage(enc.encode(JSON.stringify({ model: 'foo' })));
    expect(usage).toEqual({ inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0 });
  });
});

describe('parseResponseUsage on data that is not an object', () => {
  it('skips a null, a number or a list in a stream instead of failing', () => {
    expect(parseResponseUsage(new TextEncoder().encode('data: null\n\ndata: 5\n\ndata: []\n\ndata: {"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n'))).toMatchObject({ inputTokens: 3, outputTokens: 2 });
  });
});

describe('readStreamEvents', () => {
  const read = (text: string) => [...readStreamEvents(text)];

  it('reads each event with its names and the JSON its data lines carry, leaving out [DONE]', () => {
    expect(read('event: delta\ndata: {"a":1}\n\ndata: [DONE]\n\n')).toEqual([{ names: ['delta'], values: [{ a: 1 }], data: '{"a":1}', closed: true }]);
  });

  it('joins the data lines of one event into one payload', () => {
    expect(read('data: {"a":\ndata: 1}\n\n')).toEqual([{ names: [], values: [{ a: 1 }], data: '{"a":\n1}', closed: true }]);
  });

  it('reads the lines of a stream with no blank lines one by one', () => {
    expect(read('data: {"a":1}\ndata: {"b":2}\n')).toEqual([{ names: [], values: [{ a: 1 }, { b: 2 }], data: '{"a":1}\n{"b":2}', closed: false }]);
  });

  it.each([['\n\n', true], ['\r\n\r\n', true], ['\r\r: more\n', true], ['\n \n', false], ['\n\t\n', false], ['\r\n \r\n', false], ['\r\n\r', true], ['\r\r', true], ['\n\r', true], ['\r\n', false], ['\r', false], ['\n ', false]])('takes an event followed by %j as closed: %s', (end, closed) => {
    expect(read(`data: {"a":1}${end}`)).toEqual([{ names: [], values: [{ a: 1 }], data: '{"a":1}', closed }]);
  });

  it('takes events with only a line of spaces between them as one, and still reads the usage in it', () => {
    const sse = 'data: {"a":1}\n \ndata: {"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n';
    expect(read(sse)).toHaveLength(1);
    expect(parseResponseUsage(new TextEncoder().encode(sse))).toMatchObject({ inputTokens: 3, outputTokens: 2 });
  });

  it('leaves out a [DONE] with spaces around it', () => {
    expect(read('data: {"a":1}\n\ndata:  [DONE] \n')).toEqual([{ names: [], values: [{ a: 1 }], data: '{"a":1}', closed: true }]);
  });

  it('reads fields as the SSE spec names them: one with a space in front is another field', () => {
    expect(read(' event: error\n data: {"a":1}\n\tdata: {"b":2}\ndata : {"c":3}\ndatax: {"d":4}\n\n')).toEqual([]);
    expect(read('event:delta\n data: junk\ndata:{"a":1}\n\n')).toEqual([{ names: ['delta'], values: [{ a: 1 }], data: '{"a":1}', closed: true }]);
  });

  it('takes one space off the front of a value, and nothing else', () => {
    expect(read('data:  "a" \n\n')).toEqual([{ names: [], values: ['a'], data: ' "a" ', closed: true }]);
  });

  it('keeps empty data lines, with and without a colon', () => {
    expect(read('data\ndata:\ndata: {"a":1}\n\n')).toEqual([{ names: [], values: [{ a: 1 }], data: '\n\n{"a":1}', closed: true }]);
    expect(read('data:\n\n')).toEqual([{ names: [], values: [], data: '', closed: true }]);
  });

  it('keeps an error event whose data is not JSON', () => {
    expect(read('data: {"a":1}\n\nevent: error\ndata: upstream dropped\n\n')).toEqual([
      { names: [], values: [{ a: 1 }], data: '{"a":1}', closed: true },
      { names: ['error'], values: [], data: 'upstream dropped', closed: true },
    ]);
  });

  it('gives the payload a standard client reads, and whether the event was closed', () => {
    // The line-by-line fallback keeps the JSON line; the payload a client reads is not JSON.
    expect(read('data: {"a":1}\ndata: not json\n\ndata: {"b":2}\n')).toEqual([
      { names: [], values: [{ a: 1 }], data: '{"a":1}\nnot json', closed: true },
      { names: [], values: [{ b: 2 }], data: '{"b":2}', closed: false },
    ]);
  });
});
