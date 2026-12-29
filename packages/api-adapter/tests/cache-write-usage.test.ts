import { describe, expect, it } from 'vitest';
import { createStreamingAdapter, extractUsage, transformResponse, UsageTally, type ServiceApiProtocol } from '../src/index.js';

const MESSAGES = 'anthropic-messages';
const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';
const PROTOCOLS: ServiceApiProtocol[] = [MESSAGES, CHAT, RESPONSES];
const PAIRS = PROTOCOLS.flatMap((from) => PROTOCOLS.filter((to) => to !== from).map((to) => ({ from, to })));

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 100 input tokens: 20 plain, 50 read from the cache and 30 written to it. */
const SPLIT = { inputTokens: 100, outputTokens: 7, freshInputTokens: 50, cachedInputTokens: 50, cacheWriteInputTokens: 30 };

/** 100 input tokens, as each API reports them. */
const usageOf = (read: number, written: number): Partial<Record<ServiceApiProtocol, Record<string, unknown>>> => ({
  [MESSAGES]: { input_tokens: 100 - read - written, cache_read_input_tokens: read, cache_creation_input_tokens: written, output_tokens: 7 },
  [CHAT]: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107, prompt_tokens_details: { cached_tokens: read, cache_write_tokens: written } },
  [RESPONSES]: { input_tokens: 100, output_tokens: 7, total_tokens: 107, input_tokens_details: { cached_tokens: read, cache_write_tokens: written } },
});
const USAGE = usageOf(50, 30);

function sellerJson(protocol: ServiceApiProtocol, usage = USAGE[protocol]): Record<string, unknown> {
  if (protocol === MESSAGES) {
    return { id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', stop_sequence: null, usage };
  }
  if (protocol === CHAT) {
    return { id: 'chatcmpl-1', object: 'chat.completion', model: 'example-model', choices: [{ index: 0, message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }], usage };
  }
  return {
    id: 'resp_1', object: 'response', model: 'example-model', status: 'completed',
    output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] }],
    usage,
  };
}

const event = (name: string, data: Record<string, unknown>) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;

function sellerStream(protocol: ServiceApiProtocol): string {
  if (protocol === MESSAGES) {
    return event('message_start', { message: { ...sellerJson(MESSAGES), content: [], stop_reason: null, usage: { ...USAGE[MESSAGES], output_tokens: 1 } } })
      + event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Done.' } })
      + event('content_block_stop', { index: 0 })
      + event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } })
      + event('message_stop', {});
  }
  if (protocol === CHAT) {
    const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) => `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'example-model', choices, ...extra })}\n\n`;
    return chunk([{ index: 0, delta: { role: 'assistant', content: 'Done.' }, finish_reason: null }])
      + chunk([{ index: 0, delta: {}, finish_reason: 'stop' }])
      + chunk([], { usage: USAGE[CHAT] })
      + 'data: [DONE]\n\n';
  }
  return event('response.created', { response: { id: 'resp_1', model: 'example-model', status: 'in_progress' } })
    + event('response.output_text.delta', { delta: 'Done.' })
    + event('response.completed', { response: sellerJson(RESPONSES) });
}

function translate(from: ServiceApiProtocol, to: ServiceApiProtocol, streamRequested: boolean, usage = USAGE): string {
  const answer = transformResponse({
    requestId: 'req-cache-write', statusCode: 200, headers: { 'content-type': 'application/json' },
    body: encoder.encode(JSON.stringify(sellerJson(from, usage[from]))),
  }, { from, to, streamRequested });
  return decoder.decode(answer!.body);
}

function translateStream(from: ServiceApiProtocol, to: ServiceApiProtocol, stream = sellerStream(from)): string {
  const adapter = createStreamingAdapter({ from, to })!;
  adapter.adaptStart({ requestId: 'req-cache-write', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
  return adapter.adaptChunk({ requestId: 'req-cache-write', data: encoder.encode(stream), done: false })
    .concat(adapter.adaptChunk({ requestId: 'req-cache-write', data: new Uint8Array(0), done: true }))
    .map((chunk) => decoder.decode(chunk.data)).join('');
}

/** The usage a client ends up with: every reported field, a later event's value replacing an earlier one. A Responses event carries the whole usage. */
function clientUsage(stream: string): Record<string, unknown> {
  let merged: Record<string, unknown> = {};
  for (const line of stream.split('\n')) {
    if (!line.startsWith('data: {')) continue;
    const data = JSON.parse(line.slice(6)) as Record<string, any>;
    merged = data.response?.usage ?? { ...merged, ...(data.usage ?? data.message?.usage) };
  }
  return merged;
}

describe('cache counts of a translated answer', () => {
  it.each(PAIRS)('$from to $to keeps the reads and writes of a JSON answer', ({ from, to }) => {
    expect(extractUsage(JSON.parse(translate(from, to, false)) as Record<string, unknown>)).toEqual(SPLIT);
  });

  it.each(PAIRS)('$from to $to keeps them in a stream', ({ from, to }) => {
    expect(extractUsage({ usage: clientUsage(translateStream(from, to)) })).toEqual(SPLIT);
  });

  it.each(PAIRS)('$from to $to keeps them in a stream rebuilt from a JSON answer', ({ from, to }) => {
    const stream = translate(from, to, true);
    expect(extractUsage({ usage: clientUsage(stream) })).toEqual(SPLIT);
    if (to === MESSAGES) {
      const start = JSON.parse(stream.split('\n').find((line) => line.startsWith('data: '))!.slice(6)) as Record<string, any>;
      expect(start.message.usage).toEqual({ input_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 30, output_tokens: 0 });
    }
  });

  it.each(PAIRS)('$from to $to keeps an input that is all reads or all writes', ({ from, to }) => {
    for (const [read, written] of [[100, 0], [0, 100]] as const) {
      const usage = usageOf(read, written);
      for (const answer of [JSON.parse(translate(from, to, false, usage)) as Record<string, unknown>, { usage: clientUsage(translate(from, to, true, usage)) }]) {
        expect({ cacheWriteInputTokens: 0, ...extractUsage(answer) }).toEqual({ inputTokens: 100, outputTokens: 7, freshInputTokens: written, cachedInputTokens: read, cacheWriteInputTokens: written });
      }
    }
  });

  it('keeps a write count the final report repeats the input without, and drops one it corrects to 0', () => {
    const early = event('response.created', { response: { id: 'resp_1', model: 'example-model', usage: USAGE[RESPONSES] } });
    const ending = (details: Record<string, unknown>) => early + event('response.output_text.delta', { delta: 'Done.' })
      + event('response.completed', { response: { ...sellerJson(RESPONSES), usage: { ...USAGE[RESPONSES], input_tokens_details: details } } });
    const read = (details: Record<string, unknown>) => extractUsage({ usage: clientUsage(translateStream(RESPONSES, MESSAGES, ending(details))) });
    expect(read({ cached_tokens: 50 })).toEqual(SPLIT);
    expect(read({ cached_tokens: 50, cache_write_tokens: 0 })).toEqual({ ...SPLIT, cacheWriteInputTokens: 0 });
  });

  const chat = (usage: Record<string, unknown>, choices: unknown[] = []) => `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'example-model', choices, usage })}\n\n`;
  const chatStream = (first: Record<string, unknown>, second: Record<string, unknown>) => chat(first, [{ index: 0, delta: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }]) + chat(second) + 'data: [DONE]\n\n';
  const messagesStream = (first: Record<string, unknown>, second: Record<string, unknown>) =>
    event('message_start', { message: { ...sellerJson(MESSAGES), content: [], stop_reason: null, usage: first } })
    + event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Done.' } })
    + event('content_block_stop', { index: 0 })
    + event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: second })
    + event('message_stop', {});
  const responsesStream = (first: Record<string, unknown>, second: Record<string, unknown>) =>
    event('response.created', { response: { id: 'resp_1', model: 'example-model', usage: first } })
    + event('response.output_text.delta', { delta: 'Done.' })
    + event('response.completed', { response: { ...sellerJson(RESPONSES), usage: second } });
  it.each(PROTOCOLS.filter((to) => to !== MESSAGES))('reads writes a Messages stream corrects to 0 as 0 after a translation to %s, like the stream itself', (to) => {
    const read = (stream: string) => {
      const tally = new UsageTally(true);
      for (const line of stream.split('\n')) if (line.startsWith('data: {')) tally.add(JSON.parse(line.slice(6)));
      return tally.usage;
    };
    // The input stays 150, so only the write count changes.
    const stream = messagesStream({ input_tokens: 100, cache_creation_input_tokens: 50, output_tokens: 1 }, { input_tokens: 150, cache_creation_input_tokens: 0, output_tokens: 7 });
    const counts = { inputTokens: 150, outputTokens: 7, freshInputTokens: 150, cachedInputTokens: 0 };
    expect(read(stream)).toEqual(counts);
    expect(read(translateStream(MESSAGES, to, stream))).toEqual(counts);
  });

  const start = { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 30, output_tokens: 1 };
  const [plain, reads] = [{ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 10 } }, { cached_tokens: 10, cache_write_tokens: 30 }];
  const reports: Array<[string, ServiceApiProtocol, string, [input: number, cached: number, writes: number]]> = [
    ['Chat that repeats the input without its writes', CHAT, chatStream({ ...plain, prompt_tokens_details: reads }, plain), [100, 10, 30]],
    ['Chat whose first report is an estimate', CHAT, chatStream({ prompt_tokens: 2_000, completion_tokens: 1, estimated: true }, plain), [100, 10, 0]],
    // Each count a Messages stream names last stands, as it is cumulative.
    ['Messages that names its writes only at the end', MESSAGES, messagesStream({ input_tokens: 100, cache_read_input_tokens: 50 }, { cache_creation_input_tokens: 30, output_tokens: 7 }), [180, 50, 30]],
    ['Messages that names its reads only at the end', MESSAGES, messagesStream({ input_tokens: 100 }, { cache_read_input_tokens: 200, output_tokens: 7 }), [300, 200, 0]],
    ['Messages that corrects its writes to 0', MESSAGES, messagesStream(start, { cache_creation_input_tokens: 0, output_tokens: 7 }), [150, 50, 0]],
    ['Messages that ends in placeholder zeros', MESSAGES, messagesStream(start, { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 7 }), [180, 50, 30]],
    ['Messages whose last report has more reads and no writes', MESSAGES, messagesStream(start, { input_tokens: 10, cache_read_input_tokens: 200, output_tokens: 7 }), [240, 200, 30]],
    ['Messages whose last report has less input', MESSAGES, messagesStream(start, { input_tokens: 10, output_tokens: 7 }), [90, 50, 30]],
    ['Messages whose estimated start is followed by part of the final counts', MESSAGES, messagesStream({ ...start, estimated: true }, { input_tokens: 90, output_tokens: 7 }), [90, 0, 0]],
    ['Messages whose estimated start is followed by an output count only', MESSAGES, messagesStream({ ...start, estimated: true }, { output_tokens: 7 }), [0, 0, 0]],
    ['Responses whose estimated start is followed by an output count only', RESPONSES, responsesStream({ ...USAGE[RESPONSES], estimated: true }, { output_tokens: 7 }), [0, 0, 0]],
    ['Responses whose last report has more input and no writes', RESPONSES, responsesStream(USAGE[RESPONSES]!, { input_tokens: 210, output_tokens: 7, input_tokens_details: { cached_tokens: 200 } }), [210, 200, 0]],
  ];
  it('keeps the counts of a Messages stream past an event of placeholder zeros', () => {
    const tally = new UsageTally(true);
    tally.add({ message: { usage: start } });
    tally.add({ usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 } });
    tally.add({ usage: { cache_creation_input_tokens: 40, output_tokens: 10 } });
    expect(tally.usage).toEqual({ inputTokens: 190, outputTokens: 10, freshInputTokens: 140, cachedInputTokens: 50, cacheWriteInputTokens: 40 });
  });

  it('keeps cache writes only a Responses event in between names', () => {
    const [created, ...rest] = responsesStream({}, { input_tokens: 100, output_tokens: 7 }).split('\n\n');
    const between = event('response.in_progress', { response: { usage: { input_tokens: 100, input_tokens_details: { cache_write_tokens: 30 } } } });
    expect(extractUsage({ usage: clientUsage(translateStream(RESPONSES, CHAT, `${created}\n\n${between}${rest.join('\n\n')}`)) }))
      .toMatchObject({ inputTokens: 100, outputTokens: 7, cacheWriteInputTokens: 30 });
  });

  it('shows a client no cache hits beyond the prompt count, and keeps the input known before a last report of 0', () => {
    // The prompt count includes its cache hits, so a zero count has none.
    const stream = chatStream(plain, { prompt_tokens: 0, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 50 } });
    expect(clientUsage(translateStream(CHAT, MESSAGES, stream))).toEqual({ input_tokens: 90, cache_read_input_tokens: 10, output_tokens: 7 });
    // Nor does a report of the output alone take known cache hits away.
    const outputLast = chatStream({ prompt_tokens: 80, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 50 } }, { completion_tokens: 7 });
    expect(clientUsage(translateStream(CHAT, MESSAGES, outputLast))).toMatchObject({ input_tokens: 30, cache_read_input_tokens: 50, output_tokens: 7 });
  });

  it.each([
    ['Responses', RESPONSES, responsesStream(USAGE[RESPONSES]!, { input_tokens: 80, output_tokens: 7, input_tokens_details: { cached_tokens: 0 } })],
    ['Chat', CHAT, chatStream(USAGE[CHAT]!, { prompt_tokens: 80, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 0 } })],
  ] as const)('shows a client the smaller input a %s stream corrects its count to', (_name, from, stream) => {
    for (const to of PROTOCOLS.filter((protocol) => protocol !== from)) {
      expect(extractUsage({ usage: clientUsage(translateStream(from, to, stream)) }))
        .toMatchObject({ inputTokens: 80, freshInputTokens: 80, cachedInputTokens: 0 });
    }
  });

  it.each(reports.flatMap(([name, from, stream, counts]) => PROTOCOLS.filter((to) => to !== from).map((to) => ({ name, from, to, stream, counts }))))(
    'names the input a stream is billed by at cache-write and tier prices: $name, to $to', ({ from, to, stream, counts }) => {
      const billed = new UsageTally(true);
      for (const line of stream.split('\n')) if (line.startsWith('data: {')) billed.add(JSON.parse(line.slice(6)));
      for (const usage of [billed.usage, extractUsage({ usage: clientUsage(translateStream(from, to, stream)) })]) {
        expect([usage.inputTokens, usage.cachedInputTokens, usage.cacheWriteInputTokens ?? 0]).toEqual(counts);
      }
    });
});
