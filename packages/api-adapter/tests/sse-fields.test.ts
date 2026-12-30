import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStreamingAdapter } from '../src/stream-transform.js';
import { parseSseBlock, parseSseBuffer, SseBlockScanner, type ParsedSseEvent } from '../src/utils.js';

type TextProtocol = 'openai-chat-completions' | 'anthropic-messages' | 'openai-responses';
type Frame = { event?: string; data: unknown };
type JsonObject = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** One way an upstream may legally write the same frames. */
interface WireForm {
  space?: '' | ' ';
  eol?: '\n' | '\r\n';
  /** Comments, and the fields a translation has no use for, before each frame. */
  noise?: boolean;
  /** Pretty-printed JSON, so one frame's data spans several `data` lines. */
  multiLineData?: boolean;
  bom?: boolean;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const PROTOCOLS: TextProtocol[] = ['openai-chat-completions', 'anthropic-messages', 'openai-responses'];
const PAIRS = PROTOCOLS.flatMap((from) => PROTOCOLS.filter((to) => to !== from).map((to) => [from, to] as const));

// The check mark is three bytes in UTF-8, so a network split can land inside it.
const ANSWER = 'Hello there ✓';
const INPUT_TOKENS = 1200;
const OUTPUT_TOKENS = 300;
const FINISH: Record<TextProtocol, string> = {
  'openai-chat-completions': 'stop',
  'anthropic-messages': 'end_turn',
  'openai-responses': 'completed',
};

const chatFrame = (choices: unknown[], usage?: Record<string, number>): Frame => ({
  data: { id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'm', choices, ...(usage ? { usage } : {}) },
});

const SOURCE_STREAMS: Record<TextProtocol, (text: string) => Frame[]> = {
  'openai-chat-completions': (text) => [
    chatFrame([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]),
    chatFrame([{ index: 0, delta: { content: text }, finish_reason: null }]),
    chatFrame([{ index: 0, delta: {}, finish_reason: 'stop' }]),
    chatFrame([], { prompt_tokens: INPUT_TOKENS, completion_tokens: OUTPUT_TOKENS, total_tokens: INPUT_TOKENS + OUTPUT_TOKENS }),
    { data: '[DONE]' },
  ],
  'anthropic-messages': (text) => [
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null,
          usage: { input_tokens: INPUT_TOKENS, output_tokens: 0 },
        },
      },
    },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    {
      event: 'message_delta',
      data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: OUTPUT_TOKENS } },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ],
  'openai-responses': (text) => [
    { event: 'response.created', data: { type: 'response.created', response: { id: 'resp_1', model: 'm', status: 'in_progress', output: [] } } },
    { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text } },
    {
      event: 'response.completed',
      data: {
        type: 'response.completed',
        response: {
          id: 'resp_1', model: 'm', status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
          usage: { input_tokens: INPUT_TOKENS, output_tokens: OUTPUT_TOKENS, total_tokens: INPUT_TOKENS + OUTPUT_TOKENS },
        },
      },
    },
  ],
};

function wire(frames: Frame[], { space = ' ', eol = '\n', noise = false, multiLineData = false, bom = false }: WireForm = {}): Uint8Array {
  const body = frames.map((frame) => {
    const data = typeof frame.data === 'string' ? frame.data : JSON.stringify(frame.data, null, multiLineData ? 2 : undefined);
    return [
      ...(noise ? [': keep-alive', ':', 'id: 7', 'retry: 3000', 'unknown: field', 'bare-name'] : []),
      ...(frame.event ? [`event:${space}${frame.event}`] : []),
      ...data.split('\n').map((line) => `data:${space}${line}`),
      '',
      '',
    ].join(eol);
  }).join('');
  return encoder.encode(`${bom ? '\uFEFF' : ''}${body}`);
}

/** Feeds the chunks through a stream adapter the way a relay does, ending with an empty done chunk. */
function translate(from: TextProtocol, to: TextProtocol, chunks: Uint8Array[]): string {
  const adapter = createStreamingAdapter({ from, to, fallbackModel: 'm' });
  expect(adapter).not.toBeNull();
  const written: string[] = [];
  const feed = (data: Uint8Array, done: boolean): void => {
    for (const out of adapter!.adaptChunk({ requestId: 'r', data, done })) written.push(decoder.decode(out.data));
  };
  for (const chunk of chunks) feed(chunk, false);
  feed(new Uint8Array(0), true);
  return written.join('');
}

/** What a client of `to` reads from the frames a renderer wrote: `event: x\ndata: y\n\n`, one data line each. */
function answerOf(to: TextProtocol, written: string): { text: string; finish: unknown; inputTokens: unknown; outputTokens: unknown } {
  const events = written
    .split('\n\n')
    .filter((block) => block.length > 0)
    .map((block) => block.split('\n').at(-1)!.slice('data: '.length))
    .filter((data) => data !== '[DONE]')
    .map((data) => JSON.parse(data) as JsonObject);

  if (to === 'openai-chat-completions') {
    const choices = events.map((event) => event.choices?.[0]);
    const usage = events.find((event) => event.usage)?.usage;
    return {
      text: choices.map((choice) => choice?.delta?.content ?? '').join(''),
      finish: choices.find((choice) => choice?.finish_reason)?.finish_reason ?? null,
      inputTokens: usage?.prompt_tokens,
      outputTokens: usage?.completion_tokens,
    };
  }
  if (to === 'anthropic-messages') {
    const closing = events.find((event) => event.type === 'message_delta');
    return {
      text: events.filter((event) => event.type === 'content_block_delta').map((event) => event.delta.text).join(''),
      finish: closing?.delta.stop_reason ?? null,
      inputTokens: closing?.usage.input_tokens,
      outputTokens: closing?.usage.output_tokens,
    };
  }
  const completed = events.find((event) => event.type === 'response.completed')?.response;
  return {
    text: events.filter((event) => event.type === 'response.output_text.delta').map((event) => event.delta).join(''),
    finish: completed?.status ?? null,
    inputTokens: completed?.usage.input_tokens,
    outputTokens: completed?.usage.output_tokens,
  };
}

const expectedAnswer = (to: TextProtocol, text = ANSWER) => ({
  text,
  finish: FINISH[to],
  inputTokens: INPUT_TOKENS,
  outputTokens: OUTPUT_TOKENS,
});

const WIRE_FORMS: Array<[string, WireForm]> = [
  ['CRLF line endings', { eol: '\r\n' }],
  ['comments, id, retry and other fields', { noise: true }],
  ['data over several lines', { multiLineData: true }],
  ['a byte order mark', { bom: true }],
  ['all of them at once', { space: '', eol: '\r\n', noise: true, multiLineData: true, bom: true }],
];

describe('translated streams read SSE as the standard defines it', () => {
  // Renderers stamp their frames with the time, and these tests compare whole outputs.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe.each(PAIRS)('from %s to %s', (from, to) => {
    const frames = SOURCE_STREAMS[from](ANSWER);

    it('delivers the answer from a stream with a space after each colon', () => {
      expect(answerOf(to, translate(from, to, [wire(frames)]))).toEqual(expectedAnswer(to));
    });

    it('delivers the answer from a stream with no space after the colon', () => {
      expect(answerOf(to, translate(from, to, [wire(frames, { space: '' })]))).toEqual(expectedAnswer(to));
    });
  });

  describe.each(PROTOCOLS)('from %s, across wire forms', (from) => {
    const to: TextProtocol = from === 'openai-chat-completions' ? 'anthropic-messages' : 'openai-chat-completions';
    const frames = SOURCE_STREAMS[from](ANSWER);

    it.each(WIRE_FORMS)('translates a stream with %s like the plain form', (_name, form) => {
      expect(translate(from, to, [wire(frames, form)])).toBe(translate(from, to, [wire(frames)]));
    });
  });

  it.each(['anthropic-messages', 'openai-responses'] as const)('reads the event field with no space from %s', (from) => {
    const to = 'openai-chat-completions';
    // With no `type` in the data, the event field is all that names each frame.
    const frames = SOURCE_STREAMS[from](ANSWER).map(({ event, data }) => {
      const { type: _type, ...rest } = data as JsonObject;
      return { event, data: rest };
    });
    expect(answerOf(to, translate(from, to, [wire(frames, { space: '' })]))).toEqual(expectedAnswer(to));
  });

  describe.each(PROTOCOLS)('from %s, however the network splits it', (from) => {
    const to: TextProtocol = from === 'openai-chat-completions' ? 'anthropic-messages' : 'openai-chat-completions';
    const frames = SOURCE_STREAMS[from](ANSWER);

    it.each([['LF', '\n'], ['CRLF', '\r\n']] as const)('reads a %s stream the same at any split', (_name, eol) => {
      const expected = translate(from, to, [wire(frames)]);
      const bytes = wire(frames, { space: '', eol });
      for (let at = 1; at < bytes.length; at += 1) {
        expect(translate(from, to, [bytes.subarray(0, at), bytes.subarray(at)]), `split at byte ${at}`).toBe(expected);
      }
      expect(translate(from, to, Array.from(bytes, (byte) => Uint8Array.of(byte))), 'one byte per chunk').toBe(expected);
    });
  });

  describe.each(PROTOCOLS)('from %s, as the stream arrives', (from) => {
    const to: TextProtocol = from === 'openai-chat-completions' ? 'anthropic-messages' : 'openai-chat-completions';

    it.each([['LF', '\n'], ['CRLF', '\r\n']] as const)('delivers text once its frame is complete, with %s line ends', (_name, eol) => {
      const adapter = createStreamingAdapter({ from, to, fallbackModel: 'm' })!;
      const feed = (data: Uint8Array): string => adapter.adaptChunk({ requestId: 'r', data, done: false })
        .map((out) => decoder.decode(out.data))
        .join('');
      const frames = SOURCE_STREAMS[from](ANSWER);
      const textAt = frames.findIndex((frame) => JSON.stringify(frame.data).includes(ANSWER));
      const textFrame = wire([frames[textAt]!], { space: '', eol });
      const blankLine = textFrame.length - eol.length;

      let written = frames.slice(0, textAt).map((frame) => feed(wire([frame], { space: '', eol }))).join('');
      written += feed(textFrame.subarray(0, blankLine));
      expect(answerOf(to, written).text).toBe('');
      written += feed(textFrame.subarray(blankLine));
      expect(answerOf(to, written).text).toBe(ANSWER);
    });

    it.each([['LF', '\n'], ['CRLF', '\r\n']] as const)('does not deliver a frame left unfinished when the stream ends, with %s line ends', (_name, eol) => {
      const frames = SOURCE_STREAMS[from](ANSWER);
      const textAt = frames.findIndex((frame) => JSON.stringify(frame.data).includes(ANSWER));
      const textFrame = wire([frames[textAt]!], { space: '', eol });
      const chunks = [...frames.slice(0, textAt).map((frame) => wire([frame], { space: '', eol })), textFrame.subarray(0, textFrame.length - eol.length)];
      expect(answerOf(to, translate(from, to, chunks)).text).toBe('');
    });
  });
});

describe('SseBlockScanner', () => {
  it('splits the same blocks for LF, CR and CRLF, however the text is cut', () => {
    const text = 'event: a\ndata: 1\n\n\n: note\n\ndata: 2\n\ndata: cut';
    for (const lineBreak of ['\n', '\r', '\r\n']) {
      const body = text.replaceAll('\n', lineBreak);
      for (const size of [1, 3, body.length]) {
        const scanner = new SseBlockScanner();
        const blocks: string[] = [];
        for (let at = 0; at < body.length; at += size) blocks.push(...scanner.push(body.slice(at, at + size)));
        expect(blocks).toEqual(['event: a\ndata: 1', ': note', 'data: 2']);
        expect(scanner.pendingLength).toBe('data: cut'.length);
        expect(scanner.flush()).toBe('data: cut');
        expect(scanner.pendingLength).toBe(0);
      }
    }
  });

  it('leaves comments out once asked to, and does not keep them', () => {
    const scanner = new SseBlockScanner();
    scanner.dropComments = true;
    expect(scanner.push(': one\n\ndata: 1\n: two\ndata: 2\n\n:')).toEqual(['data: 1\ndata: 2']);
    for (let i = 0; i < 100; i += 1) scanner.push('x'.repeat(1_000));
    expect(scanner.pendingLength).toBeLessThan(10);
    expect(scanner.flush()).toBeNull();
  });

  const pushAll = (...chunks: string[]): string[] => {
    const scanner = new SseBlockScanner();
    return chunks.flatMap((chunk) => scanner.push(chunk));
  };

  it('returns complete blocks with LF line ends and holds unfinished lines for flush', () => {
    const scanner = new SseBlockScanner();
    expect(scanner.push('a:1\r\nb:2\r\n\r\nc:3\n\nd:4')).toEqual(['a:1\nb:2', 'c:3']);
    expect(scanner.flush()).toBe('d:4');
    expect(scanner.flush()).toBeNull();
  });

  it('skips the LF of a blank CRLF line split from its CR without leaking leading newlines', () => {
    expect(pushAll('a:1\r\n\r', '\nb:2\r\n\r\n')).toEqual(['a:1', 'b:2']);
    expect(pushAll('a:1\r\n\r', '\n', '\r\n', 'b:2\r\n\r\n')).toEqual(['a:1', 'b:2']);
    expect(pushAll('\n\na:1\n\n\nb:2\n\n')).toEqual(['a:1', 'b:2']);
  });

  it('does not read a CRLF split across chunks or through an empty chunk as two line ends', () => {
    expect(pushAll('data:a\r', '\ndata:b\r\n\r\n')).toEqual(['data:a\ndata:b']);
    expect(pushAll('data:a\r', '', '\ndata:b\r\n\r\n')).toEqual(['data:a\ndata:b']);
  });

  it('splits bare CR line endings', () => {
    expect(pushAll('a:1\r\rb:2\r\r')).toEqual(['a:1', 'b:2']);
  });

  it('flushes an unfinished block identically for LF and CRLF', () => {
    for (const eol of ['\n', '\r\n']) {
      const scanner = new SseBlockScanner();
      expect(scanner.push(`event:a${eol}data:x${eol}`)).toEqual([]);
      expect(scanner.flush()).toBe('event:a\ndata:x');
    }
  });
});

describe('parseSseBlock', () => {
  it('reads the fields of one block with LF or CRLF line ends', () => {
    expect(parseSseBlock('event:e\ndata:x')).toEqual({ event: 'e', data: 'x' });
    expect(parseSseBlock('event:e\r\ndata:x\r\n')).toEqual({ event: 'e', data: 'x' });
  });

  it('finds no event in a block with no data', () => {
    expect(parseSseBlock(': keep-alive')).toBeNull();
    expect(parseSseBlock('event:e')).toBeNull();
  });
});

describe('parseSseBuffer', () => {
  const frame = (data: string, event: string | null = null): ParsedSseEvent => ({ event, data });

  it.each<[string, string, ParsedSseEvent[]]>([
    ['a data field with no space', 'data:x\n\n', [frame('x')]],
    ['a data field with one space', 'data: x\n\n', [frame('x')]],
    ['only one leading space as the separator', 'data:  x\n\n', [frame(' x')]],
    ['an event field with no space', 'event:e\ndata:x\n\n', [frame('x', 'e')]],
    ['an event field with one space', 'event: e\ndata: x\n\n', [frame('x', 'e')]],
    ['only the first colon as the end of the name', 'data:a:b: c\n\n', [frame('a:b: c')]],
    ['an empty data field', 'data:\n\n', [frame('')]],
    ['a data line with no colon as an empty value', 'data\n\n', [frame('')]],
    ['several data lines joined with LF', 'data:a\ndata: b\n\n', [frame('a\nb')]],
    ['an empty line inside multi-line data', 'data:a\ndata\ndata:b\n\n', [frame('a\n\nb')]],
    ['the last event field', 'event:a\nevent:b\ndata:x\n\n', [frame('x', 'b')]],
    ['an empty event field as no name', 'event:\ndata:x\n\n', [frame('x')]],
    ['an event line with no colon as no name', 'event\ndata:x\n\n', [frame('x')]],
    ['an event name only for its own frame', 'event:a\n\ndata:x\n\n', [frame('x')]],
    ['comments as nothing', ': one\n:two\ndata:x\n\n', [frame('x')]],
    ['id and retry as nothing', 'id: 7\nretry: 3000\ndata:x\n\n', [frame('x')]],
    ['a frame with no data as no event', 'event:e\nid:7\n: c\n\n', []],
    ['only the exact data field name', 'dataset:x\nData:x\n data:x\n\n', []],
    ['only the exact event field name', 'events:y\nEvent:y\n event:y\ndata:x\n\n', [frame('x')]],
    ['extra blank lines as nothing', '\n\ndata:a\n\n\n\ndata:b\n\n', [frame('a'), frame('b')]],
  ])('reads %s', (_name, input, events) => {
    expect(parseSseBuffer(input)).toEqual({ events, remainder: '' });
  });

  it.each([
    ['LF', 'event:e\ndata:a\ndata:b\n\ndata:c\n\n'],
    ['CRLF', 'event:e\r\ndata:a\r\ndata:b\r\n\r\ndata:c\r\n\r\n'],
    ['a mix', 'event:e\ndata:a\r\ndata:b\r\n\ndata:c\r\n\n'],
  ])('ends lines at %s', (_name, input) => {
    expect(parseSseBuffer(input).events).toEqual([frame('a\nb', 'e'), frame('c')]);
  });

  it('keeps an unfinished frame in remainder', () => {
    expect(parseSseBuffer('data:a\n')).toEqual({ events: [], remainder: 'data:a' });
    expect(parseSseBuffer('data:a\n\ndata:b')).toEqual({ events: [frame('a')], remainder: 'data:b' });
  });

  it('reads a line split inside its name, after the colon, or after the space', () => {
    const scanner = new SseBlockScanner();
    const events = ['da', 'ta', ':', ' ', 'a', '\n', '\n']
      .flatMap((chunk) => scanner.push(chunk))
      .flatMap((block) => parseSseBlock(block) ?? []);
    expect(events).toEqual([frame('a')]);
  });
});
