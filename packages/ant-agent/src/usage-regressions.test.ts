import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractUsage, extractUsageBeforeDetailsSubset } from '@antseed/api-adapter';
import { usageForBilling, type Provider, type SerializedHttpRequest, type SerializedHttpResponse } from '@antseed/node';
import { AgentCallFilter } from './agent-calls.js';
import { AntAgentProvider } from './provider.js';
import { AnswerEnd, LoopUsage } from './usage.js';
import type { AntAgentDefinition } from './loader.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const agent: AntAgentDefinition = {
  name: 'regression-agent',
  persona: 'Answer using knowledge modules.',
  guardrails: [],
  knowledge: [{ name: 'facts', description: 'Facts', content: 'The answer is 42.' }],
};

function sse(events: [string | null, unknown][]): string {
  return events
    .map(([name, data]) => `${name ? `event: ${name}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`)
    .join('');
}

function scripted(specs: Array<{ body: string; stream?: boolean }>): Provider {
  let i = 0;
  return {
    name: 'mock',
    services: ['test-model'],
    pricing: { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } },
    maxConcurrency: 1,
    getCapacity: () => ({ current: 0, max: 1 }),
    handleRequest: async (req): Promise<SerializedHttpResponse> => ({
      requestId: req.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(specs[i++]!.body),
    }),
    handleRequestStream: async (req, callbacks): Promise<SerializedHttpResponse> => {
      const spec = specs[i++]!;
      const body = encoder.encode(spec.body);
      if (spec.stream === false) {
        return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body };
      }
      const start: SerializedHttpResponse = {
        requestId: req.requestId,
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: new Uint8Array(0),
      };
      callbacks.onResponseStart(start);
      callbacks.onResponseChunk({ requestId: req.requestId, data: body, done: false });
      callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
      return { ...start, body };
    },
  };
}

/** Every look at the clock finds it a minute later, so no answer is too fast for its usage. */
function passMinutes(): void {
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => (now += 60_000));
}

afterEach(() => { vi.restoreAllMocks(); });

function makeReq(path: string): SerializedHttpRequest {
  const isResponses = path.includes('/responses');
  return {
    requestId: 'req-reg',
    method: 'POST',
    path,
    headers: {},
    body: encoder.encode(JSON.stringify({
      model: 'test-model',
      stream: true,
      ...(isResponses ? { input: [{ role: 'user', content: 'q' }] } : { messages: [{ role: 'user', content: 'q' }] }),
    })),
  };
}

function cost(reqBody: Uint8Array, body: Uint8Array): number {
  const { usage } = usageForBilling(reqBody, { statusCode: 200, body });
  return usage.freshInputTokens * 3 + usage.cachedInputTokens * 1 + usage.outputTokens * 15;
}

describe('ant-agent usage and framing regressions', () => {
  it('totals Anthropic multi-round usage when no message_delta remains held at message_stop', async () => {
    const req = makeReq('/v1/messages');
    const r1 = sse([
      ['message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'test-model', content: [], usage: { input_tokens: 1000, output_tokens: 20 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'antseed_load_knowledge', input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"name":"facts"}' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const r2NoDeltaUsage = sse([
      ['message_start', { type: 'message_start', message: { id: 'm2', type: 'message', role: 'assistant', model: 'test-model', content: [], usage: { input_tokens: 1000, output_tokens: 20 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The answer is 42.' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: null } }],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const r2EarlyDelta = sse([
      ['message_start', { type: 'message_start', message: { id: 'm2', type: 'message', role: 'assistant', model: 'test-model', content: [], usage: { input_tokens: 1000, output_tokens: 1 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The answer is 42.' } }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 20 } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_stop', { type: 'message_stop' }],
    ]);

    for (const r2 of [r2NoDeltaUsage, r2EarlyDelta]) {
      const chunks: Uint8Array[] = [];
      const returned = await new AntAgentProvider(scripted([{ body: r1 }, { body: r2 }]), agent).handleRequestStream!(req, {
        onResponseStart: () => {},
        onResponseChunk: (c) => { chunks.push(c.data); },
      });
      expect(cost(req.body, new Uint8Array(Buffer.concat(chunks)))).toBe(6600);
      expect(cost(req.body, returned.body)).toBe(6600);
    }
  });

  it('totals multi-round usage and reasoning tokens when SSE data lines omit blank-line separators', async () => {
    const chatReq = makeReq('/v1/chat/completions');
    const chatR1 =
      'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"antseed_load_knowledge","arguments":"{\\"name\\":\\"facts\\"}"}}]},"finish_reason":null}]}\n\n' +
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n' +
      'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":20,"completion_tokens_details":{"reasoning_tokens":12}}}\n\n' +
      'data: [DONE]\n\n';
    const chatR2 =
      'data: {"id":"c2","choices":[{"index":0,"delta":{"role":"assistant","content":"The answer is 42."},"finish_reason":null}]}\n\n' +
      'data: {"id":"c2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n' +
      'data: {"id":"c2","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":20,"completion_tokens_details":{"reasoning_tokens":8}}}\n\n' +
      'data: [DONE]\n\n';
    const chatChunks: Uint8Array[] = [];
    const chatReturned = await new AntAgentProvider(scripted([{ body: chatR1 }, { body: chatR2 }]), agent).handleRequestStream!(chatReq, {
      onResponseStart: () => {},
      onResponseChunk: (c) => { chatChunks.push(c.data); },
    });
    const chatWire = new Uint8Array(Buffer.concat(chatChunks));
    expect(cost(chatReq.body, chatWire)).toBe(6600);
    expect(cost(chatReq.body, chatReturned.body)).toBe(6600);
    expect(decoder.decode(chatWire)).toContain('"reasoning_tokens":20');

    const anthReq = makeReq('/v1/messages');
    const anthR1 = sse([
      ['message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'test-model', content: [], usage: { input_tokens: 1000, output_tokens: 1 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'antseed_load_knowledge', input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"name":"facts"}' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const anthR2 =
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m2","type":"message","role":"assistant","model":"test-model","content":[],"usage":{"input_tokens":1000,"output_tokens":1}}}\n\n' +
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"The answer is 42."}}\n\n' +
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n' +
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    const anthChunks: Uint8Array[] = [];
    const anthReturned = await new AntAgentProvider(scripted([{ body: anthR1 }, { body: anthR2 }]), agent).handleRequestStream!(anthReq, {
      onResponseStart: () => {},
      onResponseChunk: (c) => { anthChunks.push(c.data); },
    });
    expect(cost(anthReq.body, new Uint8Array(Buffer.concat(anthChunks)))).toBe(6600);
    expect(cost(anthReq.body, anthReturned.body)).toBe(6600);
  });

  it('handles non-standard JSON shapes in late answers after max iterations without throwing', async () => {
    const chatR1 = sse([
      [null, { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] } }] }],
      [null, { id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }],
      [null, { id: 'c1', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20 } }],
      [null, '[DONE]'],
    ]);
    const respItem = { type: 'function_call', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' };
    const respR1 = sse([
      ['response.created', { type: 'response.created', response: { id: 'r1', status: 'in_progress', output: [], usage: null } }],
      ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: respItem }],
      ['response.completed', { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [respItem], usage: { input_tokens: 1000, output_tokens: 20 } } }],
    ]);
    const anthR1 = sse([
      ['message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'test-model', content: [], usage: { input_tokens: 1000, output_tokens: 1 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'antseed_load_knowledge', input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"name":"facts"}' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }],
      ['message_stop', { type: 'message_stop' }],
    ]);

    const cases: Array<[string, string, string]> = [
      ['/v1/chat/completions', chatR1, '{"choices":"oops"}'],
      ['/v1/chat/completions', chatR1, '{"choices":[null]}'],
      ['/v1/responses', respR1, '{"output":{}}'],
      ['/v1/responses', respR1, '{"output":[null]}'],
      ['/v1/messages', anthR1, '{"content":{}}'],
      ['/v1/messages', anthR1, '{"content":[null]}'],
    ];

    for (const [path, r1, badJson] of cases) {
      await expect(
        new AntAgentProvider(scripted([{ body: r1 }, { body: badJson, stream: false }]), agent, { maxIterations: 1 }).handleRequestStream!(
          makeReq(path),
          { onResponseStart: () => {}, onResponseChunk: () => {} },
        ),
      ).resolves.toBeDefined();
    }
  });

  it('suppresses Responses function_call_arguments.done carrying an internal tool name when output_item.added omits name', async () => {
    const addedNoName = { type: 'function_call', id: 'fc_1', call_id: 'call_1', arguments: '' };
    const doneWithName = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' };
    const r1 = sse([
      ['response.created', { type: 'response.created', response: { id: 'r1', object: 'response', status: 'in_progress', output: [] } }],
      ['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: addedNoName }],
      ['response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"name":"facts"}' }],
      ['response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: 'fc_1', output_index: 0, name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' }],
      ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: doneWithName }],
      ['response.completed', { type: 'response.completed', response: { id: 'r1', object: 'response', status: 'completed', output: [doneWithName], usage: { input_tokens: 1000, output_tokens: 20 } } }],
    ]);
    const answerItem = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The answer is 42.' }] };
    const r2 = sse([
      ['response.created', { type: 'response.created', response: { id: 'r2', object: 'response', status: 'in_progress', output: [] } }],
      ['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: answerItem }],
      ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: answerItem }],
      ['response.completed', { type: 'response.completed', response: { id: 'r2', object: 'response', status: 'completed', output: [answerItem], usage: { input_tokens: 1000, output_tokens: 20 } } }],
    ]);

    const chunks: Uint8Array[] = [];
    await new AntAgentProvider(scripted([{ body: r1 }, { body: r2 }]), agent).handleRequestStream!(makeReq('/v1/responses'), {
      onResponseStart: () => {},
      onResponseChunk: (c) => { chunks.push(c.data); },
    });
    expect(decoder.decode(Buffer.concat(chunks))).not.toContain('antseed_');
  });

  // Two calls of 1,000 input and 20 output tokens: one round with the agent's tool, then the answer.
  const chatEvent = (choice: unknown, more: Record<string, unknown> = {}) => ({ id: 'c1', choices: choice ? [{ index: 0, ...(choice as object) }] : [], ...more });
  const chatTool = { index: 0, id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } };
  const chatUsage = { usage: { prompt_tokens: 1000, completion_tokens: 20 } };
  const chatRound = sse([[null, chatEvent({ delta: { role: 'assistant', tool_calls: [chatTool] } })], [null, chatEvent({ delta: {}, finish_reason: 'tool_calls' })], [null, chatEvent(null, chatUsage)], [null, '[DONE]']]);
  const chatAnswer = sse([[null, chatEvent({ delta: { content: 'It is 42.' } })], [null, chatEvent({ delta: {}, finish_reason: 'stop' })], [null, chatEvent(null, chatUsage)], [null, '[DONE]']]);
  const messagesOf = (block: unknown, reason: string) => sse([
    ['message_start', { type: 'message_start', message: { id: 'm1', role: 'assistant', content: [], usage: { input_tokens: 1000, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 20 } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
  const messagesRound = messagesOf({ type: 'tool_use', id: 'tu_1', name: 'antseed_load_knowledge', input: { name: 'facts' } }, 'tool_use');
  const messagesAnswer = messagesOf({ type: 'text', text: 'It is 42.' }, 'end_turn');
  const responsesOf = (item: unknown) => sse([
    ['response.created', { type: 'response.created', response: { id: 'r1', status: 'in_progress', instructions: 'SECRET', output: [] } }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }],
    ['response.completed', { type: 'response.completed', response: { id: 'r1', status: 'completed', instructions: 'SECRET', output: [item], usage: { input_tokens: 1000, output_tokens: 20 } } }],
  ]);
  const responsesRound = responsesOf({ type: 'function_call', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' });
  const responsesAnswer = responsesOf({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is 42.' }] });
  const PATHS = { chat: '/v1/chat/completions', messages: '/v1/messages', responses: '/v1/responses' };

  async function run(inner: Provider, path: string, maxIterations?: number, fields: Record<string, unknown> = {}) {
    const req = makeReq(path);
    req.body = encoder.encode(JSON.stringify({ ...JSON.parse(decoder.decode(req.body)) as Record<string, unknown>, ...fields }));
    const starts: SerializedHttpResponse[] = [];
    const chunks: Uint8Array[] = [];
    let ends = 0;
    const returned = await new AntAgentProvider(inner, agent, { maxIterations }).handleRequestStream!(req, { onResponseStart: (start) => { starts.push(start); }, onResponseChunk: (chunk) => { expect(ends, 'a chunk after the end').toBe(0); chunks.push(chunk.data); if (chunk.done) ends += 1; } });
    const received = new Uint8Array(Buffer.concat(chunks));
    return { req, starts, returned, received, text: decoder.decode(received), ends };
  }

  it.each([['LF', '\n'], ['CRLF', '\r\n']])('an answer without any blank line between its events costs every call, and its events arrive apart (%s)', async (_name, eol) => {
    for (const [path, round, answer, end] of [
      [PATHS.chat, chatRound, chatAnswer, 'data: [DONE]'],
      [PATHS.messages, messagesRound, messagesAnswer, 'event: message_stop'],
      [PATHS.responses, responsesRound, responsesAnswer, 'event: response.completed'],
    ] as const) {
      const glued = answer.trimEnd().replaceAll('\n\n', '\n') + '\n\n';
      for (const maxIterations of [5, 1]) {
        const { req, returned, received, text } = await run(scripted([round, glued].map((body) => ({ body: body.replaceAll('\n', eol) }))), path, maxIterations);
        expect(cost(req.body, received)).toBe(6600);
        expect(decoder.decode(returned.body)).toBe(text);
        expect(text).toContain('It is 42.');
        expect(text).not.toMatch(/antseed_|SECRET/);
        // The end stays last, every event has one payload, and the stream starts once.
        const events = text.split(eol + eol).filter(Boolean);
        expect(events.at(-1)).toContain(end);
        for (const event of events) expect(event.match(/^data:/gm)).toHaveLength(1);
        expect(events.filter((event) => /message_start|response\.created/.test(event)).length).toBeLessThanOrEqual(1);
      }
    }
  });

  it('a total added to a Messages stream comes before its end', async () => {
    const answer = messagesAnswer.replace(/event: message_delta[^]*?\n\n/, '').replace('"output_tokens":1}', '"output_tokens":20}');
    const { req, received, text } = await run(scripted([{ body: messagesRound }, { body: answer }]), PATHS.messages);
    expect(cost(req.body, received)).toBe(6600);
    expect(text.trimEnd().split('\n\n').slice(-2).map((event) => event.split('\n')[0])).toEqual(['event: message_delta', 'event: message_stop']);
  });

  it('list content of a late chat JSON answer arrives as one text, refusals included', async () => {
    const message = { role: 'assistant', content: [{ type: 'text', text: 'Not th' }, null, { type: 'text', text: 'at. ' }, { type: 'image_url', image_url: {} }, { type: 'refusal', refusal: 'Sorry.' }] };
    const { text } = await run(scripted([{ body: chatRound }, { body: JSON.stringify({ id: 'c2', choices: [{ index: 0, message, finish_reason: 'stop' }], ...chatUsage }), stream: false }]), PATHS.chat);
    expect(text).toContain('"content":"Not that. Sorry."');
  });

  /** A provider that sends its JSON answers through the stream callbacks too. */
  function streamingJson(specs: { body: string; type?: string | null; status?: number; at?: number }[]): Provider {
    let i = 0;
    return {
      ...scripted([]),
      handleRequestStream: async (req, callbacks) => {
        const { body, type = 'application/json', status = 200, at = 9 } = specs[i++]!;
        const start = { requestId: req.requestId, statusCode: status, headers: (type === null ? {} : { 'Content-Type': type }) as Record<string, string>, body: new Uint8Array(0) };
        callbacks.onResponseStart(start);
        const data = encoder.encode(body);
        callbacks.onResponseChunk({ requestId: req.requestId, data: data.slice(0, at), done: false });
        callbacks.onResponseChunk({ requestId: req.requestId, data: data.slice(at), done: true });
        return { ...start, body: data };
      },
    };
  }
  const jsonOf = (message: unknown, finish_reason: string) => JSON.stringify({ id: 'c1', choices: [{ index: 0, message, finish_reason }], ...chatUsage });
  const jsonRound = jsonOf({ role: 'assistant', content: null, tool_calls: [chatTool] }, 'tool_calls');
  const jsonAnswer = jsonOf({ role: 'assistant', content: 'It is 42.' }, 'stop');
  const SSE = 'text/event-stream';
  const jsonRoundOf = {
    chat: jsonRound,
    messages: JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'antseed_load_knowledge', input: { name: 'facts' } }], stop_reason: 'tool_use', usage: { input_tokens: 1000, output_tokens: 20 } }),
    responses: JSON.stringify({ status: 'completed', output: [{ type: 'function_call', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' }], usage: { input_tokens: 1000, output_tokens: 20 } }),
  };

  it.each([
    ['JSON, then JSON', [{ body: jsonRound }, { body: jsonAnswer }], 'application/json'],
    ['JSON in capitals, then a stream', [{ body: jsonRound, type: 'Application/JSON' }, { body: chatAnswer, type: SSE }], SSE],
    ['a stream, then JSON', [{ body: chatRound, type: SSE }, { body: jsonAnswer, type: 'Application/JSON; charset=utf-8' }], SSE],
  ])('JSON sent through the callbacks shows the buyer one answer that costs every call: %s', async (_name, specs, type) => {
    for (const maxIterations of [5, 1]) {
      const { req, starts, returned, received, text } = await run(streamingJson(specs), PATHS.chat, maxIterations);
      expect(starts.map(({ headers }) => headers)).toEqual([{ 'Content-Type': type }]);
      expect(cost(req.body, received)).toBe(6600);
      expect(decoder.decode(returned.body)).toBe(text);
      expect(text).toContain('It is 42.');
      expect(text).not.toContain('antseed_');
    }
  });

  it.each([[200, jsonAnswer], [400, '{"error":{"message":"bad request"}}']])('a request answered in one JSON call sent through the callbacks arrives byte for byte (%s)', async (status, body) => {
    for (const maxIterations of [5, 0]) {
      const { starts, returned, text } = await run(streamingJson([{ body, status }]), PATHS.chat, maxIterations);
      expect(starts.map(({ statusCode }) => statusCode)).toEqual([status]);
      expect(text).toBe(body);
      expect(decoder.decode(returned.body)).toBe(body);
    }
  });

  /** A provider that returns the events of its calls, and sends none of them but those of the first `sent` calls. */
  function returning(bodies: readonly string[], sent = 0): Provider {
    let call = 0;
    const respond = (req: SerializedHttpRequest): SerializedHttpResponse => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': SSE }, body: encoder.encode(bodies[call++]!) });
    return {
      ...scripted([]),
      handleRequest: async (req) => respond(req),
      handleRequestStream: async (req, callbacks) => {
        const response = respond(req);
        if (call > sent) return response;
        callbacks.onResponseStart({ ...response, body: new Uint8Array(0) });
        callbacks.onResponseChunk({ requestId: req.requestId, data: response.body, done: true });
        return response;
      },
    };
  }

  it.each([['chat', chatRound, chatAnswer], ['messages', messagesRound, messagesAnswer], ['responses', responsesRound, responsesAnswer.replaceAll('"instructions":"SECRET",', '')]] as const)('a stream the provider returns without sending it costs every call (%s)', async (format, round, answer) => {
    const path = PATHS[format];
    for (const eol of ['\n', '\r\n']) {
      const bodies = [round, answer].map((body) => body.replaceAll('\n', eol));
      for (const maxIterations of [5, 1]) {
        const { req, returned, text } = await run(returning(bodies), path, maxIterations);
        const buffered = await new AntAgentProvider(returning([jsonRoundOf[format], bodies[1]!]), agent, { maxIterations }).handleRequest(req);
        expect(text).toBe('');
        for (const { body } of [returned, buffered]) {
          expect(cost(req.body, body)).toBe(6600);
          // Only the last usage report is another one, and in Messages the opening one, which says zeros now.
          const [was, is] = [bodies[1]!, decoder.decode(body)].map((each) => each.split(eol + eol));
          expect(is).toHaveLength(was!.length);
          expect(is!.filter((event, index) => event !== was![index])).toEqual([...(format === 'messages' ? [expect.stringMatching(/message_start[^]*"input_tokens":0,"output_tokens":0/)] : []), expect.stringMatching(/2000/)]);
        }
      }
      // One call: as it came, or in Messages at the same price.
      const { req, returned } = await run(returning([bodies[1]!]), path);
      expect(cost(req.body, returned.body)).toBe(3300);
      if (format !== 'messages') expect(decoder.decode(returned.body)).toBe(bodies[1]);
    }
  });

  it('a returned stream reports no more than a buyer counts, also for one call', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1);
    const large = (body: string) => body.replace(/"(prompt|input)_tokens":1000/, '"$1_tokens":750000');
    for (const [format, round, answer] of [['chat', chatRound, chatAnswer], ['messages', messagesRound, messagesAnswer], ['responses', responsesRound, responsesAnswer]] as const) {
      for (const bodies of [[large(answer)], [large(round), large(answer)]]) {
        const { req, returned } = await run(returning(bodies), PATHS[format]);
        expect(usageForBilling(req.body, { statusCode: 200, body: returned.body }).usage.inputTokens).toBe(req.body.length + 32_768);
      }
    }
  });

  it.each([['chat', chatRound, chatAnswer], ['messages', messagesRound, messagesAnswer], ['responses', responsesRound, responsesAnswer]] as const)('after a round that was sent, events the provider only returns reach the buyer and cost every call (%s)', async (format, round, answer) => {
    for (const [bodies, price] of [[[round, answer], 6600], [[round, round, answer], 9900]] as const) {
      for (const maxIterations of [5, bodies.length - 1]) {
        const { req, returned, received, text, ends } = await run(returning(bodies, 1), PATHS[format], maxIterations);
        expect(text).toContain('It is 42.');
        expect(text).not.toMatch(/antseed_|SECRET/);
        expect(text.match(/^event: (message_start|response\.created)$/gm) ?? []).toHaveLength(format === 'chat' ? 0 : 1);
        expect(cost(req.body, received)).toBe(price);
        expect(decoder.decode(returned.body)).toBe(text);
        expect(ends).toBe(1);
      }
    }
  });

  // The loop runs a tool call from a data line of its own, so the same reading has to hide it.
  it.each([
    ['chat', chatRound, chatAnswer], ['messages', messagesRound, messagesAnswer], ['responses', responsesRound, responsesAnswer],
  ] as const)('an agent tool call next to a data line that is not JSON stays hidden (%s)', async (format, round, answer) => {
    for (const noise of [(line: string) => `data: garbage\n${line}`, (line: string) => `${line}\ndata: garbage`]) {
      const noisy = round.replace(/^data: \{.*antseed_.*$/m, noise).replaceAll('"name":"antseed_', '"name" : "antseed_');
      expect(noisy).toContain('garbage');
      const { req, received, text, returned, ends } = await run(scripted([{ body: noisy }, { body: answer }]), PATHS[format]);
      expect(text).not.toContain('antseed_');
      expect(text).toContain('It is 42.');
      expect(cost(req.body, received)).toBe(6600);
      expect(decoder.decode(returned.body)).toBe(text);
      expect(ends).toBe(1);
    }
  });

  it('a second opening and the agent\'s prompt next to a data line that is not JSON do not reach the buyer', async () => {
    const noisy = responsesAnswer.replace('event: response.created\n', 'data: garbage\n');
    const { text } = await run(scripted([{ body: responsesRound }, { body: noisy }]), PATHS.responses);
    expect(text.match(/"type":"response\.created"/g)).toHaveLength(1);
    const { text: single } = await run(scripted([{ body: noisy }]), PATHS.responses);
    expect(single).toContain('garbage');
    expect(single).not.toContain('SECRET');
  });

  it('a chat tool round sent as JSON without a content type stays hidden, and the answer arrives', async () => {
    const { text, ends } = await run(streamingJson([{ body: jsonRound, type: '' }, { body: jsonAnswer, type: '' }]), PATHS.chat);
    expect(text).toContain('It is 42.');
    expect(text).not.toContain('antseed_');
    expect(ends).toBe(1);
  });

  it('a chat end next to its `[DONE]` arrives as an event of its own', async () => {
    const answer = sse([[null, chatEvent({ delta: { content: 'It is 42.' } }, chatUsage)], [null, chatEvent({ delta: {}, finish_reason: 'stop' })]]).trimEnd() + '\ndata: [DONE]\n\n';
    const { req, received, text } = await run(scripted([{ body: chatRound }, { body: answer }]), PATHS.chat);
    expect(cost(req.body, received)).toBe(6600);
    expect(text.split('\n\n').slice(-4)).toEqual([expect.stringContaining('"finish_reason":"stop"'), expect.stringContaining('"prompt_tokens":2000'), 'data: [DONE]', '']);
  });

  it.each([
    ['a refusal with an empty text', [{ type: 'refusal', text: '', refusal: 'I can not say.' }], 'I can not say.'],
    ['reasoning next to the text', [{ type: 'thinking', text: 'Hm. ' }, { type: 'text', text: 'It is 42.' }], 'It is 42.'],
  ])('list content of a late chat JSON answer: %s', async (_name, content, expected) => {
    const { text } = await run(scripted([{ body: chatRound }, { body: jsonOf({ role: 'assistant', content }, 'stop'), stream: false }]), PATHS.chat);
    expect(text).toContain(`"content":"${expected}"`);
  });

  it('a late chat JSON answer with an empty tool call list still ends with "length"', async () => {
    const { req, received, text } = await run(scripted([{ body: chatRound }, { body: jsonOf({ role: 'assistant', content: 'It is', tool_calls: [] }, 'length'), stream: false }]), PATHS.chat);
    expect(text).toContain('"finish_reason":"length"');
    expect(text).not.toContain('"finish_reason":"stop"');
    expect(cost(req.body, received)).toBe(6600);
  });

  /** Every call, or with `onlyLast` the last one, comes whole with the start of its stream, or all but its last `rest` bytes. */
  function inStarts(bodies: string[], { rest = 0, isDone = true, onlyLast = false } = {}): Provider {
    return {
      ...scripted([]),
      handleRequestStream: async (req, callbacks) => {
        const body = encoder.encode(bodies.shift()!);
        const start = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': SSE }, body: new Uint8Array(0) };
        const split = onlyLast && bodies.length > 0 ? 0 : body.length - rest;
        callbacks.onResponseStart({ ...start, body: body.slice(0, split) });
        if (isDone) callbacks.onResponseChunk({ requestId: req.requestId, data: body.slice(split), done: true });
        return { ...start, body };
      },
    };
  }

  const chatStream = (delta: unknown, finish_reason: string) => sse([[null, { id: 'c1', choices: [{ index: 0, delta, finish_reason }] }], [null, { id: 'c1', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20 } }], [null, '[DONE]']]);
  const CALLS_OF = {
    chat: [chatStream({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] }, 'tool_calls'), chatStream({ role: 'assistant', content: 'It is 42.' }, 'stop')],
    messages: [messagesRound, messagesAnswer],
    responses: [responsesRound, responsesAnswer],
  };

  it.each([
    ['chat', { onlyLast: true }], ['messages', { onlyLast: true }], ['responses', { onlyLast: true }],
    ['chat', {}], ['messages', {}], ['responses', {}],
    ['chat', { rest: 30 }], ['messages', { rest: 30 }], ['responses', { rest: 30 }],
    ['responses', { isDone: false }],
  ] as const)('an answer that comes with the start of its stream (%s, %j) reaches the buyer, and every call counts', async (format, options) => {
    for (const maxIterations of [undefined, 1]) {
      const { req, received, text, returned } = await run(inStarts([...CALLS_OF[format]], options), PATHS[format], maxIterations);
      expect(text).toContain('It is 42.');
      expect(text).not.toContain('antseed_');
      if (format !== 'messages') expect(text).not.toContain('message_delta');
      expect(decoder.decode(returned.body)).toBe(text);
      expect(cost(req.body, received)).toBe(6600);
    }
  });

  /** The calls of a format, each with an early report of `input` tokens that its end repeats. */
  function withEarly(format: 'chat' | 'messages' | 'responses', input: number): string[] {
    if (format === 'messages') return CALLS_OF.messages.map((body) => body.replace(/"input_tokens":\d+/, `"input_tokens":${input}`));
    const [name, early] = format === 'chat'
      ? [null, { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }], usage: { prompt_tokens: input, completion_tokens: 0 } }]
      : ['response.in_progress', { type: 'response.in_progress', response: { id: 'r1', status: 'in_progress', output: [], usage: { input_tokens: input, output_tokens: 0 } } }];
    return CALLS_OF[format].map((body) => sse([[name as string | null, early]]) + body.replace(/"(prompt|input)_tokens":1000/, `"$1_tokens":${input}`));
  }

  it.each(['chat', 'messages', 'responses'] as const)('no report of a stream is more than a buyer counts, whenever it comes (%s)', async (format) => {
    for (const calls of [2, 1]) {
      vi.spyOn(Date, 'now').mockReturnValue(1);
      const { req, received, text, returned, ends } = await run(scripted(withEarly(format, 750_000).slice(-calls).map((body) => ({ body }))), PATHS[format]);
      expect(text).toContain('It is 42.');
      expect(text).not.toContain('750000');
      expect(ends).toBe(1);
      expect(decoder.decode(returned.body)).toBe(text);
      expect(usageForBilling(req.body, { statusCode: 200, body: received }).usage).toMatchObject({ inputTokens: req.body.length + 32_768, outputTokens: 20 * calls });
      // The answer takes its time: the final count replaces the early one.
      passMinutes();
      const slow = await run(scripted(withEarly(format, 1_500_000).slice(-calls).map((body) => ({ body }))), PATHS[format]);
      expect(usageForBilling(req.body, { statusCode: 200, body: slow.received }).usage.inputTokens).toBe(calls === 1 ? 1_500_000 : req.body.length + 2_000_000);
    }
  });

  it('a stream whose reports a buyer counts in full is passed through byte for byte, also at the same price with an early report', async () => {
    for (const format of ['chat', 'messages', 'responses'] as const) {
      // Only the agent's prompt, which this upstream repeats, is taken out.
      const plain = await run(scripted([{ body: CALLS_OF[format][1]! }]), PATHS[format]);
      // Messages always reports early, in its opening.
      if (format !== 'messages') expect(plain.text).toBe(CALLS_OF[format][1]!.replaceAll('"SECRET"', 'null'));
      expect(decoder.decode(plain.returned.body)).toBe(plain.text);
      const early = withEarly(format, 30_000)[1]!;
      const { req, received, text, returned } = await run(scripted([{ body: early }]), PATHS[format]);
      expect(cost(req.body, received)).toBe(cost(req.body, encoder.encode(early)));
      expect(decoder.decode(returned.body)).toBe(text);
      expect(text).toContain('It is 42.');
    }
  });

  it('a single JSON answer reports no more than a buyer counts, and stays as it is below that', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1);
    const answerOf = (input: number) => JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'It is 42.' }], stop_reason: 'end_turn', usage: { input_tokens: input, output_tokens: 20 } });
    const req = makeReq(PATHS.messages);
    const { returned } = await run(scripted([{ body: answerOf(750_000), stream: false }]), PATHS.messages);
    const buffered = await new AntAgentProvider(scripted([{ body: answerOf(750_000), stream: false }]), agent).handleRequest(req);
    for (const { body } of [returned, buffered]) {
      expect(decoder.decode(body)).toContain('It is 42.');
      expect(usageForBilling(req.body, { statusCode: 200, body }).usage).toMatchObject({ inputTokens: req.body.length + 32_768, outputTokens: 20 });
    }
    // Also one without a sum, because it calls a tool of the buyer next to the agent's.
    const mixed = answerOf(750_000).replace('{"type":"text","text":"It is 42."}', '{"type":"tool_use","id":"tu_1","name":"antseed_load_knowledge","input":{}},{"type":"tool_use","id":"tu_2","name":"get_weather","input":{}}');
    const hidden = await run(scripted([{ body: mixed, stream: false }]), PATHS.messages);
    expect(decoder.decode(hidden.returned.body)).toContain('get_weather');
    expect(usageForBilling(req.body, { statusCode: 200, body: hidden.returned.body }).usage.inputTokens).toBe(req.body.length + 32_768);
    const small = await run(scripted([{ body: answerOf(30_000), stream: false }]), PATHS.messages);
    expect(decoder.decode(small.returned.body)).toBe(answerOf(30_000));
  });

  it('a report next to data that can\'t be read is cut too, and an estimate stays one', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1);
    const report = (estimated: boolean) => JSON.stringify({ id: 'c1', choices: [], usage: { prompt_tokens: 750_000, completion_tokens: 0, ...(estimated ? { estimated } : {}) } });
    for (const estimated of [false, true]) {
      const { req, received, text } = await run(scripted([{ body: `data: ${report(estimated)}\ndata: garbage\n\n${CALLS_OF.chat[1]}` }]), PATHS.chat);
      expect(text).toContain('It is 42.');
      expect(usageForBilling(req.body, { statusCode: 200, body: received }).usage.inputTokens).toBe(estimated ? 1000 : req.body.length + 32_768);
    }
  });

  it('a Messages end with an unknown `response` field still gets the total', async () => {
    const answer = messagesAnswer.replace('"output_tokens":1}', '"output_tokens":20}').replace('"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}', '"delta":{"stop_reason":"end_turn"},"response":"ok"');
    const { req, received } = await run(scripted([{ body: messagesRound }, { body: answer }]), PATHS.messages);
    expect(cost(req.body, received)).toBe(6600);
  });

  it.each([
    ['the delta of its arguments', { type: 'response.function_call_arguments.delta', name: 'antseed_load_knowledge', delta: '{}' }],
    ['an event without a type', { type: null, name: 'antseed_load_knowledge', arguments: '{}' }],
    ['a call of another type', { type: 'response.output_item.added', item: { type: 'custom_tool_call', name: 'antseed_load_knowledge' } }],
  ])('a Responses call of the agent\'s tool stays hidden when it is named first in %s', async (_name, event) => {
    const { req, received, text } = await run(scripted([{ body: sse([['response.function_call_arguments.done', event]]) + responsesRound }, { body: responsesAnswer }]), PATHS.responses);
    expect(text).not.toContain('antseed_');
    expect(text).toContain('It is 42.');
    expect(cost(req.body, received)).toBe(6600);
  });

  it.each([
    ['an item\'s type', { type: 'response.output_item.added', item: { type: { toString: null } } }],
    ['an event\'s type', { type: { toString: null } }],
  ])('a Responses answer survives an object as %s', async (_name, event) => {
    const { req, received, text } = await run(scripted([{ body: responsesRound }, { body: sse([[null, event]]) + responsesAnswer }]), PATHS.responses);
    expect(text).toContain('It is 42.');
    expect(cost(req.body, received)).toBe(6600);
  });

  const usageIn = (req: SerializedHttpRequest, body: Uint8Array) => usageForBilling(req.body, { statusCode: 200, body }).usage;
  const jsonAnswerOf = {
    chat: jsonAnswer,
    messages: JSON.stringify({ id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'It is 42.' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 20 } }),
    responses: JSON.stringify({ id: 'r1', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is 42.' }] }], usage: { input_tokens: 1000, output_tokens: 20 } }),
  };
  const FORMATS = ['chat', 'messages', 'responses'] as const;
  // The first chunk is a part of the JSON, only the white space before it, or empty.
  const UNLABELED = FORMATS.flatMap((format) => ([['none', null], ['an empty one', '']] as const).flatMap(([name, type]) => [9, 2, 0].map((at) => [format, name, at, type] as const)));

  it.each(UNLABELED)('JSON streamed without a content type costs every call (%s, type: %s, first chunk: %i bytes)', async (format, _name, at, type) => {
    for (const maxIterations of [5, 1]) {
      const specs = [jsonRoundOf[format], jsonAnswerOf[format]].map((json) => ({ body: `\n ${json}`, type, at }));
      const { req, starts, returned, received, text, ends } = await run(streamingJson(specs), PATHS[format], maxIterations);
      expect(starts.map(({ headers }) => headers)).toEqual([type === null ? {} : { 'Content-Type': type }]);
      expect(usageIn(req, received)).toMatchObject({ inputTokens: 2000, outputTokens: 40 });
      expect(JSON.parse(text)).toMatchObject({ usage: format === 'chat' ? { prompt_tokens: 2000, completion_tokens: 40 } : { input_tokens: 2000, output_tokens: 40 } });
      expect(text).toContain('It is 42.');
      expect(text).not.toContain('antseed_');
      expect(decoder.decode(returned.body)).toBe(text);
      expect(ends).toBe(1);
    }
  });

  it.each(UNLABELED)('JSON without a content type reaches a buyer whose stream has begun as events, and costs every call (%s, type: %s, first chunk: %i bytes)', async (format, _name, at, type) => {
    const round = { chat: chatRound, messages: messagesRound, responses: responsesRound }[format];
    const answer = { chat: chatAnswer, messages: messagesAnswer, responses: responsesAnswer }[format];
    const json = (body: string) => ({ body: `\n ${body}`, type, at });
    for (const later of [[json(jsonAnswerOf[format])], [json(jsonRoundOf[format]), json(jsonAnswerOf[format])], [json(jsonRoundOf[format]), { body: answer, type: SSE }]]) {
      for (const maxIterations of [5, later.length]) {
        const { req, starts, returned, received, text, ends } = await run(streamingJson([{ body: round, type: SSE }, ...later]), PATHS[format], maxIterations);
        expect(starts).toHaveLength(1);
        expect(usageIn(req, received)).toMatchObject({ inputTokens: 1000 * (later.length + 1), outputTokens: 20 * (later.length + 1) });
        expect(text).toContain('It is 42.');
        expect(text).not.toContain('antseed_');
        // Every line belongs to an event: no raw JSON.
        expect(text.split('\n').filter((line) => line !== '' && !/^(event|data): /.test(line))).toEqual([]);
        expect(decoder.decode(returned.body)).toBe(text);
        expect(ends).toBe(1);
      }
    }
  });

  it.each(FORMATS)('events without a content type still arrive while the call goes on (%s)', async (format) => {
    const round = { chat: chatRound, messages: messagesRound, responses: responsesRound }[format];
    const [answer, rest] = [{ chat: chatAnswer, messages: messagesAnswer, responses: responsesAnswer }[format]].flatMap((body) => [body.slice(0, body.indexOf('It is 42.')), body.slice(body.indexOf('It is 42.'))]);
    const seen: string[] = [];
    let calls = 0;
    const inner: Provider = {
      ...scripted([]),
      handleRequestStream: async (req, callbacks) => {
        const isLast = ++calls === 2;
        const parts = isLast ? [': keep-alive\n\n', answer!, rest!] : ['\n', round];
        const start = { requestId: req.requestId, statusCode: 200, headers: {}, body: new Uint8Array(0) };
        callbacks.onResponseStart(start);
        for (const part of parts) {
          callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(part), done: false });
          if (isLast && part !== rest) seen.push('keep-alive');
        }
        callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return { ...start, body: encoder.encode(parts.join('')) };
      },
    };
    const req = makeReq(PATHS[format]);
    const chunks: Uint8Array[] = [];
    const returned = await new AntAgentProvider(inner, agent).handleRequestStream!(req, {
      onResponseStart: () => { seen.push('start'); },
      onResponseChunk: ({ data }) => { chunks.push(data); if (decoder.decode(data).includes('keep-alive')) seen.push('sent'); },
    });
    expect(seen.slice(0, 3)).toEqual(['start', 'sent', 'keep-alive']);
    const text = decoder.decode(Buffer.concat(chunks));
    expect(text).toContain('It is 42.');
    expect(text).not.toContain('antseed_');
    expect(usageIn(req, returned.body)).toMatchObject({ inputTokens: 2000, outputTokens: 40 });
  });

  it.each([[200, jsonAnswer], [400, '{"error":{"message":"bad request"}}']])('one JSON answer without a content type arrives byte for byte (%s)', async (status, body) => {
    for (const maxIterations of [5, 0]) {
      const { starts, returned, text, ends } = await run(streamingJson([{ body, status, type: null }]), PATHS.chat, maxIterations);
      expect(starts.map(({ statusCode }) => statusCode)).toEqual([status]);
      expect(text).toBe(body);
      expect(decoder.decode(returned.body)).toBe(body);
      expect(ends).toBe(1);
    }
  });

  it('a start without a content type waits for the outcome of a call that sends nothing', async () => {
    // One that breaks off leaves the buyer with one whole answer, the retry's. One that only returns its answer gets that sent.
    for (const breaks of [true, false]) {
      let calls = 0;
      const inner: Provider = {
        ...scripted([{ body: jsonAnswer }]),
        handleRequestStream: async (req, callbacks) => {
          const isLast = ++calls === 2;
          const start = { requestId: req.requestId, statusCode: 200, headers: {}, body: new Uint8Array(0) };
          callbacks.onResponseStart(start);
          const body = encoder.encode(isLast ? jsonAnswer : jsonRound);
          if (isLast && breaks) throw new Error('upstream closed the connection');
          if (!isLast) callbacks.onResponseChunk({ requestId: req.requestId, data: body, done: true });
          return { ...start, body };
        },
      };
      const { req, starts, received, text, ends } = await run(inner, PATHS.chat);
      expect(starts).toHaveLength(1);
      expect(JSON.parse(text)).toMatchObject({ choices: [{ message: { content: 'It is 42.' } }] });
      expect(usageIn(req, received)).toMatchObject({ inputTokens: 2000, outputTokens: 40 });
      expect(ends).toBe(1);
    }
  });

  const failedChoices = {
    'an error as its finish reason': [{ index: 0, message: { role: 'assistant', content: 'It is' }, finish_reason: 'error' }],
    'an error of its own': [{ index: 0, message: { role: 'assistant', content: 'It is' }, finish_reason: null, error: { code: 502, message: 'overloaded' } }],
    'an error next to a whole answer': [{ index: 0, message: { role: 'assistant', content: 'It is 42.' }, finish_reason: 'stop' }, { index: 1, message: { role: 'assistant', content: 'It is' }, finish_reason: 'error' }],
  };
  it.each(Object.entries(failedChoices))('a chat answer in JSON with %s ends an open stream as a failure and is not charged', async (_name, choices) => {
    const failed = JSON.stringify({ id: 'c1', choices, ...chatUsage });
    /** Its last call returns the failed answer, or breaks off after the headers and gets it from the retry. */
    const failing = (breaks: boolean): Provider => {
      const { handleRequestStream, ...inner } = scripted([{ body: chatRound }, { body: failed, stream: false }]);
      let calls = 0;
      return {
        ...inner,
        handleRequestStream: async (req, callbacks) => {
          if (++calls === 1 || !breaks) return handleRequestStream!(req, callbacks);
          callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': SSE }, body: new Uint8Array(0) });
          throw new Error('upstream closed the connection');
        },
      };
    };
    for (const breaks of [false, true]) {
      for (const maxIterations of [5, 1]) {
        const { starts, returned, text, ends } = await run(failing(breaks), PATHS.chat, maxIterations);
        expect(starts.map(({ statusCode }) => statusCode)).toEqual([200]);
        expect(returned.statusCode).toBe(502);
        expect(text).toContain('The model call failed');
        expect(text).not.toContain('It is');
        // The count of the round before does not reach the buyer.
        expect(text).not.toMatch(/_tokens":[1-9]/);
        expect(ends).toBe(1);
      }
    }
  });

  /** `inner`, and the bodies of the requests it gets. */
  function recording(inner: Provider): { inner: Provider; requests: Record<string, unknown>[] } {
    const requests: Record<string, unknown>[] = [];
    const record = (req: SerializedHttpRequest) => { requests.push(JSON.parse(decoder.decode(req.body)) as Record<string, unknown>); };
    return {
      requests,
      inner: {
        ...inner,
        handleRequest: (req) => { record(req); return inner.handleRequest(req); },
        handleRequestStream: (req, callbacks) => { record(req); return inner.handleRequestStream!(req, callbacks); },
      },
    };
  }

  /** A Responses stream that names its output only in the event that ends it, and the same result as JSON. */
  const RESPONSES_USAGE = { input_tokens: 1000, output_tokens: 20 };
  const endOnly = (status: string, output: unknown[]) => sse([[`response.${status}`, { type: `response.${status}`, response: { id: 'r1', status, output, usage: RESPONSES_USAGE } }]]);
  const resultJson = (status: string, output: unknown[]) => JSON.stringify({ id: 'r1', status, output, usage: RESPONSES_USAGE });
  const factsCall = { type: 'function_call', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' };

  it('a Responses request with a text as its input keeps that text after a tool round', async () => {
    const req = makeReq(PATHS.responses);
    req.body = encoder.encode(JSON.stringify({ model: 'test-model', stream: true, input: 'What is 2+2?' }));
    for (const isStream of [true, false]) {
      const { inner, requests } = recording(scripted(isStream ? [{ body: endOnly('completed', [factsCall]) }, { body: responsesAnswer }] : [{ body: resultJson('completed', [factsCall]) }, { body: jsonAnswerOf.responses }]));
      const provider = new AntAgentProvider(inner, agent);
      const returned = isStream ? await provider.handleRequestStream!(req, { onResponseStart: () => {}, onResponseChunk: () => {} }) : await provider.handleRequest(req);
      expect(decoder.decode(returned.body)).toContain('It is 42.');
      expect(requests).toHaveLength(2);
      expect(requests[0]!.input).toBe('What is 2+2?');
      expect(requests[1]!.input).toEqual([
        { role: 'user', content: 'What is 2+2?' },
        factsCall,
        { type: 'function_call_output', call_id: 'call_1', output: 'The answer is 42.' },
      ]);
    }
  });

  const lookup = vi.fn(() => 'It is 42.');
  const withLookup: AntAgentDefinition = { ...agent, tools: [{ name: 'lookup', description: 'Look something up', parameters: {}, execute: lookup }] };
  const lookupCall = { type: 'function_call', call_id: 'call_1', name: 'antseed_lookup', arguments: '{"word":"answer"}' };
  const CUT_CALLS = [
    ['is marked incomplete and cut off', 'incomplete', { ...lookupCall, status: 'incomplete', arguments: '{"word":"ans' }],
    ['is marked incomplete with whole arguments', 'incomplete', { ...lookupCall, status: 'incomplete' }],
    ['is still in progress', 'incomplete', { ...lookupCall, status: 'in_progress' }],
    ['is cut off without a mark', 'incomplete', { ...lookupCall, arguments: '{"word":' }],
    ['has no readable arguments in a completed answer', 'completed', { ...lookupCall, status: 'completed', arguments: '{word}' }],
  ] as const;

  it.each(CUT_CALLS)('a Responses call of the agent\'s tool that %s does not run, and the answer ends as the upstream ended it', async (_name, status, call) => {
    lookup.mockClear();
    const text = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is' }] };
    const said = sse([['response.created', { type: 'response.created', response: { id: 'r1', status: 'in_progress', output: [] } }], ['response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, delta: 'It is' }]]);
    const byItem = sse([['response.output_item.added', { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '', status: 'in_progress' } }], ['response.output_item.done', { type: 'response.output_item.done', output_index: 1, item: call }]]);
    for (const body of [said + endOnly(status, [text, call]), said + byItem + endOnly(status, [text, call])]) {
      for (const rounds of [0, 1]) {
        const specs = [...(rounds ? [responsesOf(lookupCall)] : []), body];
        for (const inner of [scripted(specs.map((each) => ({ body: each }))), returning(specs)]) {
          const { inner: recorded, requests } = recording(inner);
          const req = makeReq(PATHS.responses);
          const chunks: Uint8Array[] = [];
          let ends = 0;
          const returned = await new AntAgentProvider(recorded, withLookup).handleRequestStream!(req, { onResponseStart: () => {}, onResponseChunk: (chunk) => { chunks.push(chunk.data); if (chunk.done) ends += 1; } });
          const seen = decoder.decode(returned.body);
          expect(requests).toHaveLength(rounds + 1);
          expect(lookup).toHaveBeenCalledTimes(rounds);
          expect(seen).toContain('"delta":"It is"');
          expect(seen).not.toContain('antseed_');
          expect(seen.match(/^event: response\.(completed|incomplete)$/gm)).toEqual([`event: response.${status}`]);
          const last = JSON.parse(seen.trimEnd().split('\n').at(-1)!.slice('data: '.length)) as { response: unknown };
          expect(last.response).toMatchObject({ status, output: [text], usage: { input_tokens: 1000 * (rounds + 1), output_tokens: 20 * (rounds + 1) } });
          expect(cost(req.body, returned.body)).toBe(3300 * (rounds + 1));
          if (chunks.length > 0) expect(decoder.decode(Buffer.concat(chunks))).toBe(seen);
          expect(ends).toBe(chunks.length > 0 ? 1 : 0);
          lookup.mockClear();
        }
      }
    }
    // The buffered loop, which returns the answer as JSON.
    for (const rounds of [0, 1]) {
      const { inner, requests } = recording(scripted([...(rounds ? [{ body: resultJson('completed', [lookupCall]) }] : []), { body: resultJson(status, [text, call]) }]));
      const { body } = await new AntAgentProvider(inner, withLookup).handleRequest(makeReq(PATHS.responses));
      expect(requests).toHaveLength(rounds + 1);
      expect(lookup).toHaveBeenCalledTimes(rounds);
      expect(JSON.parse(decoder.decode(body))).toMatchObject({ id: 'r1', status, output: [text], usage: { input_tokens: 1000 * (rounds + 1), output_tokens: 20 * (rounds + 1) } });
    }
  });

  it.each(['completed', undefined])('a Responses call of the agent\'s tool with whole arguments runs (status: %s), and one cut off next to it is not asked about', async (status) => {
    const call = { ...lookupCall, ...(status ? { status } : {}) };
    const cut = { ...lookupCall, call_id: 'call_2', status: 'incomplete', arguments: '{"wo' };
    for (const output of [[call], [call, cut]]) {
      lookup.mockClear();
      const { inner, requests } = recording(scripted([{ body: endOnly('incomplete', output) }, { body: responsesAnswer }]));
      const returned = await new AntAgentProvider(inner, withLookup).handleRequestStream!(makeReq(PATHS.responses), { onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(lookup.mock.calls).toEqual([[{ word: 'answer' }]]);
      expect(decoder.decode(returned.body)).toContain('It is 42.');
      // Every call in the next request has its result.
      expect((requests[1]!.input as unknown[]).slice(1)).toEqual([call, { type: 'function_call_output', call_id: 'call_1', output: 'It is 42.' }]);
    }
  });

  it('a call of the buyer\'s tool that is cut off still ends the loop', async () => {
    lookup.mockClear();
    const { inner, requests } = recording(scripted([{ body: resultJson('incomplete', [lookupCall, { type: 'function_call', call_id: 'call_2', name: 'get_weather', status: 'incomplete', arguments: '{"ci' }]) }]));
    const { body } = await new AntAgentProvider(inner, withLookup).handleRequest(makeReq(PATHS.responses));
    expect(requests).toHaveLength(1);
    expect(lookup).not.toHaveBeenCalled();
    expect(decoder.decode(body)).toContain('get_weather');
  });

  // Messages: a block is its opening, its text or arguments, and unless it is cut off there, its end.
  type Block = { text: string } | { id?: string; name: string; json?: string; isOpen?: boolean };
  const messagesStream = (blocks: Block[], stop_reason: string | null, input_tokens = 1500) => sse([
    ['message_start', { type: 'message_start', message: { id: 'm2', type: 'message', role: 'assistant', content: [], usage: { input_tokens, output_tokens: 1 } } }],
    ...blocks.flatMap((block, index): [string, unknown][] => {
      const isText = 'text' in block;
      const content_block = isText ? { type: 'text', text: '' } : { type: 'tool_use', id: block.id ?? 'tu_1', name: block.name, input: {} };
      const delta = isText ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: block.json };
      return [
        ['content_block_start', { type: 'content_block_start', index, content_block }],
        ...(isText || block.json !== undefined ? [['content_block_delta', { type: 'content_block_delta', index, delta }] satisfies [string, unknown]] : []),
        ...(isText || !block.isOpen ? [['content_block_stop', { type: 'content_block_stop', index }] satisfies [string, unknown]] : []),
      ];
    }),
    ...(stop_reason === null ? [] : [['message_delta', { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } }], ['message_stop', { type: 'message_stop' }]] satisfies [string, unknown][]),
  ]);
  const eventsIn = (text: string) => [...text.matchAll(/^data: (\{.*)$/gm)].map(([, json]) => JSON.parse(json!) as { type: string; index?: number; delta?: Record<string, unknown>; content_block?: Record<string, unknown> });
  const whole = { name: 'antseed_lookup', json: '{"word":"answer"}' };

  /** What the agent answers when its last call streams `last`, after `rounds` tool rounds, by a provider that sends its events and by one that only returns them. `isForced` if no round may follow it. */
  async function lastAnswers(path: string, round: string, last: string, isForced = false, fields: Record<string, unknown> = {}) {
    return Promise.all([0, 1].flatMap((rounds) => [scripted, returning].map(async (provide) => {
      const bodies = [...(rounds ? [round] : []), last];
      const { inner, requests } = recording(provide === scripted ? scripted(bodies.map((body) => ({ body }))) : returning(bodies));
      const req = makeReq(path);
      req.body = encoder.encode(JSON.stringify({ ...JSON.parse(decoder.decode(req.body)) as Record<string, unknown>, ...fields }));
      const chunks: Uint8Array[] = [];
      let ends = 0;
      const returned = await new AntAgentProvider(inner, withLookup, isForced ? { maxIterations: rounds } : {}).handleRequestStream!(req, { onResponseStart: () => {}, onResponseChunk: (chunk) => { chunks.push(chunk.data); if (chunk.done) ends += 1; } });
      const text = decoder.decode(returned.body);
      if (provide === scripted) expect(decoder.decode(Buffer.concat(chunks))).toBe(text);
      expect(ends).toBe(provide === scripted ? 1 : 0);
      expect(requests).toHaveLength(rounds + 1);
      return { rounds, text, price: cost(req.body, returned.body) };
    })));
  }

  it.each([
    ['whose arguments break off', { ...whole, json: '{"word":"ans' }, 'max_tokens', 'max_tokens'],
    ['whose arguments and block break off', { ...whole, json: '{"word":"ans', isOpen: true }, 'max_tokens', 'max_tokens'],
    ['whose block does not end', { ...whole, isOpen: true }, 'max_tokens', 'max_tokens'],
    ['that breaks off before its arguments', { name: whole.name }, 'max_tokens', 'max_tokens'],
    ['that breaks off before its arguments, after an empty one', { ...whole, json: '' }, 'model_context_window_exceeded', 'model_context_window_exceeded'],
    ['whose arguments can\'t be read', { ...whole, json: '{word}' }, 'tool_use', 'end_turn'],
    ['whose arguments are no object', { ...whole, json: '"answer"' }, 'tool_use', 'end_turn'],
  ])('a Messages call of the agent\'s tool %s does not run, and the answer ends as the upstream ended it', async (_name, call, reason, shown) => {
    lookup.mockClear();
    const answers = await lastAnswers(PATHS.messages, messagesStream([whole], 'tool_use', 1000), messagesStream([{ text: 'It is' }, call], reason));
    // Only the calls of the two rounds before ran.
    expect(lookup).toHaveBeenCalledTimes(2);
    for (const { rounds, text, price } of answers) {
      expect(text).not.toContain('antseed_');
      expect(text).toContain('"text":"It is"');
      const events = eventsIn(text);
      expect(events.slice(-3).map(({ type }) => type)).toEqual(['content_block_stop', 'message_delta', 'message_stop']);
      expect(events.at(-2)!.delta).toMatchObject({ stop_reason: shown });
      expect(events.filter(({ type }) => type === 'message_start')).toHaveLength(1);
      expect(price).toBe(1500 * 3 + 20 * 15 + rounds * (1000 * 3 + 20 * 15));
    }
  });

  it('a Messages call of the agent\'s tool without arguments that says so runs, also at the token limit', async () => {
    for (const [isOpen, runs] of [[false, 1], [true, 0]] as const) {
      lookup.mockClear();
      const { inner, requests } = recording(scripted([{ body: messagesStream([{ text: 'It is' }, { name: whole.name, json: '{}', isOpen }], 'max_tokens') }, { body: messagesAnswer }]));
      const returned = await new AntAgentProvider(inner, withLookup).handleRequestStream!(makeReq(PATHS.messages), { onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(lookup).toHaveBeenCalledTimes(runs);
      expect(requests).toHaveLength(runs + 1);
      expect(decoder.decode(returned.body).includes('It is 42.')).toBe(runs === 1);
      // The request says no more of the call than the upstream did.
      if (runs) expect((requests[1]!.messages as { content: unknown[] }[]).at(-2)!.content.at(-1)).toEqual({ type: 'tool_use', id: 'tu_1', name: 'antseed_lookup', input: {} });
    }
  });

  it('a Messages stream that stops inside a call of the agent\'s tool ends without it', async () => {
    lookup.mockClear();
    const answers = await lastAnswers(PATHS.messages, messagesStream([whole], 'tool_use', 1000), messagesStream([{ text: 'It is' }, { ...whole, isOpen: true }], null));
    expect(lookup).toHaveBeenCalledTimes(2);
    for (const { text } of answers) {
      expect(text).not.toContain('antseed_');
      // Its report before it stopped comes last.
      expect(eventsIn(text).slice(-2).map(({ type }) => type)).toEqual(['content_block_stop', 'message_delta']);
    }
  });

  it('a Messages answer in JSON that is cut off in a call of the agent\'s tool does not run it', async () => {
    lookup.mockClear();
    const content = [{ type: 'text', text: 'It is' }, { type: 'tool_use', id: 'tu_1', name: 'antseed_lookup', input: {} }];
    const body = JSON.stringify({ type: 'message', role: 'assistant', content, stop_reason: 'max_tokens', usage: { input_tokens: 1500, output_tokens: 20 } });
    const { inner, requests } = recording(scripted([{ body }]));
    const returned = await new AntAgentProvider(inner, withLookup).handleRequest(makeReq(PATHS.messages));
    expect(requests).toHaveLength(1);
    expect(lookup).not.toHaveBeenCalled();
    expect(JSON.parse(decoder.decode(returned.body))).toMatchObject({ content: [content[0]], stop_reason: 'max_tokens' });
  });

  it.each([
    ['with arguments', whole.json, { word: 'answer' }],
    ['without any', undefined, {}],
    ['with an empty text for none', '', {}],
  ])('a whole Messages call of the agent\'s tool %s runs, and one cut off next to it is not asked about', async (_name, json, args) => {
    for (const cut of [[], [{ id: 'tu_2', name: whole.name, json: '{"wo', isOpen: true }], [{ id: 'tu_2', name: whole.name, json: '{"wo' }]]) {
      lookup.mockClear();
      const { inner, requests } = recording(scripted([{ body: messagesStream([{ name: whole.name, json }, ...cut], cut.length ? 'max_tokens' : 'tool_use') }, { body: messagesAnswer }]));
      const returned = await new AntAgentProvider(inner, withLookup).handleRequestStream!(makeReq(PATHS.messages), { onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(lookup.mock.calls).toEqual([[args]]);
      expect(decoder.decode(returned.body)).toContain('It is 42.');
      expect((requests[1]!.messages as unknown[]).slice(-2)).toEqual([
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'antseed_lookup', input: args }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'It is 42.', is_error: false }] },
      ]);
    }
  });

  it.each([false, true])('a Messages call of the buyer\'s tool that is cut off next to a whole one of the agent\'s reaches the buyer, and every call is billed (open block: %s)', async (isOpen) => {
    lookup.mockClear();
    const weather = { id: 'tu_2', name: 'get_weather', json: '{"ci', isOpen };
    const answers = await lastAnswers(PATHS.messages, messagesStream([whole], 'tool_use', 1000), messagesStream([{ text: 'Let me look.' }, whole, weather], 'max_tokens'));
    expect(lookup).toHaveBeenCalledTimes(2);
    for (const { rounds, text, price } of answers) {
      expect(text).not.toContain('antseed_');
      const events = eventsIn(text);
      // Its block follows the text's: a client counts blocks by their index.
      expect(events.filter(({ type }) => type === 'content_block_start').map(({ index, content_block }) => [index, content_block!.name])).toEqual([[0, undefined], [1, 'get_weather']]);
      expect(events.find(({ delta }) => delta?.type === 'input_json_delta')).toMatchObject({ index: 1, delta: { partial_json: '{"ci' } });
      expect(events.at(-2)).toMatchObject({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } });
      expect(events.at(-1)!.type).toBe('message_stop');
      expect(price).toBe(1500 * 3 + 20 * 15 + rounds * (1000 * 3 + 20 * 15));
    }
  });

  it('a Responses item after a call of the agent\'s tool moves up in the answer the buyer gets', async () => {
    const weather = { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'get_weather', arguments: '{"city":"Paris"}' };
    const items = [lookupCall, weather];
    const last = sse([
      ...items.flatMap((item, output_index): [string, unknown][] => [
        ['response.output_item.added', { type: 'response.output_item.added', output_index, item: { ...item, arguments: '' } }],
        ['response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index, delta: item.arguments }],
        ['response.output_item.done', { type: 'response.output_item.done', output_index, item }],
      ]),
      ['response.completed', { type: 'response.completed', response: { id: 'r1', status: 'completed', output: items, usage: RESPONSES_USAGE } }],
    ]);
    for (const { rounds, text, price } of await lastAnswers(PATHS.responses, responsesOf(lookupCall), last)) {
      expect(text).not.toContain('antseed_');
      const events = eventsIn(text) as { type: string; output_index?: number; response?: { output: unknown[] } }[];
      const own = events.filter(({ output_index }) => output_index !== undefined);
      expect(own.map(({ type, output_index }) => [type, output_index])).toEqual([['response.output_item.added', 0], ['response.function_call_arguments.delta', 0], ['response.output_item.done', 0]]);
      expect(events.at(-1)).toMatchObject({ type: 'response.completed', response: { output: [weather] } });
      expect(price).toBe((rounds + 1) * 3300);
    }
  });

  it('a Responses call of the buyer\'s tool that is cut off next to a whole one of the agent\'s reaches the buyer, and every call is billed', async () => {
    lookup.mockClear();
    const weather = { type: 'function_call', call_id: 'call_2', name: 'get_weather', status: 'incomplete', arguments: '{"ci' };
    for (const { rounds, text, price } of await lastAnswers(PATHS.responses, responsesOf(lookupCall), endOnly('incomplete', [lookupCall, weather]))) {
      expect(text).not.toContain('antseed_');
      expect(eventsIn(text).at(-1)).toMatchObject({ type: 'response.incomplete', response: { status: 'incomplete', output: [weather] } });
      expect(price).toBe((rounds + 1) * 3300);
    }
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  // Chat: a call is its opening with the first part of its arguments, then the rest of them without a name.
  type ChatCall = { index: number; id: string; name: string; args: [string, ...string[]] };
  const chatCalls = (calls: ChatCall[], finish_reason: string, { prompt_tokens = 1500, text = 'It is' } = {}) => sse([
    [null, chatEvent({ delta: { role: 'assistant', content: text }, finish_reason: null })],
    ...calls.flatMap(({ index, id, name, args: [head, ...tail] }): [null, unknown][] => [
      [null, chatEvent({ delta: { tool_calls: [{ index, id, type: 'function', function: { name, arguments: head } }] }, finish_reason: null })],
      ...tail.map((part): [null, unknown] => [null, chatEvent({ delta: { tool_calls: [{ index, function: { arguments: part } }] }, finish_reason: null })]),
    ]),
    [null, chatEvent({ delta: {}, finish_reason })],
    [null, chatEvent(null, { usage: { prompt_tokens, completion_tokens: 20 } })],
    [null, '[DONE]'],
  ]);
  const wholeChat: ChatCall = { index: 0, id: 'call_1', name: 'antseed_lookup', args: ['', '{"word":', '"answer"}'] };
  const cutChat: ChatCall = { ...wholeChat, args: ['', '{"wo'] };
  type ChatChunk = { choices: { delta: { content?: string; tool_calls?: { index: number; id?: string; function: { name?: string; arguments: string } }[] }; finish_reason: string | null }[]; usage?: Record<string, number> };
  const chunksIn = (text: string) => [...text.matchAll(/^data: (\{.*)$/gm)].map(([, json]) => JSON.parse(json!) as ChatChunk);
  const chatRounds = (rounds: number) => rounds * (1000 * 3 + 20 * 15);

  it.each([
    ['cut off at the limit', cutChat, 'length', 'length'],
    ['cut off before its arguments', { ...wholeChat, args: [''] } satisfies ChatCall, 'length', 'length'],
    ['with arguments that can\'t be read', { ...wholeChat, args: ['{word}'] } satisfies ChatCall, 'tool_calls', 'stop'],
    ['with arguments that can\'t be read, ended the older way', { ...wholeChat, args: ['{word}'] } satisfies ChatCall, 'function_call', 'stop'],
  ])('a chat stream that ends on a call of the agent\'s tool %s ends as the upstream ended it, without the call', async (_name, call, reason, shown) => {
    lookup.mockClear();
    const answers = await lastAnswers(PATHS.chat, chatCalls([wholeChat], 'tool_calls', { prompt_tokens: 1000, text: '' }), chatCalls([call], reason));
    expect(lookup).toHaveBeenCalledTimes(2);
    for (const { rounds, text, price } of answers) {
      expect(text).not.toMatch(/antseed_|tool_calls/);
      const choices = chunksIn(text).flatMap((chunk) => chunk.choices);
      expect(choices.map(({ delta }) => delta.content ?? '').join('')).toBe('It is');
      expect(choices.map(({ finish_reason }) => finish_reason).filter(Boolean)).toEqual([shown]);
      expect(chunksIn(text).at(-1)!.usage).toMatchObject({ prompt_tokens: 1500 + rounds * 1000, completion_tokens: 20 + rounds * 20 });
      expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
      expect(text.match(/\[DONE\]/g)).toHaveLength(1);
      expect(price).toBe(1500 * 3 + 20 * 15 + chatRounds(rounds));
    }
  });

  it.each([
    ['whole', ['{"city":', '"Paris"}'], 'tool_calls'],
    ['cut off', ['', '{"ci'], 'length'],
  ] as const)('a chat call of the buyer\'s tool that is %s and follows calls of the agent\'s reaches the buyer, and every call is billed', async (_name, args, reason) => {
    lookup.mockClear();
    const weather = (index: number): ChatCall => ({ index, id: 'call_9', name: 'get_weather', args: [...args] });
    for (const [calls, at] of [
      [[wholeChat, weather(1)], 0],
      [[wholeChat, { ...wholeChat, index: 1, id: 'call_2' }, weather(2)], 0],
      [[weather(0), { ...wholeChat, index: 1 }], 0],
      [[{ ...wholeChat, index: 1 }, weather(0)], 0],
    ] as const) {
      for (const { rounds, text, price } of await lastAnswers(PATHS.chat, chatCalls([wholeChat], 'tool_calls', { prompt_tokens: 1000, text: '' }), chatCalls([...calls], reason))) {
        expect(text).not.toContain('antseed_');
        const choices = chunksIn(text).flatMap((chunk) => chunk.choices);
        const parts = choices.flatMap(({ delta }) => delta.tool_calls ?? []);
        expect(parts.map(({ index }) => index)).toEqual([at, at]);
        expect(parts[0]).toMatchObject({ id: 'call_9', function: { name: 'get_weather' } });
        expect(parts.map((part) => part.function.arguments).join('')).toBe(args.join(''));
        expect(choices.map(({ delta }) => delta.content ?? '').join('')).toBe('It is');
        expect(choices.map(({ finish_reason }) => finish_reason).filter(Boolean)).toEqual([reason]);
        expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
        expect(price).toBe(1500 * 3 + 20 * 15 + chatRounds(rounds));
      }
    }
    // Only the two rounds before each of the four answers ran a tool.
    expect(lookup).toHaveBeenCalledTimes(8);
  });

  it('a chat stream keeps the text, the finish and the [DONE] that share an event with a call of the agent\'s tool', async () => {
    const calls = [{ index: 0, id: 'call_1', type: 'function', function: { name: 'antseed_lookup', arguments: '{}' } }, { index: 1, id: 'call_9', type: 'function', function: { name: 'get_weather', arguments: '{}' } }];
    const event = JSON.stringify(chatEvent({ delta: { role: 'assistant', content: 'It is', tool_calls: calls }, finish_reason: 'tool_calls' }, { usage: { prompt_tokens: 1500, completion_tokens: 20 } }));
    for (const last of [`data: ${event}\ndata: [DONE]\n\n`, `data: ${event}\n\ndata: [DONE]\n\n`]) {
      for (const { rounds, text, price } of await lastAnswers(PATHS.chat, chatCalls([wholeChat], 'tool_calls', { prompt_tokens: 1000, text: '' }), last)) {
        expect(text).not.toContain('antseed_');
        expect(chunksIn(text).filter(({ choices }) => choices[0]?.delta.content === 'It is')).toMatchObject([{ choices: [{ finish_reason: 'tool_calls', delta: { tool_calls: [{ ...calls[1], index: 0 }] } }] }]);
        expect(text.match(/\[DONE\]/g)).toHaveLength(1);
        expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
        expect(price).toBe(1500 * 3 + 20 * 15 + chatRounds(rounds));
      }
    }
  });

  it('a chat stream without usage that calls both tools costs what the same answer in JSON does', async () => {
    const withoutUsage = (text: string) => text.split(/(?<=\n\n)/).filter((event) => !event.includes('"usage"')).join('');
    const weather: ChatCall = { index: 1, id: 'call_9', name: 'get_weather', args: ['{"city":"Paris"}'] };
    const round = chatCalls([wholeChat], 'tool_calls', { prompt_tokens: 1000, text: '' });
    const req = makeReq(PATHS.chat);
    const tool_calls = [wholeChat, weather].map(({ id, name, args }) => ({ id, type: 'function', function: { name, arguments: args.join('') } }));
    const json = JSON.stringify({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'It is', tool_calls }, finish_reason: 'tool_calls' }] });
    const buffered = await new AntAgentProvider(scripted([{ body: jsonOf({ role: 'assistant', content: null, tool_calls: tool_calls.slice(0, 1) }, 'tool_calls') }, { body: json }]), withLookup).handleRequest(req);
    const expected = usageIn(req, buffered.body);
    for (const { rounds, text } of await lastAnswers(PATHS.chat, round, withoutUsage(chatCalls([wholeChat, weather], 'tool_calls')))) {
      if (rounds === 1) expect(usageIn(req, encoder.encode(text))).toEqual(expected);
    }
  });

  it('a whole chat call of the agent\'s tool runs, and one cut off next to it is not asked about', async () => {
    for (const isStream of [true, false]) {
      lookup.mockClear();
      const body = isStream ? chatCalls([wholeChat, { ...cutChat, index: 1, id: 'call_2' }], 'length') : jsonOf({ role: 'assistant', content: 'It is', tool_calls: [wholeChat, { ...cutChat, id: 'call_2' }].map(({ id, name, args }) => ({ id, type: 'function', function: { name, arguments: args.join('') } })) }, 'length');
      const { inner, requests } = recording(scripted([{ body }, { body: isStream ? chatAnswer : jsonAnswerOf.chat }]));
      const provider = new AntAgentProvider(inner, withLookup);
      const returned = isStream ? await provider.handleRequestStream!(makeReq(PATHS.chat), { onResponseStart: () => {}, onResponseChunk: () => {} }) : await provider.handleRequest(makeReq(PATHS.chat));
      expect(lookup.mock.calls).toEqual([[{ word: 'answer' }]]);
      expect(decoder.decode(returned.body)).toContain('It is 42.');
      expect((requests[1]!.messages as unknown[]).slice(-2)).toEqual([
        { role: 'assistant', content: 'It is', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'antseed_lookup', arguments: '{"word":"answer"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'It is 42.' },
      ]);
    }
  });

  it.each([
    ['cut off', { ...whole, json: '{' }, 'max_tokens'],
    ['with arguments that can\'t be read', { ...whole, json: '{word}' }, 'tool_use'],
  ])('a Messages answer that is only a call of the agent\'s tool %s costs its own call, also after a larger round', async (_name, call, reason) => {
    const usage = (input_tokens: number, more: Record<string, number> = {}) => (text: string) => text.replace('"usage":{"input_tokens":1500,', `"usage":${JSON.stringify({ input_tokens, ...more }).slice(0, -1)},`);
    const round = usage(3000)(messagesStream([whole], 'tool_use'));
    const last = messagesStream([call], reason);
    for (const [own, expected] of [
      [usage(500), { freshInputTokens: 500, cachedInputTokens: 0 }],
      [usage(100, { cache_creation_input_tokens: 150, cache_read_input_tokens: 250 }), { freshInputTokens: 250, cachedInputTokens: 250 }],
    ] as const) {
      for (const { text } of await lastAnswers(PATHS.messages, round, own(last))) {
        expect(usageIn(makeReq(PATHS.messages), encoder.encode(text))).toEqual({ inputTokens: 500, outputTokens: 20, ...expected });
        if (expected.cachedInputTokens) expect(eventsIn(text).findLast(({ type }) => type === 'message_delta')).toMatchObject({ usage: { input_tokens: 100, cache_creation_input_tokens: 150, cache_read_input_tokens: 250, output_tokens: 20 } });
        expect(text).not.toContain('antseed_');
      }
    }
  });

  // The last call ends on a cut-off call of the agent's tool. Whether the buyer gets anything else of it decides the price.
  const cutTool = { ...whole, json: '{"wo', isOpen: true };
  const cutItem = { ...lookupCall, status: 'incomplete', arguments: '{"wo' };
  const jsonCut = { id: 'call_1', type: 'function', function: { name: 'antseed_lookup', arguments: '{"wo' } };
  const messagesCut = (before: [string, unknown][]) => {
    const text = messagesStream([cutTool], 'max_tokens').replaceAll('"index":0', '"index":1');
    return text.replace(/(?=event: content_block_start)/, () => sse(before));
  };
  const block = (content_block: unknown, delta?: unknown): [string, unknown][] => [
    ['content_block_start', { type: 'content_block_start', index: 0, content_block }],
    ...(delta ? [['content_block_delta', { type: 'content_block_delta', index: 0, delta }] satisfies [string, unknown]] : []),
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ];
  const messagesJson = (content: unknown[], stop_reason: string, input_tokens = 1500) => JSON.stringify({ type: 'message', role: 'assistant', content, stop_reason, usage: { input_tokens, output_tokens: 20 } });
  const chatCut = (delta: Record<string, unknown>) => sse([[null, chatEvent({ delta: { role: 'assistant', ...delta }, finish_reason: null })], ...chatCalls([cutChat], 'length', { text: '' }).split('\n\n').filter((event) => event !== '').map((event): [null, string] => [null, event.slice('data: '.length)])]);
  const chatJson = (message: Record<string, unknown>, finish_reason: string, prompt_tokens = 1500) => JSON.stringify({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason }], usage: { prompt_tokens, completion_tokens: 20 } });
  const responsesCut = (item: unknown, status = 'incomplete', input_tokens = 1500) => ({ id: 'r1', status, output: item === undefined ? [cutItem] : [item, cutItem], usage: { input_tokens, output_tokens: 20 } });
  const responsesStream = (item: unknown, delta?: [string, unknown]) => sse([...(delta ? [delta] : []), ['response.incomplete', { type: 'response.incomplete', response: responsesCut(item) }]]);
  const bufferedRounds = {
    messages: messagesJson([{ type: 'tool_use', id: 'tu_1', name: 'antseed_lookup', input: { word: 'answer' } }], 'tool_use', 1000),
    chat: chatJson({ content: null, tool_calls: [{ ...jsonCut, function: { name: 'antseed_lookup', arguments: '{"word":"answer"}' } }] }, 'tool_calls', 1000),
    responses: resultJson('completed', [lookupCall]),
  };
  const streamedRounds = { messages: () => messagesStream([whole], 'tool_use', 1000), chat: () => chatCalls([wholeChat], 'tool_calls', { prompt_tokens: 1000, text: '' }), responses: () => responsesOf(lookupCall) };
  const message = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  const reasoning = (summary: unknown[]) => ({ type: 'reasoning', id: 'rs_1', summary, encrypted_content: 'b64' });

  const chatBoth = (extra: Record<string, unknown>): [string, string] => [chatCut(extra), chatJson({ content: null, ...extra, tool_calls: [jsonCut] }, 'length')];
  /** A Responses stream that tells `fields` only in an event of their own, and the JSON answer with `item`. */
  const responsesBoth = (type: string, fields: Record<string, unknown>, item?: unknown): [string, string] => [responsesStream(undefined, [type, { type, output_index: 1, ...fields }]), JSON.stringify(responsesCut(item))];
  const audio = { id: 'audio_1', data: 'QUJDRA==', expires_at: 123456 };
  /** A chat stream of `deltas` that ends for `reason`, after the agent's cut-off call unless it is `alone`. */
  const chatOf = (deltas: Record<string, unknown>[], { reason = 'length', isAlone = false } = {}) => sse([
    ...[...deltas, ...(isAlone ? [] : [{ tool_calls: [{ index: 0, ...jsonCut }] }])].map((delta): [null, unknown] => [null, chatEvent({ delta, finish_reason: null })]),
    [null, chatEvent({ delta: {}, finish_reason: reason })], [null, chatEvent(null, { usage: { prompt_tokens: 1500, completion_tokens: 20 } })], [null, '[DONE]'],
  ]);
  const agentsOlder = { name: 'antseed_lookup', arguments: '{}' };
  const SEALED = '__ENCRYPTED_REASONING__QUJDRA==';
  /** Reasoning that arrives in `parts`, and in one piece in JSON. */
  const reasoningIn = (parts: string[], more: Record<string, unknown> = {}): [string, string] => [chatOf(parts.map((reasoning) => ({ reasoning, ...more }))), chatJson({ content: null, reasoning: parts.join(''), ...more, tool_calls: [jsonCut] }, 'length')];
  /** A Responses call that opens without a name, which only the event with its arguments tells. */
  const namedLate = (name: string): [string, string] => [sse([
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...cutItem, id: 'fc_1', arguments: '' } }],
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_2', call_id: 'call_2', arguments: '' } }],
    ['response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: 'fc_2', output_index: 1, name, arguments: '{}' }],
    ['response.incomplete', { type: 'response.incomplete', response: responsesCut(undefined) }],
  ]), JSON.stringify(responsesCut({ type: 'function_call', id: 'fc_2', call_id: 'call_2', status: 'incomplete', name, arguments: '{}' }))];
  const cite = (url: string) => ({ type: 'url_citation', url_citation: { url, title: '', start_index: 0, end_index: 2 } });
  const cited = (url: string) => ({ ...message(''), content: [{ type: 'output_text', text: '', annotations: [{ type: 'url_citation', url, title: '' }] }] });
  const wholeText = (output_text: string): [string, string] => [sse([['response.incomplete', { type: 'response.incomplete', response: { ...responsesCut(undefined), output_text } }]]), JSON.stringify({ ...responsesCut(undefined), output_text })];

  it.each<[name: string, format: keyof typeof bufferedRounds, isShown: boolean, stream: string, json: string, seen?: string]>([
    ['Messages, text', 'messages', true, messagesCut(block({ type: 'text', text: '' }, { type: 'text_delta', text: 'It is' })), messagesJson([{ type: 'text', text: 'It is' }, { type: 'tool_use', id: 'tu_1', name: 'antseed_lookup', input: {} }], 'max_tokens')],
    ['Messages, thinking', 'messages', true, messagesCut(block({ type: 'thinking', thinking: '', signature: '' }, { type: 'thinking_delta', thinking: 'Let me see' })), messagesJson([{ type: 'thinking', thinking: 'Let me see', signature: 'b64' }, { type: 'tool_use', id: 'tu_1', name: 'antseed_lookup', input: {} }], 'max_tokens')],
    ['Messages, a result of the upstream\'s own tool', 'messages', true, messagesCut(block({ type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [{ type: 'web_search_result', url: 'https://example.com', title: 'Example' }] })), messagesJson([{ type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} }, { type: 'tool_use', id: 'tu_1', name: 'antseed_lookup', input: {} }], 'max_tokens')],
    ['Messages, nothing', 'messages', false, messagesStream([cutTool], 'max_tokens'), messagesJson([{ type: 'tool_use', id: 'tu_1', name: 'antseed_lookup', input: {} }], 'max_tokens')],
    ['Messages, blank text', 'messages', false, messagesCut(block({ type: 'text', text: '' }, { type: 'text_delta', text: '\n\n' })), messagesJson([{ type: 'text', text: '\n\n' }, { type: 'tool_use', id: 'tu_1', name: 'antseed_lookup', input: {} }], 'max_tokens')],
    ['Messages, thinking that is not shown', 'messages', false, messagesCut(block({ type: 'thinking', thinking: '', signature: '' }, { type: 'signature_delta', signature: 'b64' })), messagesJson([{ type: 'redacted_thinking', data: 'b64' }, { type: 'tool_use', id: 'tu_1', name: 'antseed_lookup', input: {} }], 'max_tokens')],
    ['chat, text', 'chat', true, chatCut({ content: 'It is' }), chatJson({ content: 'It is', tool_calls: [jsonCut] }, 'length')],
    ['chat, reasoning', 'chat', true, chatCut({ content: null, reasoning_content: 'Let me see' }), chatJson({ content: null, reasoning: 'Let me see', tool_calls: [jsonCut] }, 'length')],
    ['chat, a refusal', 'chat', true, chatCut({ refusal: 'I can\'t' }), chatJson({ content: null, refusal: 'I can\'t', tool_calls: [jsonCut] }, 'length')],
    ['chat, nothing', 'chat', false, chatCut({ content: null }), chatJson({ content: null, refusal: null, annotations: [], tool_calls: [jsonCut] }, 'length')],
    ['chat, blank text', 'chat', false, chatCut({ content: '\n' }), chatJson({ content: '\n', tool_calls: [jsonCut] }, 'length')],
    ['chat, reasoning that is not shown', 'chat', false, chatCut({ reasoning_details: [{ type: 'reasoning.encrypted', data: 'b64' }] }), chatJson({ content: '', reasoning_details: [{ type: 'reasoning.encrypted', data: 'b64' }], tool_calls: [jsonCut] }, 'length')],
    ['chat, a call of the buyer\'s in the older field', 'chat', true, ...chatBoth({ function_call: { name: 'buyer_weather', arguments: '{}' } }), 'buyer_weather'],
    ['chat, audio with an empty transcript', 'chat', true, ...chatBoth({ audio: { ...audio, transcript: '' } }), audio.data],
    ['chat, audio without a transcript', 'chat', true, ...chatBoth({ audio }), audio.data],
    ['chat, a call of the agent\'s in the older field', 'chat', false, ...chatBoth({ function_call: { name: 'antseed_lookup', arguments: '{}' } })],
    ['chat, a call without a name in the older field', 'chat', false, ...chatBoth({ function_call: { name: '', arguments: '{}' } })],
    ['chat, audio without data', 'chat', false, ...chatBoth({ audio: { ...audio, data: '', transcript: '' } })],
    ['chat, a call with a blank name in the older field', 'chat', false, ...chatBoth({ function_call: { name: '   ', arguments: '{}' } })],
    ['chat, a call with a blank name', 'chat', false, chatOf([{ tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: '  ', arguments: '{}' } }] }]), chatJson({ content: null, tool_calls: [jsonCut, { id: 'call_2', type: 'function', function: { name: '  ', arguments: '{}' } }] }, 'length')],
    ['chat, only a call of the agent\'s in the older field', 'chat', false, chatOf([{ function_call: agentsOlder }], { isAlone: true, reason: 'function_call' }), chatJson({ content: null, function_call: agentsOlder }, 'function_call')],
    ['chat, the same in parts, cut off', 'chat', false, chatOf([{ function_call: { name: 'antseed_lookup' } }, { function_call: { arguments: '{"wo' } }], { isAlone: true }), chatJson({ content: null, function_call: { ...agentsOlder, arguments: '{"wo' } }, 'content_filter')],
    ['chat, a call that is named after its opening', 'chat', false, chatOf([{ tool_calls: [{ index: 0, id: 'call_1' }] }, { tool_calls: [{ index: 0, function: { name: 'antseed_lookup', arguments: '{"wo' } }] }], { isAlone: true }), chatJson({ content: null, tool_calls: [jsonCut] }, 'length')],
    ['chat, no call at all', 'chat', true, chatOf([{ content: '' }], { isAlone: true }), chatJson({ content: '' }, 'length')],
    ['chat, only a call without a name', 'chat', true, chatOf([{ function_call: { name: ' ', arguments: '' } }], { isAlone: true }), chatJson({ content: null, function_call: { name: ' ', arguments: '' } }, 'length')],
    ['chat, sealed reasoning by its mark', 'chat', false, ...chatBoth({ reasoning_encrypted: true, reasoning_content: 'QUJDRA==' })],
    ['chat, sealed reasoning by its prefix', 'chat', false, ...reasoningIn([SEALED])],
    ['chat, sealed reasoning with a prefix in two parts', 'chat', false, ...reasoningIn(['__ENCRYPTED_', 'REASONING__QUJDRA=='])],
    ['chat, sealed reasoning that goes on without a mark', 'chat', false, chatOf([{ reasoning: '', reasoning_encrypted: true }, { reasoning: 'QUJDRA==' }, { reasoning_content: 'QUJD' }]), chatJson({ content: null, reasoning: SEALED, tool_calls: [jsonCut] }, 'length')],
    ['chat, reasoning before a sealed part', 'chat', true, ...reasoningIn(['Let me see', SEALED, 'QUJD']), 'Let me see'],
    ['chat, reasoning that only begins like a sealed part', 'chat', true, ...reasoningIn(['__ENC']), '__ENC'],
    ['chat, text next to sealed reasoning', 'chat', true, ...chatBoth({ content: 'It is', reasoning: SEALED }), 'It is'],
    ['chat, reasoning in another choice than the sealed one', 'chat', true, sse([[null, { id: 'c1', choices: [{ index: 0, delta: { reasoning: SEALED } }, { index: 1, delta: { reasoning: 'Let me see' }, finish_reason: 'stop' }] }]]) + chatOf([]), JSON.stringify({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: null, reasoning: SEALED, tool_calls: [jsonCut] }, finish_reason: 'length' }, { index: 1, message: { role: 'assistant', content: null, reasoning: 'Let me see' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1500, completion_tokens: 20 } }), 'Let me see'],
    ['chat, a citation', 'chat', true, ...chatBoth({ annotations: [cite('https://example.com')] }), 'https://example.com'],
    ['chat, a citation of nothing', 'chat', false, ...chatBoth({ annotations: [cite(' ')] })],
    ['Responses, a call of the buyer\'s that is named with its arguments', 'responses', true, ...namedLate('buyer_weather'), 'buyer_weather'],
    ['Responses, a call of the agent\'s that is named with its arguments', 'responses', false, ...namedLate('antseed_lookup')],
    ['Responses, a call that is given a blank name', 'responses', false, ...namedLate('  ')],
    ['Responses, a custom call with a blank name', 'responses', false, ...responsesBoth('response.output_item.done', { item: { type: 'custom_tool_call', id: 'ct_1', call_id: 'call_2', name: ' ', input: 'x' } }, { type: 'custom_tool_call', id: 'ct_1', call_id: 'call_2', name: ' ', input: 'x' })],
    ['Responses, a part of an image', 'responses', true, ...responsesBoth('response.image_generation_call.partial_image', { item_id: 'ig_1', partial_image_index: 0, partial_image_b64: 'QUJDRA==' }, { type: 'image_generation_call', id: 'ig_1', result: 'QUJDRA==' }), 'QUJDRA=='],
    ['Responses, a part of an image without data', 'responses', false, ...responsesBoth('response.image_generation_call.partial_image', { item_id: 'ig_1', partial_image_index: 0, partial_image_b64: '' })],
    ['Responses, code that only its done event tells', 'responses', true, ...responsesBoth('response.code_interpreter_call_code.done', { item_id: 'ci_1', code: 'print(42)' }, { type: 'code_interpreter_call', id: 'ci_1', code: 'print(42)' }), 'print(42)'],
    ['Responses, blank code', 'responses', false, ...responsesBoth('response.code_interpreter_call_code.done', { item_id: 'ci_1', code: '\n' })],
    ['Responses, a citation', 'responses', true, ...responsesBoth('response.output_text.annotation.added', { annotation: { type: 'url_citation', url: 'https://example.com', title: '' } }, cited('https://example.com')), 'https://example.com'],
    ['Responses, a citation of nothing', 'responses', false, ...responsesBoth('response.output_text.annotation.added', { annotation: { type: 'url_citation', url: '', title: '' } }, cited(''))],
    ['Responses, the whole text next to the output', 'responses', true, ...wholeText('visible'), 'visible'],
    ['Responses, a blank text next to the output', 'responses', false, ...wholeText('\n')],
    ['Messages, a citation', 'messages', true, messagesCut(block({ type: 'text', text: '', citations: [] }, { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://example.com' } })), messagesJson([{ type: 'text', text: '', citations: [{ type: 'web_search_result_location', url: 'https://example.com' }] }, { type: 'tool_use', id: 'tu_1', name: 'antseed_lookup', input: {} }], 'max_tokens'), 'https://example.com'],
    ['Messages, a call with a blank name', 'messages', false, messagesStream([{ id: 'tu_2', name: ' ', json: '{}' }, cutTool], 'max_tokens'), messagesJson([{ type: 'tool_use', id: 'tu_2', name: ' ', input: {} }, { type: 'tool_use', id: 'tu_1', name: 'antseed_lookup', input: {} }], 'max_tokens')],
    ['Responses, text', 'responses', true, responsesStream(message('It is')), JSON.stringify(responsesCut(message('It is')))],
    ['Responses, text that the end does not list', 'responses', true, responsesStream(undefined, ['response.output_text.delta', { type: 'response.output_text.delta', output_index: 1, delta: 'It is' }]), JSON.stringify(responsesCut(message('It is')))],
    ['Responses, reasoning', 'responses', true, responsesStream(reasoning([{ type: 'summary_text', text: 'Let me see' }])), JSON.stringify(responsesCut(reasoning([{ type: 'summary_text', text: 'Let me see' }])))],
    ['Responses, a call of the upstream\'s own tool', 'responses', true, responsesStream({ type: 'web_search_call', id: 'ws_1', status: 'completed' }), JSON.stringify(responsesCut({ type: 'web_search_call', id: 'ws_1', status: 'completed' }))],
    ['Responses, text that only its done event tells', 'responses', true, ...responsesBoth('response.output_text.done', { text: 'visible' }, message('visible')), 'visible'],
    ['Responses, a refusal that only its done event tells', 'responses', true, ...responsesBoth('response.refusal.done', { refusal: 'visible' }, { ...message(''), content: [{ type: 'refusal', refusal: 'visible' }] }), 'visible'],
    ['Responses, a reasoning summary that only its done event tells', 'responses', true, ...responsesBoth('response.reasoning_summary_text.done', { text: 'visible' }, reasoning([{ type: 'summary_text', text: 'visible' }])), 'visible'],
    ['Responses, a transcript that only its done event tells', 'responses', true, ...responsesBoth('response.audio_transcript.done', { transcript: 'visible' }, { ...message(''), content: [{ type: 'output_audio', data: 'b64', transcript: 'visible' }] }), 'visible'],
    ['Responses, audio with an empty transcript', 'responses', true, ...responsesBoth('response.content_part.done', { part: { type: 'output_audio', data: audio.data, transcript: '' } }, { ...message(''), content: [{ type: 'output_audio', data: audio.data, transcript: '' }] }), audio.data],
    ['Responses, the arguments of the agent\'s call', 'responses', false, ...responsesBoth('response.function_call_arguments.done', { output_index: 0, name: 'antseed_lookup', arguments: '{"wo' })],
    ['Responses, stray input of a custom call', 'responses', false, ...responsesBoth('response.custom_tool_call_input.done', { input: 'visible' })],
    ['Responses, a stray piece of input of a custom call', 'responses', false, ...responsesBoth('response.custom_tool_call_input.delta', { delta: 'visible' })],
    ['Responses, done events with nothing in them', 'responses', false, ...responsesBoth('response.output_text.done', { text: '' }, message(''))],
    ['Responses, an empty reasoning summary', 'responses', false, ...responsesBoth('response.reasoning_summary_text.done', { text: '\n' }, reasoning([{ type: 'summary_text', text: '' }]))],
    ['Responses, nothing', 'responses', false, responsesStream(undefined, ['response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"wo' }]), JSON.stringify(responsesCut(undefined))],
    ['Responses, an empty message', 'responses', false, responsesStream(message('')), JSON.stringify(responsesCut(message('')))],
    ['Responses, reasoning that is not shown', 'responses', false, responsesStream(reasoning([])), JSON.stringify(responsesCut(reasoning([])))],
  ])('an answer that ends on a cut-off call of the agent\'s tool costs every call if the buyer gets anything else of it (%s)', async (_name, format, isShown, stream, json, seen = '') => {
    lookup.mockClear();
    const path = PATHS[format];
    const priceOf = (rounds: number) => 1500 * 3 + 20 * 15 + (isShown ? rounds * 3300 : 0);
    for (const { rounds, text, price } of await lastAnswers(path, streamedRounds[format](), stream)) {
      expect(text).not.toContain('antseed_');
      expect(text).toContain(seen);
      expect(price).toBe(priceOf(rounds));
    }
    // The same answer in JSON: to a request that is not streamed, to one that is, and after a round that was streamed.
    for (const rounds of [0, 1]) {
      const last = { body: json, stream: false };
      const req = makeReq(path);
      const callbacks = { onResponseStart: () => {}, onResponseChunk: () => {} };
      const answers = [
        await new AntAgentProvider(scripted([...(rounds ? [{ body: bufferedRounds[format] }] : []), last]), withLookup).handleRequest(req),
        await new AntAgentProvider(scripted([...(rounds ? [{ body: bufferedRounds[format], stream: false }] : []), last]), withLookup).handleRequestStream!(req, callbacks),
        ...(rounds ? [await new AntAgentProvider(scripted([{ body: streamedRounds[format]() }, last]), withLookup).handleRequestStream!(req, callbacks)] : []),
      ];
      for (const { body } of answers) {
        expect(decoder.decode(body)).not.toContain('antseed_');
        expect(decoder.decode(body)).toContain(seen);
        expect(cost(req.body, body)).toBe(priceOf(rounds));
      }
    }
  });

  it('a chat answer that is left without a call that has a name did not end for one', async () => {
    const blank = { name: '   ', arguments: '{}' };
    for (const [stream, json] of [
      [chatOf([{ function_call: blank }], { reason: 'function_call' }), chatJson({ content: null, function_call: blank, tool_calls: [jsonCut] }, 'function_call')],
      [chatOf([{ function_call: agentsOlder }], { isAlone: true, reason: 'function_call' }), chatJson({ content: null, function_call: agentsOlder }, 'function_call')],
    ] as const) {
      const req = makeReq(PATHS.chat);
      const callbacks = { onResponseStart: () => {}, onResponseChunk: () => {} };
      const last = { body: json, stream: false };
      const texts = [
        ...(await lastAnswers(PATHS.chat, streamedRounds.chat(), stream)).map(({ text }) => text),
        ...(await Promise.all([
          new AntAgentProvider(scripted([last]), withLookup).handleRequest(req),
          new AntAgentProvider(scripted([last]), withLookup).handleRequestStream!(req, callbacks),
          new AntAgentProvider(scripted([{ body: streamedRounds.chat() }, last]), withLookup).handleRequestStream!(req, callbacks),
        ])).map(({ body }) => decoder.decode(body)),
      ];
      expect(texts).toHaveLength(7);
      for (const text of texts) {
        expect(text).toContain('"finish_reason":"stop"');
        expect(text).not.toMatch(/"finish_reason":"(function_call|tool_calls)"|antseed_/);
      }
    }
  });

  /** A chat stream of tool call `parts` that ends to call them: a chunk for each, with the parts of the first choice, the second and so on. */
  const callParts = (parts: Record<string, unknown>[][]) => sse([
    ...parts.map((choices): [null, unknown] => [null, { id: 'c1', choices: choices.map((part, index) => ({ index, delta: { tool_calls: [part] }, finish_reason: null })) }]),
    [null, { id: 'c1', choices: Array.from({ length: Math.max(...parts.map(({ length }) => length)) }, (_, index) => ({ index, delta: {}, finish_reason: 'tool_calls' })) }],
    [null, chatEvent(null, { usage: { prompt_tokens: 1500, completion_tokens: 20 } })], [null, '[DONE]'],
  ]);
  const callPart = (index: number, id: string, name: string, args: string) => ({ index, id, type: 'function', function: { name, arguments: args } });

  it.each<[string, Record<string, unknown>[][]]>([
    ['in another choice', [[callPart(0, 'a', 'antseed_lookup', '{}'), callPart(0, 'b', 'buyer_weather', '{}')]]],
    ['in another choice, next to one of the agent\'s in parts', [[callPart(0, 'a', 'antseed_lookup', '{"word":'), callPart(0, 'b', 'buyer_weather', '{}')], [{ index: 0, id: 'a', function: { arguments: '"answer"}' } }]]],
    ['before one of the agent\'s with the same index', [[callPart(0, 'b', 'buyer_weather', '{}')], [callPart(0, 'a', 'antseed_lookup', '{}')]]],
    ['before one of the agent\'s with the same index, in parts', [[callPart(0, 'b', 'buyer_weather', '{}')], [callPart(0, 'a', 'antseed_lookup', '{"word":')], [{ index: 0, id: 'a', function: { arguments: '"answer"}' } }]]],
    ['after one of the agent\'s with the same index and id', [[callPart(0, 'a', 'antseed_lookup', '')], [callPart(0, 'a', 'buyer_weather', '{"word":"Paris"}')]]],
    ['before one of the agent\'s with the same index and id', [[callPart(0, 'a', 'buyer_weather', '')], [callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')]]],
    ['that opens with a blank name', [[callPart(0, 'a', 'antseed_lookup', '{}')], [callPart(1, 'b', ' ', '')], [callPart(1, 'b', 'buyer_weather', '{}')]]],
  ])('a chat stream with a call of the buyer\'s tool %s runs no tool of the agent\'s', async (_name, parts) => {
    lookup.mockClear();
    for (const { rounds, text, price } of await lastAnswers(PATHS.chat, streamedRounds.chat(), callParts(parts))) {
      expect(text).toContain('buyer_weather');
      expect(text).toContain('"finish_reason":"tool_calls"');
      expect(text).not.toContain('antseed_');
      expect(price).toBe(4800 + rounds * 3300);
    }
    // Only the calls of the two rounds before ran.
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('a JSON chat answer with a call of the buyer\'s tool in another choice runs no tool of the agent\'s', async () => {
    const choice = (index: number, name: string) => ({ index, message: { role: 'assistant', content: null, tool_calls: [{ id: `call_${index}`, type: 'function', function: { name, arguments: '{}' } }] }, finish_reason: 'tool_calls' });
    const last = { body: JSON.stringify({ id: 'c1', choices: [choice(0, 'antseed_lookup'), choice(1, 'buyer_weather')], usage: { prompt_tokens: 1500, completion_tokens: 20 } }), stream: false };
    const req = makeReq(PATHS.chat);
    const callbacks = { onResponseStart: () => {}, onResponseChunk: () => {} };
    lookup.mockClear();
    for (const { body } of [
      await new AntAgentProvider(scripted([last]), withLookup).handleRequest(req),
      await new AntAgentProvider(scripted([last]), withLookup).handleRequestStream!(req, callbacks),
    ]) {
      expect(decoder.decode(body)).toContain('buyer_weather');
      expect(decoder.decode(body)).not.toContain('antseed_');
      expect(cost(req.body, body)).toBe(4800);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('a chat call of the agent\'s tool that opens with a blank name runs once its id comes again with the name', async () => {
    for (const provide of [(bodies: string[]) => scripted(bodies.map((body) => ({ body }))), returning]) {
      lookup.mockClear();
      const provider = new AntAgentProvider(provide([callParts([[callPart(0, 'a', ' ', '')], [callPart(0, 'a', 'antseed_lookup', '{}')]]), chatAnswer]), withLookup);
      const { body } = await provider.handleRequestStream!(makeReq(PATHS.chat), { onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(lookup.mock.calls).toEqual([[{}]]);
      expect(decoder.decode(body)).toContain('It is 42.');
    }
  });

  it.each<[string, Record<string, unknown>[]]>([
    ['is named after its id', [{ index: 0, id: 'call_1' }, { index: 0, function: { name: 'antseed_lookup', arguments: '{"word":"answer"}' } }]],
    ['is named before its id', [{ index: 0, function: { name: 'antseed_lookup' } }, { index: 0, id: 'call_1', function: { arguments: '{"word":"answer"}' } }]],
    ['has its id in every part', [callPart(0, 'call_1', 'antseed_lookup', '{"word":'), { index: 0, id: 'call_1', function: { arguments: '"answer"}' } }]],
  ])('a chat call of the agent\'s tool that %s ends the loop, is hidden and costs only its own model call', async (_name, parts) => {
    lookup.mockClear();
    for (const { text, price } of await lastAnswers(PATHS.chat, streamedRounds.chat(), callParts(parts.map((part) => [part])))) {
      expect(text).not.toMatch(/antseed_|"answer|"finish_reason":"tool_calls"/);
      expect(text).toContain('"finish_reason":"stop"');
      expect(price).toBe(4800);
    }
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  /** The parts of tool calls that a chat stream has for the buyer. */
  /** A Responses stream with an event after its opening that reports `usage`. */
  const withProgress = (body: string, usage: unknown) => body.replace('event: response.output_item.done', `${sse([['response.in_progress', { type: 'response.in_progress', response: { id: 'r1', status: 'in_progress', output: [], usage } }]])}event: response.output_item.done`);
  const callsIn = (text: string) => (eventsIn(text) as unknown as { choices: { delta?: { tool_calls?: { index: number; function: { arguments: string } }[] } }[] }[]).flatMap(({ choices }) => choices).flatMap(({ delta }) => delta?.tool_calls ?? []);

  it.each<[string, Record<string, unknown>[]]>([
    ['more arguments', [callPart(0, 'a', 'antseed_lookup', '{"wrapper":'), callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')]],
    ['more arguments and another name', [callPart(0, 'a', 'antseed_load_knowledge', '{"name":'), callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')]],
    ['another name', [callPart(0, 'a', 'antseed_load_knowledge', ''), callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')]],
    ['more arguments after another call', [callPart(0, 'a', 'antseed_lookup', '{"wrapper":'), callPart(0, 'b', 'antseed_lookup', '{}'), callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')]],
    ['more arguments, next to a whole call', [callPart(1, 'b', 'antseed_lookup', '{}'), callPart(0, 'a', 'antseed_lookup', '{"wrapper":'), callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')]],
    ['another name after a part without any', [callPart(0, 'a', 'antseed_load_knowledge', ''), { index: 0, id: 'a' }, callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')]],
    ['another name than a part without its id gave', [callPart(0, 'a', ' ', ''), { index: 0, function: { name: 'antseed_load_knowledge' } }, callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')]],
    ['another name than the part before its id gave', [{ index: 0, function: { name: 'antseed_load_knowledge' } }, callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')]],
    ['more arguments than the part before its id gave', [{ index: 0, function: { name: 'antseed_lookup', arguments: '{"wrapper":' } }, callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')]],
    ['more arguments after it opened without an index', [{ ...callPart(0, 'a', 'antseed_lookup', '{"wrapper":'), index: undefined }, callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')]],
    ['more arguments under a new id without a name', [callPart(0, 'a', 'antseed_lookup', '{}'), { index: 0, id: 'b', function: { arguments: '{"word":"Paris"}' } }]],
    ['another name without its id', [callPart(0, 'a', 'antseed_load_knowledge', ''), { index: 0, function: { name: 'antseed_lookup', arguments: '{"word":"Paris"}' } }]],
  ])('no tool runs for a chat stream that repeats a call of the agent\'s tool with %s', async (_name, parts) => {
    for (const reason of ['length', 'tool_calls']) {
      lookup.mockClear();
      const last = callParts(parts.map((part) => [part])).replace('"finish_reason":"tool_calls"', `"finish_reason":"${reason}"`);
      for (const { text, price } of await lastAnswers(PATHS.chat, streamedRounds.chat(), last)) {
        expect(text).not.toMatch(/antseed_|Paris|wrapper/);
        expect(text).toContain(`"finish_reason":"${reason === 'length' ? 'length' : 'stop'}"`);
        expect(price).toBe(4800);
      }
      expect(lookup).toHaveBeenCalledTimes(2);
    }
  });

  it.each<[string, Record<string, unknown>[]]>([
    ['the agent\'s goes on after the buyer\'s', [callPart(0, 'a', 'antseed_lookup', '{"word":'), callPart(0, 'b', 'buyer_weather', '{"city":"Paris"}'), { index: 0, id: 'a', function: { arguments: '"hidden-argument"}' } }]],
    ['the buyer\'s goes on after the agent\'s', [callPart(0, 'b', 'buyer_weather', '{"city":'), callPart(0, 'a', 'antseed_lookup', '{"word":"hidden-argument"}'), { index: 0, id: 'b', function: { arguments: '"Paris"}' } }]],
    ['the buyer\'s goes on without its id', [callPart(0, 'a', 'antseed_lookup', '{"word":"hidden-argument"}'), callPart(0, 'b', 'buyer_weather', '{"city":'), { index: 0, function: { arguments: '"Paris"}' } }]],
    ['the agent\'s opens with a blank name after the buyer\'s', [callPart(0, 'b', 'buyer_weather', '{"city":"Paris"}'), callPart(0, 'a', ' ', '{"word":"hidden-argument"}'), callPart(0, 'a', 'antseed_lookup', '')]],
    ['the agent\'s opens without a name after the buyer\'s', [callPart(0, 'b', 'buyer_weather', '{"city":"Paris"}'), { index: 0, id: 'a', function: { arguments: '{"word":"hidden-argument"}' } }, callPart(0, 'a', 'antseed_lookup', '')]],
    ['the buyer\'s opens with a blank name after the agent\'s', [callPart(0, 'a', 'antseed_lookup', '{"word":"hidden-argument"}'), callPart(0, 'b', ' ', '{"city":'), callPart(0, 'b', 'buyer_weather', '"Paris"}')]],
  ])('the buyer gets all of its own chat call and none of the agent\'s that has the same index: %s', async (_name, parts) => {
    lookup.mockClear();
    for (const isForced of [false, true]) {
      for (const { rounds, text, price } of await lastAnswers(PATHS.chat, streamedRounds.chat(), callParts(parts.map((part) => [part])), isForced)) {
        expect(text).not.toMatch(/antseed_|hidden-argument|"id":"a"/);
        const calls = callsIn(text);
        expect(new Set(calls.map(({ index }) => index)).size).toBe(1);
        expect(calls.map((call) => call.function.arguments).join('')).toBe('{"city":"Paris"}');
        expect(text).toContain('buyer_weather');
        expect(price).toBe(4800 + rounds * 3300);
      }
    }
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it.each<[string, Record<string, unknown>[], number]>([
    ['alone', [], 0],
    ['after a call of the agent\'s at another index', [callPart(0, 'a', 'antseed_lookup', '{"word":"hidden-argument"}')], 1],
  ])('a chat call of the buyer\'s whose every part has a new id arrives whole, %s', async (_name, before, index) => {
    const parts = [...before, callPart(index, 'b1', 'buyer_weather', ''), ...['{"ci', 'ty":', '"Paris"}'].map((args, at) => ({ index, id: `b${at + 2}`, function: { arguments: args } }))];
    for (const isForced of [false, true]) {
      for (const { rounds, text, price } of await lastAnswers(PATHS.chat, streamedRounds.chat(), callParts(parts.map((part) => [part])), isForced)) {
        const calls = callsIn(text);
        expect(calls.map((call) => call.index)).toEqual([0, 0, 0, 0]);
        expect(calls.map((call) => call.function.arguments).join('')).toBe('{"city":"Paris"}');
        expect(text).not.toMatch(/antseed_|hidden-argument/);
        expect(price).toBe(4800 + rounds * 3300);
      }
    }
  });

  it.each<[string, string, unknown]>([
    ['no usage', '', undefined],
    ['a usage of zeros', '', { prompt_tokens: 0, completion_tokens: 0 }],
    ['no usage, next to text', 'It is', undefined],
    ['a usage of zeros, next to text', 'It is', { prompt_tokens: 0, completion_tokens: 0 }],
  ])('a hidden chat call of the agent\'s tool counts in the estimate of an answer with %s', async (_name, content, usage) => {
    const args = JSON.stringify({ word: 'answer '.repeat(200) });
    const call = callPart(0, 'a', 'antseed_lookup', args);
    const { index: _index, ...jsonCall } = call;
    const parts: [null, unknown][] = [...(content ? [content].map((text): [null, unknown] => [null, chatEvent({ delta: { content: text }, finish_reason: null })]) : []), [null, chatEvent({ delta: { tool_calls: [call] }, finish_reason: null })]];
    const end: [null, unknown][] = [[null, chatEvent({ delta: {}, finish_reason: 'tool_calls' })], ...(usage ? [[null, chatEvent(null, { usage })] satisfies [null, unknown]] : []), [null, '[DONE]']];
    const { body: request } = makeReq(PATHS.chat);
    const streams = [sse([...parts, ...end]), sse([...parts, [null, '[DONE]']])];
    for (const last of streams) {
      const own = cost(request, encoder.encode(last));
      expect(own).toBeGreaterThan(3000);
      for (const { rounds, text, price } of await lastAnswers(PATHS.chat, streamedRounds.chat(), last, true)) {
        expect(text).not.toMatch(/antseed_|answer answer/);
        expect(price).toBe(own + (content ? rounds * 3300 : 0));
      }
    }
    const json = chatJson({ content: content || null, tool_calls: [jsonCall] }, 'tool_calls').replace(/"usage":\{[^}]*\}/, `"usage":${JSON.stringify(usage ?? null)}`);
    const req = makeReq(PATHS.chat);
    for (const { body } of [
      await new AntAgentProvider(scripted([{ body: json }]), withLookup, { maxIterations: 0 }).handleRequest(req),
      await new AntAgentProvider(scripted([{ body: json, stream: false }]), withLookup, { maxIterations: 0 }).handleRequestStream!(req, { onResponseStart: () => {}, onResponseChunk: () => {} }),
    ]) {
      expect(decoder.decode(body)).not.toContain('antseed_');
      expect(cost(req.body, body)).toBe(cost(req.body, encoder.encode(json)));
    }
  });

  it('a chat answer without usage that hides nothing arrives as the upstream sent it', async () => {
    const last = sse([[null, chatEvent({ delta: { content: 'It is 42.' }, finish_reason: null })], [null, chatEvent({ delta: {}, finish_reason: 'stop' })], [null, '[DONE]']]);
    for (const { rounds, text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), last)) if (rounds === 0) expect(text).toBe(last);
  });

  it.each<[string, Record<string, unknown>[]]>([
    ['no usage at its end', []],
    ['an empty usage at its end', [{ usage: {} }]],
    ['a usage of zeros at its end', [{ usage: { prompt_tokens: 0, completion_tokens: 0 } }]],
    ['its usage again at its end', [{ usage: { prompt_tokens: 10, completion_tokens: 2 } }]],
  ])('a hidden last chat call that reports tokens early costs its own, not those of a round before: %s', async (_name, trailing) => {
    const early = (prompt_tokens: number, completion_tokens: number): [null, unknown] => [null, chatEvent({ delta: { role: 'assistant' }, finish_reason: null }, { usage: { prompt_tokens, completion_tokens } })];
    const last = sse([early(10, 2), [null, chatEvent({ delta: { tool_calls: [callPart(0, 'a', 'antseed_lookup', '{"word":"hidden-argument"}')] }, finish_reason: null })], [null, chatEvent({ delta: {}, finish_reason: 'tool_calls' })],
      ...trailing.map((usage): [null, unknown] => [null, chatEvent(null, usage)]), [null, '[DONE]']]);
    for (const { text, price } of await lastAnswers(PATHS.chat, sse([early(1000, 20)]) + streamedRounds.chat(), last, true)) {
      expect(text).not.toMatch(/antseed_|hidden-argument/);
      expect(price).toBe(60);
    }
  });

  it('a chat stream whose chunks list the choices in another order runs the call of one choice as the model wrote it', async () => {
    const chunk = (parts: [number, Record<string, unknown>][]): [null, unknown] => [null, { id: 'c1', choices: parts.map(([index, part]) => ({ index, delta: { tool_calls: [part] }, finish_reason: null })) }];
    const more = (args: string) => ({ index: 0, function: { arguments: args } });
    const body = sse([
      chunk([[0, callPart(0, 'a', 'antseed_lookup', '{"word":"Lon')], [1, callPart(0, 'z', 'antseed_lookup', '{"word":"Par')]]), chunk([[1, more('is"}')], [0, more('don"}')]]),
      [null, { id: 'c1', choices: [0, 1].map((index) => ({ index, delta: {}, finish_reason: 'tool_calls' })) }], [null, chatEvent(null, { usage: { prompt_tokens: 1500, completion_tokens: 20 } })], [null, '[DONE]'],
    ]);
    for (const provide of [(bodies: string[]) => scripted(bodies.map((each) => ({ body: each }))), returning]) {
      lookup.mockClear();
      const { inner, requests } = recording(provide([body, chatAnswer]));
      await new AntAgentProvider(inner, withLookup).handleRequestStream!(makeReq(PATHS.chat), { onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(lookup.mock.calls).toEqual([[{ word: 'London' }]]);
      expect(JSON.stringify(requests[1])).not.toMatch(/Lonis|"z"/);
    }
  });

  it('a chat chunk without a list of choices, or with an empty one in it, does not keep a tool from running', async () => {
    lookup.mockClear();
    const body = sse([[null, { id: 'c1', choices: {} }], [null, { id: 'c1', choices: [null] }]]) + callParts([[callPart(0, 'a', 'antseed_lookup', '{}')]]);
    const { inner, requests } = recording(scripted([{ body }, { body: chatAnswer }]));
    await new AntAgentProvider(inner, withLookup).handleRequestStream!(makeReq(PATHS.chat), { onResponseStart: () => {}, onResponseChunk: () => {} });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(2);
  });

  it('two whole chat calls of the agent\'s tool with the same index both run', async () => {
    const body = callParts([[callPart(0, 'a', 'antseed_lookup', '{"word":"Rome"}')], [callPart(0, 'z', 'antseed_lookup', '{"word":"Paris"}')]]);
    for (const provide of [(bodies: string[]) => scripted(bodies.map((each) => ({ body: each }))), returning]) {
      lookup.mockClear();
      const { inner, requests } = recording(provide([body, chatAnswer]));
      await new AntAgentProvider(inner, withLookup).handleRequestStream!(makeReq(PATHS.chat), { onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(lookup.mock.calls).toEqual([[{ word: 'Rome' }], [{ word: 'Paris' }]]);
      expect((requests[1]!.messages as unknown[]).slice(-3)).toMatchObject([{ tool_calls: [{ id: 'a' }, { id: 'z' }] }, { tool_call_id: 'a' }, { tool_call_id: 'z' }]);
    }
  });

  it.each<[string, Record<string, unknown>[]]>([
    ['the agent\'s goes on at the index of the buyer\'s after it opened without one', [callPart(0, 'b', 'buyer_weather', '{"city":"Paris"}'), { ...callPart(0, 'a', 'antseed_lookup', '{"word":'), index: undefined }, { index: 0, id: 'a', function: { arguments: '"hidden-argument"}' } }]],
    ['the buyer\'s goes on under a new id after a whole one of the agent\'s', [callPart(0, 'a', 'antseed_lookup', '{"word":"hidden-argument"}'), callPart(0, 'b', 'buyer_weather', '{"city":'), { index: 0, id: 'c', function: { arguments: '"Paris"}' } }]],
    ['the buyer\'s goes on under a new id before a whole one of the agent\'s', [callPart(0, 'b', 'buyer_weather', '{"city":'), { index: 0, id: 'c', function: { arguments: '"Paris"}' } }, callPart(0, 'a', 'antseed_lookup', '{"word":"hidden-argument"}')]],
    ['the buyer\'s goes on under two new ids', [callPart(0, 'a', 'antseed_lookup', '{"word":"hidden-argument"}'), callPart(0, 'b', 'buyer_weather', '{"ci'), { index: 0, id: 'c', function: { arguments: 'ty":' } }, { index: 0, id: 'd', function: { arguments: '"Paris"}' } }]],
    ['the buyer\'s repeats its name under a new id', [callPart(0, 'b', 'buyer_weather', '{"city":'), callPart(0, 'c', 'buyer_weather', '"Paris"}')]],
  ])('the buyer gets its own chat call whole, at one index, and none of the agent\'s: %s', async (_name, parts) => {
    for (const isForced of [false, true]) {
      for (const { rounds, text, price } of await lastAnswers(PATHS.chat, streamedRounds.chat(), callParts(parts.map((part) => [part])), isForced)) {
        expect(text).not.toMatch(/antseed_|hidden-argument/);
        expect(callsIn(text).map(({ index }) => index)).toEqual(callsIn(text).map(() => 0));
        expect(callsIn(text).map((call) => call.function.arguments).join('')).toBe('{"city":"Paris"}');
        expect(text).toContain('"finish_reason":"tool_calls"');
        expect(price).toBe(4800 + rounds * 3300);
      }
    }
  });

  it.each<[string, Record<string, unknown>[], string]>([
    ['could belong to either call', [callPart(0, 'a', 'antseed_lookup', '{"word":'), callPart(0, 'b', 'buyer_weather', '{"city":'), { index: 0, id: 'c', function: { arguments: '"hidden-argument"}' } }], 'length'],
    ['could belong to a call of the agent\'s without an index', [callPart(0, 'b', 'buyer_weather', '{}'), { ...callPart(0, 'a', 'antseed_lookup', '{"word":'), index: undefined }, { index: 0, id: 'c', function: { arguments: '"hidden-argument"}' } }], 'tool_calls'],
    ['comes after a call of the agent\'s', [callPart(0, 'b', 'buyer_weather', '{"city":'), callPart(0, 'a', 'antseed_lookup', '{}'), { index: 0, id: 'c', function: { arguments: '"hidden-argument"}' } }], 'length'],
    ['comes after a whole call of the buyer\'s', [callPart(0, 'a', 'antseed_lookup', '{}'), callPart(0, 'b', 'buyer_weather', '{}'), { index: 0, id: 'c', function: { arguments: '{"word":"hidden-argument"}' } }], 'tool_calls'],
  ])('arguments under a new id that %s stay hidden, and a buyer\'s call that is left without its end reads as cut off', async (_name, parts, reason) => {
    for (const isForced of [false, true]) {
      for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), callParts(parts.map((part) => [part])), isForced)) {
        expect(text).not.toMatch(/antseed_|hidden-argument/);
        expect(text).toContain('buyer_weather');
        expect([...text.matchAll(/"finish_reason":"(\w+)"/g)].at(-1)![1]).toBe(reason);
      }
    }
  });

  it('a chat stream has the same indexes for the buyer whether it was sent or only returned', async () => {
    // Without a call of the agent's, only an index that is used again changes.
    for (const [before, after] of [[[1, 3], [1, 3]], [[1, 0], [1, 0]], [[0, 0], [0, 1]]] as const) {
      const last = callParts(before.map((index, at) => [callPart(index, `b${at}`, 'buyer_weather', '{}')]));
      for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), last)) expect(callsIn(text).map(({ index }) => index)).toEqual(after);
    }
  });

  // What a round reported before it ended, 3,000 for its input, was no part of what the buyer pays for the answer.
  it.each<[format: 'messages' | 'responses', name: string, early: unknown, end: unknown, price: number]>([
    ...[undefined, {}, { input_tokens: 0, output_tokens: 0 }].flatMap((end): ['messages' | 'responses', string, unknown, unknown, number][] => [
      ['responses', `${JSON.stringify(end)}, after 10 and 2`, { input_tokens: 10, output_tokens: 2 }, end, 60],
      ['responses', `${JSON.stringify(end)}`, end, end, 0],
      ['messages', `${JSON.stringify(end)}`, end, end, 0],
      ['messages', `${JSON.stringify(end)}, after 10 and 2`, { input_tokens: 10, output_tokens: 2 }, end, 60],
    ]),
    ['responses', '10 and 2 again', { input_tokens: 10, output_tokens: 2 }, { input_tokens: 10, output_tokens: 2 }, 60],
  ])('a hidden last call (%s) costs its own tokens, not those a round before reported early: its usage ends with %s', async (format, _name, early, end, price) => {
    const last = format === 'messages'
      ? messagesRound.replace('"usage":{"input_tokens":1000,"output_tokens":1}', `"usage":${JSON.stringify(early) ?? 'null'}`).replace('"usage":{"output_tokens":20}', `"usage":${JSON.stringify(end) ?? 'null'}`)
      : withProgress(responsesRound, early).replace('"usage":{"input_tokens":1000,"output_tokens":20}}}\n\n', `"usage":${JSON.stringify(end) ?? 'null'}}}\n\n`);
    // Next to text the opening of a round is sent before anything can tell how the loop ends.
    const text = [['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Let me look.' } }], ['content_block_stop', { type: 'content_block_stop', index: 0 }]] as [string, unknown][];
    const rounds = format === 'messages' ? [messagesRound, messagesRound.replace('event: content_block_start', `${sse(text)}event: content_block_start`).replace(/"index":0(?=,"content_block":\{"type":"tool_use")|"index":0(?=\}\n\nevent: message_delta)/g, '"index":1')] : [withProgress(responsesRound, { input_tokens: 1000, output_tokens: 20 })];
    for (const round of rounds) {
      for (const provide of [scripted([{ body: round }, { body: last }]), returning([round, last]), returning([round, last], 1)]) {
        const { req, returned, received } = await run(provide, PATHS[format], 1);
        expect(cost(req.body, returned.body)).toBe(price);
        if (received.length > 0) expect(cost(req.body, received)).toBe(price);
      }
    }
  });

  it.each(['messages', 'responses'] as const)('an answer (%s) that stops before its usage report still costs what it reported before', async (format) => {
    const opening = format === 'messages' ? messagesAnswer.split('event: message_delta')[0]! : withProgress(responsesAnswer, { input_tokens: 1000, output_tokens: 1 }).split('event: response.completed')[0]!;
    for (const body of [opening, `${opening}event: message_delta\ndata: {"type":`, `${opening}event: error\ndata: {"type":"error","error":{"message":"busy"}}\n\n`]) {
      for (const provide of [scripted([{ body }]), returning([body])]) {
        const { req, returned, text } = await run(provide, PATHS[format]);
        expect(cost(req.body, returned.body)).toBe(1000 * 3 + 15);
        expect(decoder.decode(returned.body).split('It is 42.')).toHaveLength(opening.split('It is 42.').length);
        if (text) expect(text).toBe(decoder.decode(returned.body));
        // The end of the answer stays its end.
        expect(decoder.decode(returned.body).endsWith(body.slice(opening.length))).toBe(true);
      }
    }
  });

  /** A chunk with the calls of one choice, which names no index if `index` is undefined. */
  const choiceChunk = (index: number | undefined, part: Record<string, unknown> | undefined, finish_reason: string | null = null): [null, unknown] => [null, { id: 'c1', choices: [{ ...(index === undefined ? {} : { index }), delta: part ? { tool_calls: [part] } : {}, finish_reason }] }];
  const choicesEnd: [null, unknown][] = [[null, chatEvent(null, { usage: { prompt_tokens: 1500, completion_tokens: 20 } })], [null, '[DONE]']];

  it.each<[string, [null, unknown][]]>([
    ['whose choice has no index, after that choice ended', [choiceChunk(0, callPart(0, 'a', 'antseed_lookup', '{"word":"Lon')), choiceChunk(1, callPart(0, 'z', 'antseed_lookup', '{"word":"Par')), choiceChunk(0, undefined, 'length'), choiceChunk(undefined, { index: 0, function: { arguments: 'is"}' } }), choiceChunk(1, undefined, 'tool_calls')]],
    ['whose choice has no index, before any choice ended', [choiceChunk(0, callPart(0, 'a', 'antseed_lookup', '{"word":"Lon')), choiceChunk(1, callPart(0, 'z', 'antseed_lookup', '{"word":"Par')), choiceChunk(undefined, { index: 0, function: { arguments: 'is"}' } }), choiceChunk(0, undefined, 'tool_calls'), choiceChunk(1, undefined, 'tool_calls')]],
    ['whose choice has no index, before the other choice came', [choiceChunk(undefined, callPart(0, 'a', 'antseed_lookup', '{"word":"Lonis"}')), choiceChunk(1, callPart(0, 'z', 'antseed_lookup', '{"word":"Par')), choiceChunk(0, undefined, 'tool_calls'), choiceChunk(1, undefined, 'tool_calls')]],
    ['of a choice that ended', [choiceChunk(0, callPart(0, 'a', 'antseed_lookup', '{"word":"Lon')), choiceChunk(0, undefined, 'length'), choiceChunk(0, { index: 0, function: { arguments: 'is"}' } })]],
    ['in a chunk with two choices without an index', [[null, { id: 'c1', choices: ['{"word":"Lonis"}', '{"word":"Par'].map((args, at) => ({ delta: { tool_calls: [callPart(0, `a${at}`, 'antseed_lookup', args)] }, finish_reason: 'tool_calls' })) }]]],
  ])('no tool runs for a chat stream with a part of a call %s', async (_name, chunks) => {
    lookup.mockClear();
    for (const { rounds, text, price } of await lastAnswers(PATHS.chat, streamedRounds.chat(), sse([...chunks, ...choicesEnd]))) {
      expect(text).not.toMatch(/antseed_|Lon|Par|is"/);
      expect(price, `after ${rounds}`).toBe(4800);
    }
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('a chat stream whose only choice never names its index, or not always, still runs its tools', async () => {
    for (const later of [undefined, 0]) {
      for (const provide of [(bodies: string[]) => scripted(bodies.map((each) => ({ body: each }))), returning]) {
        lookup.mockClear();
        const body = sse([choiceChunk(undefined, callPart(0, 'a', 'antseed_lookup', '{"word":')), choiceChunk(later, { index: 0, function: { arguments: '"Rome"}' } }), choiceChunk(later, undefined, 'tool_calls'), ...choicesEnd]);
        await new AntAgentProvider(provide([body, chatAnswer]), withLookup).handleRequestStream!(makeReq(PATHS.chat), { onResponseStart: () => {}, onResponseChunk: () => {} });
        expect(lookup.mock.calls).toEqual([[{ word: 'Rome' }]]);
      }
    }
  });

  const hiddenPart = (args: string, more: Record<string, unknown> = {}) => ({ index: 0, ...more, function: { arguments: args } });
  const openedLoose = { ...callPart(0, 'a', 'antseed_lookup', '{"word":'), index: undefined };
  const paris = callPart(0, 'b', 'buyer_weather', '{"city":"Paris"}');
  it.each<[string, [null, unknown][], string, string]>([
    ['without its id, while a call of the agent\'s without an index is open', [paris, openedLoose, hiddenPart('"hidden-argument"'), { id: 'a', function: { arguments: '}' } }].map((part) => choiceChunk(0, part)), '{"city":"Paris"}', 'tool_calls'],
    ['without its id, while a call without an index has no name yet', [paris, { ...openedLoose, function: { name: ' ', arguments: '{"word":' } }, hiddenPart('"hidden-argument"'), { id: 'a', function: { name: 'antseed_lookup', arguments: '}' } }].map((part) => choiceChunk(0, part)), '{"city":"Paris"}', 'tool_calls'],
    ['without its id, that the buyer\'s open call could need too', [callPart(0, 'b', 'buyer_weather', '{"city":'), openedLoose, hiddenPart('"hidden-argument"}')].map((part) => choiceChunk(0, part)), '{"city":', 'length'],
    ['of a call that opened without a choice', [choiceChunk(0, paris), choiceChunk(undefined, callPart(0, 'a', 'antseed_lookup', '{"word":')), choiceChunk(0, hiddenPart('"hidden-argument"}', { id: 'a' }))], '{"city":"Paris"}', 'tool_calls'],
    ['in another choice than its call, which opened without one', [choiceChunk(1, paris), choiceChunk(undefined, callPart(0, 'a', 'antseed_lookup', '{"word":')), choiceChunk(1, hiddenPart('"hidden-argument"}', { id: 'a' }))], '{"city":"Paris"}', 'tool_calls'],
    ['in another choice than its call, without its id', [choiceChunk(1, paris), choiceChunk(undefined, callPart(0, 'a', 'antseed_lookup', '{"word":')), choiceChunk(1, hiddenPart('"hidden-argument"}'))], '{"city":"Paris"}', 'tool_calls'],
    ['in another choice than its call, before the first one there', [choiceChunk(undefined, callPart(0, 'a', 'antseed_lookup', '{"word":')), choiceChunk(1, hiddenPart('"hidden-argument"}')), choiceChunk(1, paris)], '{"city":"Paris"}', 'tool_calls'],
    ['in another choice than its call, before the first one there, which has no id', [choiceChunk(undefined, callPart(0, 'a', 'antseed_lookup', '{"word":')), choiceChunk(1, hiddenPart('"hidden-argument"}')), choiceChunk(1, { ...paris, id: undefined })], '{"city":"Paris"}', 'tool_calls'],
    ['without a choice, while the other one has an open call of the agent\'s', [choiceChunk(0, paris), choiceChunk(1, callPart(0, 'a', 'antseed_lookup', '{"word":')), choiceChunk(undefined, hiddenPart('"hidden-argument"}'))], '{"city":"Paris"}', 'tool_calls'],
    ['with an id but no choice, of a call in the other one', [choiceChunk(0, paris), choiceChunk(1, callPart(0, 'a', 'antseed_lookup', '{"word":')), choiceChunk(undefined, hiddenPart('"hidden-argument"}', { id: 'a' }))], '{"city":"Paris"}', 'tool_calls'],
    ['without a choice, that the buyer\'s open call could need too', [choiceChunk(0, callPart(0, 'a', 'antseed_lookup', '{"word":')), choiceChunk(1, callPart(0, 'b', 'buyer_weather', '{"city":')), choiceChunk(undefined, hiddenPart('"hidden-argument"}'))], '{"city":', 'length'],
  ])('the buyer never gets a part of a chat call of the agent\'s %s', async (_name, chunks, args, reason) => {
    const choices = [...new Set(chunks.map(([, chunk]) => (chunk as { choices: { index?: number }[] }).choices[0]!.index ?? 0))];
    for (const isForced of [false, true]) {
      for (const { rounds, text, price } of await lastAnswers(PATHS.chat, streamedRounds.chat(), sse([...chunks, ...choices.map((index) => choiceChunk(index, undefined, 'tool_calls')), ...choicesEnd]), isForced)) {
        expect(text).not.toMatch(/antseed_|hidden-argument|"id":"a"/);
        expect(callsIn(text).map((call) => call.function.arguments).join('')).toBe(args);
        const buyers = (eventsIn(text) as unknown as { choices: { index?: number; delta: { tool_calls?: unknown } }[] }[]).flatMap((event) => event.choices).find(({ delta }) => delta.tool_calls)!.index;
        expect([...text.matchAll(/"index":(\d),"delta":\{\},"finish_reason":"(\w+)"/g)].find(([, index]) => Number(index) === buyers)![2]).toBe(reason);
        expect(price).toBe(4800 + rounds * 3300);
      }
    }
  });

  const cut = callPart(0, 'b', 'buyer_weather', '{"city":');
  const wholeLookup = callPart(0, 'a', 'antseed_lookup', '{}');
  it.each<[string, Record<string, unknown>[]]>([
    ['under a new id, before an empty part that follows the agent\'s', [cut, hiddenPart('"Paris"}', { id: 'c' }), wholeLookup, hiddenPart('', { id: 'd' })]],
    ['under two new ids, the first with its name', [wholeLookup, callPart(0, 'b', 'buyer_weather', '{"ci'), callPart(0, 'c', 'buyer_weather', 'ty":'), hiddenPart('"Paris"}', { id: 'd' })]],
    ['under a new id with its name, after the agent\'s', [cut, wholeLookup, callPart(0, 'c', 'buyer_weather', '"Paris"}')]],
    ['under a new id with its name, and then without its id', [wholeLookup, cut, callPart(0, 'c', 'buyer_weather', ''), hiddenPart('"Paris"}')]],
    ['under a new id, before a part that is none of its own', [wholeLookup, cut, hiddenPart('"Paris"}', { id: 'c' }), hiddenPart('"hidden-argument"}', { id: 'd' })]],
  ])('a chat call of the buyer\'s that goes on %s arrives whole, at one index, and does not read as cut off', async (_name, parts) => {
    for (const isForced of [false, true]) {
      for (const { rounds, text, price } of await lastAnswers(PATHS.chat, streamedRounds.chat(), callParts(parts.map((part) => [part])), isForced)) {
        expect(text).not.toMatch(/antseed_|hidden-argument/);
        expect(callsIn(text).map(({ index }) => index)).toEqual(callsIn(text).map(() => 0));
        expect(callsIn(text).map((call) => call.function.arguments).join('')).toBe('{"city":"Paris"}');
        expect([...text.matchAll(/"finish_reason":"(\w+)"/g)].at(-1)![1]).toBe('tool_calls');
        expect(price).toBe(4800 + rounds * 3300);
      }
    }
  });

  it('two chat calls of the buyer\'s without arguments stay two calls, also with the same index', async () => {
    const last = callParts([[callPart(0, 'b', 'buyer_weather', '')], [callPart(0, 'c', 'buyer_weather', '')]]);
    for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), last)) expect(callsIn(text).map(({ index }) => index)).toEqual([0, 1]);
  });

  it.each((['messages', 'responses'] as const).flatMap((format) => (['stops', 'fails'] as const).flatMap((end) => [undefined, { input_tokens: 10, output_tokens: 2 }].map((own) => [format, end, own] as const))))('an answer (%s) that %s after two tool rounds costs what it reported itself: %j', async (format, end, own) => {
    const error = format === 'messages' ? sse([['error', { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }]]) : sse([['response.failed', { type: 'response.failed', response: { id: 'r1', status: 'failed', output: [], error: { message: 'busy' } } }]]);
    const round = format === 'messages' ? messagesRound : withProgress(responsesRound, { input_tokens: 1000, output_tokens: 20 });
    const opening = format === 'messages' ? messagesAnswer.split('event: message_delta')[0]!.replace(/"usage":\{[^}]*\}/, `"usage":${JSON.stringify(own ?? null)}`)
      : `${sse([['response.in_progress', { type: 'response.in_progress', response: { id: 'r1', status: 'in_progress', output: [], ...(own ? { usage: own } : {}) } }]])}${responsesAnswer.split('event: response.completed')[0]!}`;
    const last = opening + (end === 'fails' ? error : '');
    for (const rounds of [[round, round], [round + error, round + error]]) {
      for (const provide of [scripted([...rounds, last].map((body) => ({ body }))), returning([...rounds, last]), returning([...rounds, last], 1)]) {
        const { req, returned, received } = await run(provide, PATHS[format], 2);
        expect(cost(req.body, returned.body)).toBe(own ? 60 : 0);
        if (received.length > 0) expect(cost(req.body, received)).toBe(own ? 60 : 0);
      }
    }
  });

  it.each((['stops', 'fails'] as const).flatMap((end) => [undefined, { prompt_tokens: 10, completion_tokens: 2 }].map((own) => [end, own] as const)))('an answer (chat) that %s after two tool rounds costs what it reported itself, or the estimate of its text: %j', async (end, own) => {
    const last = sse([[null, chatEvent({ delta: { role: 'assistant', content: 'It is 42.' }, finish_reason: null }, own ? { usage: own } : {})]]) + (end === 'fails' ? sse([[null, { error: { message: 'busy' } }]]) : '');
    // Some upstreams report usage in every chunk, also before the call.
    const round = sse([[null, chatEvent({ delta: { role: 'assistant', content: '' }, finish_reason: null }, chatUsage)]]) + chatRound;
    for (const provide of [scripted([round, round, last].map((body) => ({ body }))), returning([round, round, last]), returning([round, round, last], 1)]) {
      const { req, returned, received } = await run(provide, PATHS.chat, 2);
      const price = own ? 60 : cost(req.body, encoder.encode(last));
      expect(price).toBeLessThan(1000);
      expect(cost(req.body, returned.body)).toBe(price);
      if (received.length > 0) expect(cost(req.body, received)).toBe(price);
    }
  });

  it.each(['messages', 'responses', 'chat'] as const)('no token count of a tool round (%s) reaches the buyer as one that counts, also if only an older reader would count it', async (format) => {
    const early = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 500, prompt_tokens_details: { cached_tokens: 500 } };
    const round = format === 'messages' ? messagesRound.replace(/"usage":\{[^}]*\}/, `"usage":${JSON.stringify(early)}`)
      : format === 'responses' ? withProgress(responsesRound, early)
        : chatRound.replace(/^/, sse([[null, chatEvent({ delta: { content: '' }, finish_reason: null }, { usage: { ...early, prompt_tokens: 0, completion_tokens: 0 } })]]));
    const last = { messages: messagesRound, responses: responsesRound, chat: chatRound }[format];
    const { text } = await run(scripted([{ body: round }, { body: last }]), PATHS[format], 1);
    const usages = (eventsIn(text) as unknown as Record<string, { usage?: Record<string, unknown> }>[]).map((event) => (event.usage ?? event.message?.usage ?? event.response?.usage) as Record<string, unknown> | undefined).filter((usage) => usage && JSON.stringify(usage).includes('500'));
    expect(usages).toEqual([]);
  });

  const oddChunk = (index: unknown, part: Record<string, unknown> | undefined, finish_reason: string | null = null): [null, unknown] => [null, { id: 'c1', choices: [{ index, delta: part ? { tool_calls: [part] } : {}, finish_reason }] }];
  const TWO = { n: 2 };
  it.each<[string, [null, unknown][], Record<string, unknown>]>([
    ...([['a text', '1'], ['null', null], ['left out', undefined], ['a fraction', 0.5], ['negative', -1]] as const).flatMap(([name, index]): [string, [null, unknown][], Record<string, unknown>][] => [
      [`has parts of a choice whose index is ${name}`, [oddChunk(0, callPart(0, 'a', 'antseed_lookup', '{"word":"Lon')), oddChunk(index, callPart(0, 'z', 'antseed_lookup', '{"word":"Par')), oddChunk(0, hiddenPart('don"}')), oddChunk(0, undefined, 'tool_calls'), oddChunk(index, undefined, 'length')], TWO],
    ]),
    ['has the only call in a choice whose index is a text', [oddChunk('0', callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')), oddChunk('0', undefined, 'tool_calls')], {}],
    ['leaves out every index of the two choices it was asked for', [oddChunk(undefined, callPart(0, 'a', 'antseed_lookup', '{"word":"Paris"}')), oddChunk(undefined, undefined, 'tool_calls')], TWO],
    ['opens a call after its choice ended', [oddChunk(0, callPart(0, 'a', 'antseed_lookup', '{"word":"Lon')), oddChunk(0, undefined, 'length'), oddChunk(0, callPart(0, 'z', 'antseed_lookup', '{"word":"Paris"}'))], {}],
    ['opens its first call after its choice ended', [oddChunk(0, undefined, 'stop'), oddChunk(0, callPart(0, 'z', 'antseed_lookup', '{"word":"Paris"}'))], {}],
    ['goes on with a call under a new id and its name', [oddChunk(0, callPart(0, 'a', 'antseed_lookup', '{"wrapper":')), oddChunk(0, callPart(0, 'z', 'antseed_lookup', '{"word":"Paris"}')), oddChunk(0, undefined, 'tool_calls')], {}],
  ])('no tool runs for a chat stream that %s', async (_name, chunks, fields) => {
    lookup.mockClear();
    for (const { text, price } of await lastAnswers(PATHS.chat, streamedRounds.chat(), sse([...chunks, ...choicesEnd]), false, fields)) {
      expect(text).not.toMatch(/antseed_|Lon|Par|don"|wrapper/);
      expect(price).toBe(4800);
    }
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it.each<[string, [null, unknown][], Record<string, unknown>, string, string]>([
    ['without a choice, before the other choice came', [oddChunk(undefined, callPart(0, 'a', 'antseed_lookup', '{"word":')), oddChunk(0, paris), oddChunk(undefined, hiddenPart('"hidden-argument"')), oddChunk(1, hiddenPart('}', { id: 'a' }))], TWO, '{"city":"Paris"}', 'tool_calls'],
    ['at the index of the buyer\'s, while its call opened without one and ends at another', [paris, openedLoose, hiddenPart('"hidden-argument"'), { index: 1, id: 'a', function: { arguments: '}' } }].map((part) => oddChunk(0, part)), {}, '{"city":"Paris"}', 'tool_calls'],
    ['at the index of the buyer\'s, while its call is open there', [callPart(0, 'a', 'antseed_lookup', '{"word":'), paris, hiddenPart('"hidden-argument"}')].map((part) => oddChunk(0, part)), {}, '{"city":"Paris"}', 'tool_calls'],
    ['that the buyer\'s could need too, without a choice', [oddChunk(1, callPart(0, 'a', 'antseed_lookup', '{}')), oddChunk(0, callPart(0, 'b', 'buyer_weather', '{"city":')), oddChunk(null, hiddenPart('"hidden-argument"}'))], TWO, '{"city":', 'length'],
  ])('the buyer never gets a part of a chat call of the agent\'s that comes with neither its id nor its name, %s', async (_name, chunks, fields, args, reason) => {
    const ends = fields.n ? [oddChunk(0, undefined, 'tool_calls'), oddChunk(1, undefined, 'tool_calls')] : [oddChunk(0, undefined, 'tool_calls')];
    for (const isForced of [false, true]) {
      for (const { rounds, text, price } of await lastAnswers(PATHS.chat, streamedRounds.chat(), sse([...chunks, ...ends, ...choicesEnd]), isForced, fields)) {
        expect(text).not.toMatch(/antseed_|hidden-argument|"id":"a"/);
        expect(callsIn(text).map((call) => call.function.arguments).join('')).toBe(args);
        expect(text).toContain(`"index":0,"delta":{},"finish_reason":"${reason}"`);
        expect(price).toBe(4800 + rounds * 3300);
      }
    }
  });

  it('a chat stream of two choices without a call of the agent\'s tool keeps the parts that name no choice', async () => {
    const last = sse([oddChunk(1, callPart(0, 'b', 'buyer_weather', '{"city":')), oddChunk(undefined, hiddenPart('"Paris"}')), oddChunk(1, undefined, 'tool_calls'), ...choicesEnd]);
    for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), last, false, TWO)) {
      expect(callsIn(text).map((call) => call.function.arguments).join('')).toBe('{"city":"Paris"}');
      expect(text).toContain('"finish_reason":"tool_calls"');
    }
  });

  const nested = [wholeLookup, callPart(0, 'b', 'buyer_weather', '{"data":'), callPart(0, 'c', 'buyer_weather', '{"city":')];
  it.each<[string, Record<string, unknown>[], string, string]>([
    ['with an object in it, under a new id and its name', [...nested, hiddenPart('"Paris"}}', { id: 'd' })], '{"data":{"city":"Paris"}}', 'tool_calls'],
    ['with an object in it, but not its end', [...nested, hiddenPart('"Paris"}', { id: 'd' })], '{"data":{"city":', 'length'],
    ['with a list in it', [wholeLookup, callPart(0, 'b', 'buyer_weather', '{"data":[{"a":1},'), callPart(0, 'c', 'buyer_weather', '{"b":2}'), hiddenPart(']}', { id: 'd' })], '{"data":[{"a":1},{"b":2}]}', 'tool_calls'],
    ['with a brace in a text of it', [wholeLookup, callPart(0, 'b', 'buyer_weather', '{"code":"f() '), callPart(0, 'c', 'buyer_weather', '{ return \\"}\\" }"}')], '{"code":"f() { return \\"}\\" }"}', 'tool_calls'],
    ['in the order of its parts, after one under a new id', [wholeLookup, cut, hiddenPart('"Pa', { id: 'c' }), hiddenPart('ris"}', { id: 'b' })], '{"city":"Paris"}', 'tool_calls'],
    ['in the order of its parts, under two new ids', [wholeLookup, cut, hiddenPart('"P', { id: 'c' }), hiddenPart('ar', { id: 'd' }), hiddenPart('is"', { id: 'c' }), hiddenPart('}', { id: 'b' })], '{"city":"Paris"}', 'tool_calls'],
  ])('a chat call of the buyer\'s stays one call %s', async (_name, parts, args, reason) => {
    for (const isForced of [false, true]) {
      for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), callParts(parts.map((part) => [part])), isForced)) {
        expect(callsIn(text).map(({ index }) => index)).toEqual(callsIn(text).map(() => 0));
        expect(callsIn(text).map((call) => call.function.arguments).join('')).toBe(args);
        expect([...text.matchAll(/"finish_reason":"(\w+)"/g)].at(-1)![1]).toBe(reason);
      }
    }
  });

  it('a chat call of the buyer\'s that was cut off and another one with its name stay two calls, also with the same index', async () => {
    const last = callParts([[callPart(0, 'b', 'buyer_weather', '{"city":"Par')], [callPart(0, 'c', 'buyer_weather', '{"city":"Rome"}')]]);
    for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), last)) expect(callsIn(text).map(({ index }) => index)).toEqual([0, 1]);
  });

  const LOOKING = 'Let me look up a few facts before I answer that question.';
  const chatText = (content: string, usage: unknown = null): [null, unknown] => [null, chatEvent({ delta: { content }, finish_reason: null }, { usage })];
  const busy: Record<'chat' | 'messages' | 'responses', string> = {
    chat: sse([[null, { error: { message: 'busy' } }]]),
    messages: sse([['error', { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }]]),
    responses: sse([['response.failed', { type: 'response.failed', response: { id: 'r1', status: 'failed', output: [], error: { message: 'busy' } } }]]),
  };
  /** The answer `last` costs what it does alone, after `rounds` too, however the provider hands it over. */
  async function expectOwnPrice(format: keyof typeof busy, rounds: string[], last: string, price?: number) {
    for (const before of [[], rounds, rounds.map((round) => round + busy[format])]) {
      const bodies = [...before, last];
      for (const provide of [scripted(bodies.map((body) => ({ body }))), returning(bodies), returning(bodies, 1)]) {
        const { req, returned, received } = await run(provide, PATHS[format], before.length);
        const own = price ?? cost(req.body, encoder.encode(last));
        expect(cost(req.body, returned.body), `after ${before.length}`).toBe(own);
        if (received.length > 0) expect(cost(req.body, received), `sent after ${before.length}`).toBe(own);
      }
    }
  }
  const talking = sse([chatText(LOOKING)]) + chatRound;

  it.each<[string, string]>([
    ['breaks off', sse([chatText('It is 42.')])],
    ['fails', sse([chatText('It is 42.')]) + busy.chat],
    ['has nothing but its end', sse([[null, '[DONE]']])],
    ['has nothing but a comment', ': ping\n\n'],
    ['has a text in place of its parts', sse([[null, chatEvent({ delta: 'x', finish_reason: null })], [null, '[DONE]']])],
  ])('a chat answer without usage that %s costs nothing for the text of the rounds before', async (_name, last) => {
    await expectOwnPrice('chat', [talking, talking], last);
  });

  const nothing = { prompt_tokens: 0, completion_tokens: 0 };
  it.each<[string, Record<string, unknown>]>([
    ['nothing but an id', {}],
    ['an id and zeros', { usage: nothing }],
    ['an empty choice', { choices: [{}] }],
    ['an empty choice and zeros', { choices: [{ index: 0, delta: {}, finish_reason: null }], usage: nothing }],
    ['a choice that only opens', { choices: [{ index: 0, delta: { role: 'assistant', content: '', tool_calls: [] }, finish_reason: null }] }],
    ...Object.entries({ audio: {}, function_call: {}, reasoning_details: [{ type: 'reasoning.text', index: 0, text: '' }], tool_calls: [{ index: 0, type: 'function', function: { arguments: '' } }], content: [{ type: 'text', text: '' }] }).map(([name, value]): [string, Record<string, unknown>] => [`an empty ${name}`, { choices: [{ index: 0, delta: { [name]: value }, finish_reason: null }] }]),
    ['an empty call', { choices: [{ index: 0, delta: { tool_calls: [{}] }, finish_reason: null }] }],
    ['no choice', { choices: [] }],
    ['no choice and zeros', { choices: [], usage: nothing }],
  ])('a chat answer with %s costs nothing and ends as a failure', async (_name, fields) => {
    const chunk = sse([[null, { id: 'c1', object: 'chat.completion.chunk', ...fields }]]);
    for (const end of [sse([[null, '[DONE]']]), '']) {
      await expectOwnPrice('chat', [talking, talking], chunk + end, 0);
      for (const before of [[], [talking, talking], [talking + busy.chat]]) {
        for (const maxIterations of [before.length, 5]) {
          for (const provide of [scripted([...before, chunk + end].map((body) => ({ body }))), returning([...before, chunk + end])]) {
            const { returned } = await run(provide, PATHS.chat, maxIterations);
            expect(decoder.decode(returned.body).split('The model call failed')).toHaveLength(2);
            if (end) expect(decoder.decode(returned.body)).toMatch(/The model call failed[^]*data: \[DONE\]\n\n$/);
          }
        }
      }
    }
  });

  it.each<[string, Record<string, unknown>, number, number]>([
    ['a finish reason', { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } }, 60, 6660],
    ['a count', { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }, 60, 6660],
    ['an estimate', { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, estimated: true } }, 60, 60],
  ])('a chat answer with nothing but %s is no failure', async (_name, fields, alone, after) => {
    const last = sse([[null, { id: 'c1', ...fields }], [null, '[DONE]']]);
    for (const [before, price] of [[[], alone], [[chatRound, chatRound], after]] as const) {
      for (const provide of [scripted([...before, last].map((body) => ({ body }))), returning([...before, last])]) {
        const { req, returned } = await run(provide, PATHS.chat, before.length);
        expect(cost(req.body, returned.body)).toBe(price);
        expect(decoder.decode(returned.body)).not.toContain('error');
      }
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ['audio', { audio: { id: 'audio_1' } }],
    ['a refusal', { refusal: 'No.' }],
    ['a list of texts', { content: [{ type: 'text', text: 'Yes' }] }],
    ['encrypted reasoning', { reasoning_details: [{ type: 'reasoning.encrypted', index: 0, data: 'AAAA' }] }],
    ['the name of a buyer\'s call', { tool_calls: [{ index: 0, id: 'b', type: 'function', function: { name: 'buyer_weather', arguments: '' } }] }],
    ['only a role before a count', { role: 'assistant', content: '' }],
  ])('a chat answer with %s is no failure', async (name, delta) => {
    for (const finish_reason of [null, 'stop']) {
      const usage = { prompt_tokens: 10, completion_tokens: 2 };
      const last = sse([[null, { id: 'c1', choices: [{ index: 0, delta, finish_reason }] }], ...(name.includes('count') ? [[null, { id: 'c1', choices: [], usage }] as [null, unknown]] : []), [null, '[DONE]']]);
      for (const provide of [scripted([chatRound, chatRound, last].map((body) => ({ body }))), returning([chatRound, chatRound, last])]) {
        const { req, returned } = await run(provide, PATHS.chat, 2);
        expect(decoder.decode(returned.body)).not.toContain('error');
        if (name.includes('count')) expect(cost(req.body, returned.body)).toBe(6660);
      }
    }
  });

  it('an empty chat answer in JSON that has a finish reason is no failure after streamed rounds', async () => {
    const last = JSON.stringify({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] });
    const { returned } = await run(scripted([talking, talking, last].map((body) => ({ body }))), PATHS.chat, 2);
    expect(decoder.decode(returned.body)).not.toContain('error');
  });

  const reasoned = { prompt_tokens: 0, completion_tokens: 0, completion_tokens_details: { reasoning_tokens: 1 } };
  it.each<[string, string, number | undefined]>([
    ['and fails, nothing', sse([chatText('It is 42.', reasoned)]) + busy.chat, 0],
    ['and breaks off, all of its text', sse([chatText('a', reasoned), chatText(' over a dozen words in this sentence are not counted as part of the answer')]), undefined],
  ])('a chat answer that reports zeros next to its reasoning %s', async (_name, last, price) => {
    await expectOwnPrice('chat', [chatRound, chatRound], last, price);
  });

  const guessed = { input_tokens: 1000, output_tokens: 20, prompt_tokens: 1000, completion_tokens: 20, estimated: true };
  const measured = { input_tokens: 10, output_tokens: 2, prompt_tokens: 10, completion_tokens: 2 };
  it.each((['chat', 'messages', 'responses'] as const).flatMap((format) => (['breaks off', 'fails'] as const).flatMap((end) => ([[guessed, measured], [measured, guessed]] as const).map((reports) => [format, end, reports] as const))))('a count that an answer (%s) measured before it %s goes before one it estimated', async (format, end, [first, second]) => {
    const said = { type: 'response.in_progress', response: { id: 'r1', status: 'in_progress', output: [] } };
    const last = {
      chat: sse([chatText('It is', first), chatText(' 42.', second), chatText(' Yes.')]),
      messages: sse([
        ['message_start', { type: 'message_start', message: { id: 'm1', role: 'assistant', content: [], usage: first } }], ['message_delta', { type: 'message_delta', delta: { stop_reason: null }, usage: second }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'It is 42.' } }], ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ]),
      responses: sse([
        ['response.created', { type: 'response.created', response: { ...said.response, usage: first } }], ['response.in_progress', { ...said, response: { ...said.response, usage: second } }],
        ['response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, delta: 'It is 42.' }],
      ]),
    }[format];
    const round = { chat: chatRound, messages: messagesRound, responses: responsesRound }[format];
    await expectOwnPrice(format, [round, round], last + (end === 'fails' ? busy[format] : ''), 60);
  });

  const pa = callPart(0, 'b', 'buyer_weather', '{"city":"Pa');
  const ris = hiddenPart('ris"}', { id: 'b' });
  const quoted = callPart(0, 'a', 'antseed_lookup', '{"word":"');
  it.each<[string, [null, unknown][], Record<string, unknown>]>([
    ['opened without an index', [pa, { ...quoted, index: undefined }, hiddenPart('hidden-argument'), hiddenPart('"}', { id: 'a' }), ris].map((part) => oddChunk(0, part)), {}],
    ['opened without a choice', [oddChunk(0, pa), oddChunk(undefined, quoted), ...[hiddenPart('hidden-argument'), hiddenPart('"}', { id: 'a' }), ris].map((part) => oddChunk(0, part))], TWO],
    ['opened without an index and arguments', [pa, { ...quoted, index: undefined, function: { name: 'antseed_lookup', arguments: '' } }, hiddenPart('hidden-argument'), hiddenPart('{"word":""}', { id: 'a' }), ris].map((part) => oddChunk(0, part)), {}],
  ])('a part of a chat call of the agent\'s that %s does not get into the arguments of the buyer\'s, also if both are whole without it', async (_name, chunks, fields) => {
    for (const isForced of [false, true]) {
      for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), sse([...chunks, oddChunk(0, undefined, 'tool_calls'), ...choicesEnd]), isForced, fields)) {
        expect(text).not.toMatch(/antseed_|hidden-argument/);
        expect(callsIn(text).map((call) => call.function.arguments).join('')).toBe('{"city":"Paris"}');
        expect(text).toContain('"finish_reason":"tool_calls"');
      }
    }
  });

  it('a chat call of the agent\'s that got its arguments from a part without a name keeps the next ones too', async () => {
    const parts = [{ ...quoted, index: undefined, function: { name: 'antseed_lookup', arguments: '' } }, hiddenPart('{"word":"hidden-argument'), pa, hiddenPart('hidden-argument'), hiddenPart('ris"}', { id: 'c' }), hiddenPart('{"word":""}', { id: 'a' })];
    for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), callParts(parts.map((part) => [part])))) {
      expect(text).not.toMatch(/antseed_|hidden-argument/);
      expect(text).toContain('"finish_reason":"length"');
    }
  });

  it('a chat call of the buyer\'s ends as cut off if a part came that it could lack, but that could be of the agent\'s call begun then', async () => {
    const parts = [pa, { ...quoted, index: undefined }, hiddenPart('hidden-argument'), { id: 'a', function: { arguments: '"}' } }, hiddenPart('ris"}', { id: 'c' })];
    for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), callParts(parts.map((part) => [part])))) {
      expect(callsIn(text).map((call) => call.function.arguments).join('')).toBe('{"city":"Pa');
      expect(text).toContain('"finish_reason":"length"');
    }
  });

  it.each<[string, Record<string, unknown>[], number[], string]>([
    ['more of the call, if a part without a name made room for it', [callPart(0, 'b', 'buyer_weather', '{"data"'), hiddenPart(':', { id: 'c' }), callPart(0, 'd', 'buyer_weather', '{"city":"Paris"}}')], [0, 0, 0], '{"data":{"city":"Paris"}}'],
    ['a call of its own, if a part without a name ended the one before', [callPart(0, 'b', 'buyer_weather', '{"data":'), hiddenPart('1}', { id: 'c' }), callPart(0, 'd', 'buyer_weather', '{"city":"Paris"}')], [0, 0, 1], '{"data":1}{"city":"Paris"}'],
  ])('an object under a new id with the name of the buyer\'s chat call is %s', async (_name, parts, indexes, args) => {
    for (const before of [[], [wholeLookup]]) {
      for (const isForced of [false, true]) {
        for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), callParts([...before, ...parts].map((part) => [part])), isForced)) {
          expect(callsIn(text).map(({ index }) => index)).toEqual(indexes);
          expect(callsIn(text).map((call) => call.function.arguments).join('')).toBe(args);
          expect([...text.matchAll(/"finish_reason":"(\w+)"/g)].at(-1)![1]).toBe('tool_calls');
        }
      }
    }
  });

  it.each<[string, Record<string, unknown>[], string, string]>([
    ['gets a part under a new id that came after the agent\'s call was whole', [callPart(0, 'b', 'buyer_weather', '{"days":['), { ...wholeLookup, index: undefined }, hiddenPart('1,', { id: 'c' }), hiddenPart('2]}', { id: 'b' })], '{"days":[1,2]}', 'tool_calls'],
['ends as cut off without a part under a new id that came after the agent\'s whole call at its index', [callPart(0, 'b', 'buyer_weather', '{"days":['), wholeLookup, hiddenPart('1,', { id: 'c' }), hiddenPart('2]}', { id: 'b' })], '{"days":[2]}', 'length'],
    ['ends as cut off without a part under a new id that came while the agent\'s call was begun', [callPart(0, 'b', 'buyer_weather', '{"days":['), quoted, hiddenPart('1,', { id: 'c' }), hiddenPart('"}', { id: 'a' }), hiddenPart('2]}', { id: 'b' })], '{"days":[2]}', 'length'],
  ])('a chat call of the buyer\'s that would be whole without it %s', async (_name, parts, args, reason) => {
    for (const isForced of [false, true]) {
      for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), callParts(parts.map((part) => [part])), isForced)) {
        expect(callsIn(text).map((call) => call.function.arguments).join('')).toBe(args);
        expect([...text.matchAll(/"finish_reason":"(\w+)"/g)].at(-1)![1]).toBe(reason);
      }
    }
  });

  it('an answer that breaks off costs what it reported in an opening event that came twice', async () => {
    const created = (usage: unknown): [string, unknown] => ['response.created', { type: 'response.created', response: { id: 'r1', status: 'in_progress', output: [], usage } }];
    await expectOwnPrice('responses', [], sse([created(null), created({ input_tokens: 10, output_tokens: 2 })]), 60);
  });

  it('a chat answer that breaks off in a call of the agent\'s costs that part too', async () => {
    const last = sse([chatText('It is 42.'), [null, chatEvent({ delta: { tool_calls: [callPart(0, 'a', 'antseed_lookup', '{"word":"example')] }, finish_reason: null }, { usage: null })]]);
    const onlyCall = sse([[null, chatEvent({ delta: { tool_calls: [callPart(0, 'a', 'antseed_lookup', '{"word":"example')] }, finish_reason: null }, { usage: null })]]);
    for (const [body, price] of [[last, 270], [onlyCall, 210]] as const) {
      expect(cost(makeReq(PATHS.chat).body, encoder.encode(body))).toBe(price);
      await expectOwnPrice('chat', [chatRound, chatRound], body);
      for (const isForced of [false, true]) {
        for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), body, isForced)) expect(text).not.toMatch(/antseed_|example/);
      }
    }
  });

  it('a chat answer without usage that breaks off costs no more than the buyer counts', async () => {
    const last = sse([chatText(' abc'.repeat(60_000))]);
    for (const before of [[], [talking, talking]]) {
      for (const provide of [scripted([...before, last].map((body) => ({ body }))), returning([...before, last])]) {
        const { req, returned } = await run(provide, PATHS.chat, before.length);
        const { usage } = usageForBilling(req.body, { statusCode: 200, body: returned.body });
        expect(usage.outputTokens).toBeGreaterThan(32_000);
        // The allowance, and 20,000 tokens a second.
        expect(usage.outputTokens).toBeLessThan(55_000);
      }
    }
  });

  it.each<[string, Record<string, unknown>, number]>([
    ['zeros', { input_tokens: 0, output_tokens: 0, prompt_tokens_details: { cached_tokens: 500 } }, 0],
    ['10 and 2', { input_tokens: 10, output_tokens: 2, prompt_tokens_details: { cached_tokens: 5 } }, 60],
  ])('a report of %s with the cache field of another format costs the same to a buyer of an older release', async (_name, usage, price) => {
    const start: [string, unknown] = ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'It is' } }];
    const report = (reason: string | null): [string, unknown] => ['message_delta', { type: 'message_delta', delta: { stop_reason: reason }, usage }];
    const ends = [sse([start, report(null)]), sse([start, report(null)]) + busy.messages, sse([start, report('end_turn'), ['message_stop', { type: 'message_stop' }]])];
    for (const [at, last] of ends.entries()) {
      for (const before of at === 2 ? [[]] : [[], [messagesRound, messagesRound], [messagesRound + busy.messages]]) {
        for (const provide of [scripted([...before, last].map((body) => ({ body }))), returning([...before, last])]) {
          const { returned } = await run(provide, PATHS.messages, before.length);
          for (const read of [extractUsage, extractUsageBeforeDetailsSubset]) {
            const counts = eventsIn(decoder.decode(returned.body)).map((event) => read(event as unknown as Record<string, unknown>));
            expect(Math.max(...counts.map(({ inputTokens }) => inputTokens)) * 3 + Math.max(...counts.map(({ outputTokens }) => outputTokens)) * 15).toBe(price);
          }
        }
      }
    }
  });

  const openLookup = { id: 'a', type: 'function', function: { name: 'antseed_lookup', arguments: '' } };
  const more = (args: string, id?: string) => hiddenPart(args, id === undefined ? {} : { id });
  const buyers = (id: string, args: string) => callPart(0, id, 'buyer_weather', args);
  it.each<[string, (Record<string, unknown> | [unknown, Record<string, unknown>])[], [index: number, args: string][], string, Record<string, unknown>?]>([
    ['hides a text of the agent\'s from a call that needs another part', [openLookup, buyers('k', '{}'), more('{"word":"'), buyers('b', '{"data"'), more(':', 'c'), buyers('d', '{"city":"Pa'), more('hidden'), more('ris"}}', 'e'), more('{}', 'a')], [[0, '{}'], [1, '{"data"'], [2, '{"city":"Pa']], 'length'],
    ['hides what completes the arguments of the agent\'s call', [openLookup, buyers('k', '{}'), more('{"word":"'), buyers('b', '{"city":"Pa'), more('hidden"}'), more('{}', 'a')], [[0, '{}'], [1, '{"city":"Pa']], 'length'],
    ['hides only the part that it does not need', [openLookup, buyers('b', '{"data"'), more(':', 'c'), buyers('d', '{"city":"Pa'), more('hidden'), buyers('e', 'ris"}}'), more('{}', 'a')], [[0, '{"data":{"city":"Paris"}}']], 'tool_calls'],
    ['keeps both parts of a call that does not belong to the one before', [buyers('b', '{"data"'), more(':', 'c'), buyers('d', '{"city":"Pa'), buyers('e', 'ris"}')], [[0, '{"data":'], [1, '{"city":"Paris"}']], 'tool_calls'],
    ['keeps both parts of such a call after a call of the agent\'s', [wholeLookup, buyers('b', '{"data"'), more(':', 'c'), buyers('d', '{"city":"Pa'), buyers('e', 'ris"}')], [[0, '{"data"'], [1, '{"city":"Paris"}']], 'length'],
    ['gets its end after a second empty call of the agent\'s', [openLookup, more(' '), more('{}', 'a'), { ...openLookup, id: 'z' }, buyers('b', '{"city":"Pa'), more('ris"}'), more('{}', 'z')], [[0, '{"city":"Paris"}']], 'tool_calls'],
    ['gets its end also if the first of two empty calls of the agent\'s got a part', [openLookup, more('{"word":"'), more('{}', 'a'), { ...openLookup, id: 'z' }, buyers('b', '{"city":"Pa'), more('ris"}'), more('{}', 'z')], [[0, '{"city":"Paris"}']], 'tool_calls'],
    ['is whole without a part that can\'t be its own', [buyers('b', '{"days":['), wholeLookup, more('unrelated', 'c'), more('2]}', 'b')], [[0, '{"days":[2]}']], 'tool_calls'],
    ['is cut off without a part that left out its index', [buyers('b', '{"days":['), { ...openLookup, function: { name: 'antseed_lookup', arguments: '{"word":"' } }, { id: 'c', function: { arguments: '1,' } }, more('"}', 'a'), more('2]}', 'b')], [[0, '{"days":[2]}']], 'length'],
    ['is cut off without a part that left out its choice', [[0, buyers('b', '{"days":[')], [0, { ...openLookup, function: { name: 'antseed_lookup', arguments: '{"word":"' } }], [undefined, more('1,', 'c')], [0, more('"}', 'a')], [0, more('2]}', 'b')]], [[0, '{"days":[2]}']], 'length', TWO],
    ...[null, '0', -1].map((choice): [string, [unknown, Record<string, unknown>][], [number, string][], string, Record<string, unknown>] => [`is cut off without a part of the choice ${JSON.stringify(choice)}`, [[0, buyers('b', '{"days":[')], [0, { ...openLookup, function: { name: 'antseed_lookup', arguments: '{"word":"' } }], [choice, more('1,', 'c')], [0, more('"}', 'a')], [0, more('2]}', 'b')]], [[0, '{"days":[2]}']], 'length', TWO]),
    ...([['1', 'unrelated', ''], ['1', 'example', ''], ['12', '3x', ''], ['tr', 'unrelated', 'ue'], ['true', 'e', ''], ['null', '1', ''], ['1 ', '2', '']] as const).map(([value, other, rest]): [string, Record<string, unknown>[], [number, string][], string] => [`is whole without ${other} after ${JSON.stringify(value)}`, [buyers('b', `{"days":[${value}`), wholeLookup, more(other, 'c'), more(`${rest}]}`, 'b')], [[0, `{"days":[${value}${rest}]}`]], 'tool_calls']),
    ...([['1', '2', ''], ['1', '.5', ''], ['1', 'e3', ''], ['1', ',2', ''], ['1 ', ' ,2', ''], ['true', ',2', ''], ['null', ' ,2', '']] as const).map(([value, other, rest]): [string, Record<string, unknown>[], [number, string][], string] => [`is cut off without ${other} after ${JSON.stringify(value)}`, [buyers('b', `{"days":[${value}`), wholeLookup, more(other, 'c'), more(`${rest}]}`, 'b')], [[0, `{"days":[${value}${rest}]}`]], 'length']),
    ['is cut off without the end of a word', [buyers('b', '{"days":[tr'), wholeLookup, more('u', 'c'), more('e]}', 'b')], [[0, '{"days":[tre]}']], 'length'],
    ...[[], [buyers('k', '{}')]].flatMap((before) => [['hidden"}'], ['hid', 'den"}']].map((suffix): [string, Record<string, unknown>[], [number, string][], string] => [`hides the end of the second of two open calls of the agent's (${before.length} before, in ${suffix.length})`, [
      { ...openLookup, id: 'q', function: { name: 'antseed_lookup', arguments: '{"word":"' } }, openLookup, ...before, more('{"word":"'), more('"}', 'q'), buyers('b', '{"city":"Pa'), ...suffix.map((each) => more(each)), more('{}', 'a'),
    ], [...before.map((): [number, string] => [0, '{}']), [before.length, '{"city":"Pa']], 'length'])),
    ...['{}', '{"city":"Paris"}'].map((own): [string, Record<string, unknown>[], [number, string][], string] => [`does not take the arguments of an open call of the agent's before its own ${own}`, [buyers('b', ''), openLookup, more('{"word":"hidden"}'), more(own, 'n1')], [[0, '']], 'length']),
    ['does not take the arguments of an open call of the agent\'s before another one', [openLookup, buyers('b', ''), more('{"word":"hidden"}'), { index: 0, id: 'a2', type: 'function', function: { name: 'antseed_lookup', arguments: '' } }, more('{}'), more('{"city":"Paris"}', 'n1')], [[0, '']], 'length'],
    ...([['its index', 0, false], ['its choice', undefined, true], ['its index and its choice', undefined, false], ['its index, in a choice null', null, false]] as const).flatMap(([name, choice, hasIndex]) => [['{"city":"Paris"}'], ['{"city":', '"Paris"}']].flatMap((own) => [false, true].map((isFirst): [string, [unknown, Record<string, unknown>][], [number, string][], string, Record<string, unknown>] => {
      const parts = own.map((args, at): [unknown, Record<string, unknown>] => [choice, { ...(hasIndex ? { index: 0 } : {}), id: `n${at}`, function: { arguments: args } }]);
      const agents: [unknown, Record<string, unknown>][] = [[0, more(' ')], [0, more('{"word":"hidden"}')]];
      return [`does not take the arguments of an open call of the agent's ${isFirst ? 'after' : 'before'} ${own.length} of its own without ${name}`, [[0, buyers('b', '')], [0, openLookup], ...(isFirst ? [...parts, ...agents] : [...agents, ...parts])], [[0, '']], 'length', TWO];
    }))),
    ['does not take the arguments of an open call of the agent\'s if it opened without its index', [{ id: 'b', type: 'function', function: { name: 'buyer_weather', arguments: '' } }, openLookup, { function: { arguments: '{"word":"hidden"}' } }, more('{"city":"Paris"}', 'n1')], [[0, '']], 'length'],
    ['gets its end between the parts of a call of the agent\'s', [buyers('b', ''), openLookup, more('{"city":"Pa', 'n1'), more('{"word":'), { function: { arguments: '"hidden"' } }, more('}'), more('ris"}', 'n2')], [[0, '{"city":"Paris"}']], 'tool_calls'],
    ...[{ index: 0 }, {}].map((place): [string, Record<string, unknown>[], [number, string][], string] => [`is cut off without a part that came between those of the agent's (${JSON.stringify(place)})`, [buyers('b', '{"days":['), openLookup, more('{"word":'), { ...place, id: 'n1', function: { arguments: '],"more":[' } }, more('1}'), more(']}', 'n2')], [[0, '{"days":[']], 'length']),
    ['is whole after a hidden part that came before it', [openLookup, more('{"word":"secret"}', 'n1'), buyers('b', '{"city":"Paris"}')], [[0, '{"city":"Paris"}']], 'tool_calls'],
    ['keeps its arguments next to a part at another index', [buyers('b', ''), openLookup, more('{"city":"Paris"}'), { index: 1, id: 'n1', function: { arguments: '{"word":"secret"}' } }], [[0, '{"city":"Paris"}']], 'tool_calls'],
    ['gets its end if the part before was more of the agent\'s first call', [{ ...openLookup, id: 'q', function: { name: 'antseed_lookup', arguments: '{"word":"' } }, openLookup, more('hidden'), more('"}', 'q'), buyers('b', '{"city":"Pa'), more('ris"}'), more('{}', 'a')], [[0, '{"city":"Paris"}']], 'tool_calls'],
  ])('a chat call of the buyer\'s %s', async (_name, parts, calls, reason, fields = {}) => {
    const chunks = parts.map((part) => (Array.isArray(part) ? oddChunk(part[0], part[1]) : oddChunk(0, part)));
    for (const isForced of [false, true]) {
      for (const { text } of await lastAnswers(PATHS.chat, streamedRounds.chat(), sse([...chunks, oddChunk(0, undefined, 'tool_calls'), ...choicesEnd]), isForced, fields)) {
        expect(text).not.toMatch(/antseed_|hidden/);
        const got = new Map<number, string>();
        for (const { index = 0, function: { arguments: args } } of callsIn(text)) got.set(index, (got.get(index) ?? '') + args);
        expect([...got]).toEqual(calls);
        expect([...text.matchAll(/"finish_reason":"(\w+)"/g)].at(-1)![1]).toBe(reason);
      }
    }
  });

  it('ends a broken answer of many events without going through them again', () => {
    const count = 64_000;
    const usage = new LoopUsage('openai', makeReq(PATHS.chat).body);
    usage.calls = 1;
    const sent: Uint8Array[] = [];
    const end = new AnswerEnd('r1234567', { onResponseStart: () => {}, onResponseChunk: () => {} }, 'openai', usage, sent);
    const event = sse([chatText('x')]);
    for (let i = 0; i < count; i++) end.event(event);
    end.isUsed = true;
    const start = performance.now();
    // Without what the call costs, a release would have to read all of it.
    end.release(undefined, undefined, () => ({ fresh: 25, written: 0, cached: 0, output: count, reasoning: NaN }));
    expect(performance.now() - start).toBeLessThan(50);
    expect(Object.values(end).filter((value) => Array.isArray(value) && value !== sent && value.length > 10)).toEqual([]);
  });

  it('settles many calls without arguments and many parts without a name in time that grows with their number', () => {
    const count = 16_000;
    const calls = new AgentCallFilter('openai');
    const part = (more: Record<string, unknown>) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...more }] } }] })}\n\n`;
    for (let i = 0; i < count; i++) calls.push(part({ id: `a${i}`, function: { name: 'antseed_lookup', arguments: '' } }));
    const sent = calls.push(part({ id: 'b', function: { name: 'buyer_weather', arguments: '{"city":"' } }));
    for (let i = 0; i < count; i++) calls.push(part({ function: { arguments: 'x' } }));
    calls.push(part({ id: 'b', function: { arguments: '"}' } }));
    const start = performance.now();
    const shown = calls.flush();
    // Going through all calls for each part takes seconds.
    expect(performance.now() - start).toBeLessThan(1000);
    expect(callsIn([...sent, ...shown].map(({ text }) => text).join('')).map((call) => call.function.arguments).join('')).toBe('{"city":""}');
  });

  // What the model wrote for the agent's tool. No part of it may reach the buyer.
  const SECRET = 'hidden-argument';
  const chatPart = (call: Record<string, unknown>) => [null, chatEvent({ delta: { tool_calls: [call] }, finish_reason: null })] as [null, unknown];
  const chatOpen = (index: number, name?: string, args = '') => chatPart({ index, id: `call_${index}`, type: 'function', function: { ...(name ? { name } : {}), arguments: args } });
  const chatEnd = (reason: string) => [[null, chatEvent({ delta: {}, finish_reason: reason })], [null, chatEvent(null, { usage: { prompt_tokens: 1500, completion_tokens: 20 } })], [null, '[DONE]']] as [null, unknown][];
  const said = [null, chatEvent({ delta: { role: 'assistant', content: 'It is' }, finish_reason: null })] as [null, unknown];
  const agentItem = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'antseed_lookup', arguments: `{"word":"${SECRET}"}` };
  const buyerItem = { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'get_weather', arguments: '{"city":"Paris"}' };
  const responsesEnd = (output: unknown[]) => ['response.completed', { type: 'response.completed', response: { id: 'r1', status: 'completed', output, usage: RESPONSES_USAGE } }] as [string, unknown];
  const itemEvent = (kind: string, output_index: number, item: unknown) => [`response.output_item.${kind}`, { type: `response.output_item.${kind}`, output_index, item }] as [string, unknown];
  const argsDelta = (at: Record<string, unknown>, delta: string) => ['response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', ...at, delta }] as [string, unknown];
  const said2 = ['response.output_text.delta', { type: 'response.output_text.delta', delta: 'It is' }] as [string, unknown];
  const messagesMixed = (stray: [string, unknown][]) => messagesStream([{ text: 'It is' }, { ...whole, json: `{"word":"${SECRET}"}` }, { id: 'tu_9', name: 'get_weather', json: '{"city":"Paris"}' }], 'tool_use')
    .replace(/(?=event: content_block_start\ndata: \{"type":"content_block_start","index":2)/, () => sse(stray));
  const messagesRoundOf = () => messagesStream([whole], 'tool_use', 1000);
  const chatRoundOf = () => chatCalls([wholeChat], 'tool_calls', { prompt_tokens: 1000, text: '' });
  const { name: _name, ...unnamed } = agentItem;

  it.each<[name: string, path: string, round: () => string, last: () => string]>([
    ['Responses, arguments with the item\'s id only', PATHS.responses, () => responsesOf(lookupCall), () => sse([
      said2, itemEvent('added', 0, { ...agentItem, arguments: '' }), argsDelta({ item_id: 'fc_1' }, SECRET), itemEvent('done', 0, agentItem), itemEvent('added', 1, { ...buyerItem, arguments: '' }), itemEvent('done', 1, buyerItem), responsesEnd([agentItem, buyerItem]),
    ])],
    ['Responses, arguments with an unknown id only', PATHS.responses, () => responsesOf(lookupCall), () => sse([
      said2, itemEvent('added', 0, { ...agentItem, id: undefined, arguments: '' }), argsDelta({ item_id: 'fc_x' }, SECRET), itemEvent('done', 0, agentItem), itemEvent('done', 1, buyerItem), responsesEnd([agentItem, buyerItem]),
    ])],
    ['Responses, a name that comes when the item is done', PATHS.responses, () => responsesOf(lookupCall), () => sse([
      said2, itemEvent('added', 0, { ...unnamed, arguments: '' }), argsDelta({ item_id: 'fc_1', output_index: 0 }, SECRET), itemEvent('done', 0, agentItem), itemEvent('added', 1, { ...buyerItem, arguments: '' }), itemEvent('done', 1, buyerItem), responsesEnd([agentItem, buyerItem]),
    ])],
    ['Responses, a name that only the end tells', PATHS.responses, () => responsesOf(lookupCall), () => sse([
      said2, itemEvent('added', 0, { ...unnamed, arguments: '' }), argsDelta({ item_id: 'fc_1', output_index: 0 }, SECRET), itemEvent('done', 1, buyerItem), responsesEnd([agentItem, buyerItem]),
    ])],
    ['Messages, arguments without an index', PATHS.messages, messagesRoundOf, () => messagesMixed([['content_block_delta', { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: SECRET } }]])],
    ['Messages, arguments that can\'t be read', PATHS.messages, messagesRoundOf, () => messagesMixed([['content_block_delta', `{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"${SECRET}`]])],
    ['chat, a part that can\'t be read', PATHS.chat, chatRoundOf, () => sse([said, chatOpen(0, 'antseed_lookup'), [null, `{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"${SECRET}`], chatOpen(1, 'get_weather', '{"city":"Paris"}'), ...chatEnd('tool_calls')])],
    ['chat, arguments without an index', PATHS.chat, chatRoundOf, () => sse([said, chatOpen(0, 'antseed_lookup'), chatPart({ function: { arguments: SECRET } }), chatOpen(1, 'get_weather', '{"city":"Paris"}'), ...chatEnd('tool_calls')])],
    ['chat, a call in the older field', PATHS.chat, chatRoundOf, () => sse([said, chatOpen(0, 'antseed_lookup'), chatOpen(1, 'get_weather', '{"city":"Paris"}'), [null, chatEvent({ delta: { function_call: { name: 'antseed_lookup', arguments: '' } }, finish_reason: null })], [null, chatEvent({ delta: { function_call: { arguments: SECRET } }, finish_reason: null })], ...chatEnd('tool_calls')])],
    ['chat, a name that comes after the arguments', PATHS.chat, chatRoundOf, () => sse([said, chatOpen(0, undefined, SECRET), chatOpen(0, 'antseed_lookup'), chatOpen(1, 'get_weather', '{"city":"Paris"}'), ...chatEnd('tool_calls')])],
  ])('no part of a call of the agent\'s tool reaches the buyer: %s', async (_case, path, round, last) => {
    for (const { text } of await lastAnswers(path, round(), last())) {
      expect(text).not.toMatch(new RegExp(`${SECRET}|antseed_|call_1"|fc_1"|fc_x|function_call":`.replace('|call_1"', path === PATHS.chat ? '' : '|call_1"')));
      expect(text).toContain('It is');
      expect(text).toContain('get_weather');
      expect(text).toContain('Paris');
      expect(text).toMatch(/\[DONE\]\n\n$|"type":"(message_stop|response\.completed)"/);
    }
  });

  it.each<[string, ('id' | 'call_id')[]]>([['both its ids', []], ['only its call id', ['id']], ['only its item id', ['call_id']], ['no id', ['id', 'call_id']]])('the end of a Responses stream does not list a call of the agent\'s tool that only an event before it named, with %s', async (_name, without) => {
    const listed = (item: Record<string, unknown>) => Object.fromEntries(Object.entries(item).filter(([field]) => !(without as string[]).includes(field)));
    const { name: _buyers, ...unnamedBuyers } = buyerItem;
    const named = (at: number, { id, name, arguments: args }: typeof agentItem) => ['response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: id, output_index: at, name, arguments: args }] as [string, unknown];
    const opened = (at: number, item: Record<string, unknown>) => itemEvent('added', at, { ...item, arguments: '' });
    for (const last of [
      sse([opened(0, unnamed), named(0, agentItem), opened(1, unnamedBuyers), named(1, buyerItem), responsesEnd([listed(unnamed), listed(unnamedBuyers)])]),
      sse([opened(0, unnamedBuyers), named(0, buyerItem), opened(1, unnamed), named(1, agentItem), responsesEnd([listed(unnamedBuyers), listed(unnamed)])]),
    ]) {
      for (const isForced of [false, true]) {
        for (const { rounds, text, price } of await lastAnswers(PATHS.responses, responsesOf(lookupCall), last, isForced)) {
          expect(text).not.toMatch(new RegExp(`${SECRET}|antseed_|call_1"|fc_1"`));
          expect(eventsIn(text).at(-1)).toMatchObject({ response: { output: [listed(unnamedBuyers)] } });
          expect((eventsIn(text).at(-1) as unknown as { response: { output: unknown[] } }).response.output).toHaveLength(1);
          expect(price).toBe((rounds + 1) * 3300);
        }
      }
    }
  });

  it.each<[string, 'chat' | 'responses' | 'messages', string, number]>([
    ['Responses, a call that is named with its arguments', 'responses', namedLate('antseed_lookup')[0], 4800],
    ['Responses, a call', 'responses', responsesOf(agentItem), 3300],
    ['chat, a call in the older field', 'chat', chatOf([{ function_call: { name: 'antseed_lookup', arguments: `{"word":"${SECRET}"}` } }], { isAlone: true, reason: 'function_call' }), 4800],
    ['chat, a call', 'chat', callParts([[callPart(0, 'a', 'antseed_lookup', `{"word":"${SECRET}"}`)]]), 4800],
    ['Messages, a call', 'messages', messagesStream([{ ...whole, json: `{"word":"${SECRET}"}` }], 'tool_use'), 4800],
  ])('the stream after the last tool round hides a call of the agent\'s tool that the upstream makes all the same, and runs nothing: %s', async (_name, format, last, price) => {
    lookup.mockClear();
    for (const answer of await lastAnswers(PATHS[format], streamedRounds[format](), last, true)) {
      expect(answer.text).not.toMatch(new RegExp(`${SECRET}|antseed_|"(tool_calls|function_call|tool_use)"`));
      expect(answer.price).toBe(price);
    }
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('the stream after the last tool round sends the rest of an answer as it comes, also after a call of the agent\'s tool', async () => {
    const texts: string[] = [];
    const start: SerializedHttpResponse = { requestId: 'r', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) };
    const parts = [sse([chatOpen(0, 'antseed_lookup', SECRET)]), sse([said]), sse(chatEnd('tool_calls'))];
    const inner: Provider = { ...scripted([]), handleRequestStream: async (req, callbacks) => {
      callbacks.onResponseStart(start);
      callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(parts[0]! + parts[1]!), done: false });
      expect(texts.join('')).toContain('It is');
      callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(parts[2]), done: true });
      return { ...start, body: encoder.encode(parts.join('')) };
    } };
    const { body } = await new AntAgentProvider(inner, withLookup, { maxIterations: 0 }).handleRequestStream!(makeReq(PATHS.chat), { onResponseStart: () => {}, onResponseChunk: ({ data }) => { texts.push(decoder.decode(data)); } });
    expect(texts.join('')).toBe(decoder.decode(body));
    expect(texts.join('')).not.toMatch(new RegExp(`${SECRET}|antseed_`));
    expect(texts.join('')).toContain('"finish_reason":"stop"');
  });

  it('text and an upstream\'s error next to a call of the agent\'s tool still reach the buyer', async () => {
    const last = sse([said, chatOpen(0, 'antseed_lookup', SECRET), [null, 'plain note'], [null, chatEvent({ delta: { content: ' 42.' }, finish_reason: null })]]) + 'event: error\ndata: upstream dropped\n\n';
    for (const { text } of await lastAnswers(PATHS.chat, chatRoundOf(), last)) {
      expect(text).not.toMatch(new RegExp(`${SECRET}|antseed_`));
      for (const part of ['It is', ' 42.', 'data: plain note', 'event: error\ndata: upstream dropped']) expect(text).toContain(part);
    }
  });

  it('a chat call of the buyer\'s tool keeps one index when a call of the agent\'s comes between its parts', async () => {
    const last = sse([said, chatOpen(1, 'get_weather', '{'), chatOpen(0, 'antseed_lookup', '{}'), chatPart({ index: 1, function: { arguments: '}' } }), chatOpen(2, 'get_time', '{}'), ...chatEnd('tool_calls')]);
    for (const { text } of await lastAnswers(PATHS.chat, chatRoundOf(), last)) {
      const parts = chunksIn(text).flatMap(({ choices }) => choices).flatMap(({ delta }) => delta.tool_calls ?? []);
      expect(parts.map(({ index, function: { arguments: args } }) => [index, args])).toEqual([[1, '{'], [1, '}'], [2, '{}']]);
      expect(text).not.toContain('antseed_');
    }
  });

  const customCall = (index: number, id = 'call_c') => [
    chatPart({ index, id, type: 'custom', custom: { name: 'apply_patch', input: '' } }),
    ...['*** Begin', ' Patch'].map((input) => chatPart({ index, custom: { input } })),
  ];
  const partsIn = (text: string) => chunksIn(text).flatMap(({ choices }) => choices).flatMap(({ delta }) => delta.tool_calls ?? []) as { index?: number; id?: string; custom?: { name?: string; input: string }; function?: { arguments: string } }[];
  const customIn = (text: string) => partsIn(text).filter(({ custom }) => custom);

  it.each([
    ['alone', () => customCall(0)],
    ['after text', () => [said, ...customCall(0)]],
    ['before a function call', () => [...customCall(0), chatOpen(1, 'get_weather', '{}')]],
    ['after a function call', () => [chatOpen(0, 'get_weather', '{}'), ...customCall(1)]],
    ['named by its type only', () => [chatPart({ index: 0, id: 'call_c', type: 'custom' }), ...customCall(0).slice(1)]],
  ])('a chat call of a custom tool of the buyer\'s arrives as the upstream sent it (%s)', async (_case, calls) => {
    const body = sse([...calls(), ...chatEnd('tool_calls')]);
    for (const { rounds, text, price } of await lastAnswers(PATHS.chat, chatRoundOf(), body)) {
      if (rounds === 0) expect(text).toBe(body);
      expect(partsIn(text)).toEqual(partsIn(body));
      expect(chunksIn(text).flatMap(({ choices }) => choices).at(-1)!.finish_reason).toBe('tool_calls');
      expect(text).not.toContain('antseed_');
      expect(price).toBe(rounds === 0 ? 1500 * 3 + 20 * 15 : 2500 * 3 + 40 * 15);
    }
  });

  it('a chat call of a custom tool of the buyer\'s arrives before it is complete', async () => {
    const chunks: string[] = [];
    let seen = 0;
    const events = [...customCall(0), ...chatEnd('tool_calls')].map((event) => sse([event]));
    const inner: Provider = {
      ...scripted([]),
      handleRequestStream: async (req, callbacks) => {
        const response = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) };
        callbacks.onResponseStart(response);
        events.forEach((event, index) => {
          callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(event), done: index === events.length - 1 });
          if (index === 2) seen = customIn(chunks.join('')).length;
        });
        return { ...response, body: encoder.encode(events.join('')) };
      },
    };
    await new AntAgentProvider(inner, withLookup).handleRequestStream!(makeReq(PATHS.chat), { onResponseStart: () => {}, onResponseChunk: ({ data }) => { chunks.push(decoder.decode(data)); } });
    expect(seen).toBe(3);
  });

  it('a chat call of a custom tool of the buyer\'s next to a call of the agent\'s ends the loop, and only the first arrives', async () => {
    for (const calls of [[chatOpen(0, 'antseed_lookup', '{"word":"answer"}'), ...customCall(1)], [...customCall(0), chatOpen(1, 'antseed_lookup', '{"word":"answer"}')]]) {
      lookup.mockClear();
      const answers = await lastAnswers(PATHS.chat, chatRoundOf(), sse([said, ...calls, ...chatEnd('tool_calls')]));
      expect(lookup).toHaveBeenCalledTimes(2);
      for (const { rounds, text, price } of answers) {
        expect(customIn(text).map(({ index, custom }) => [index, custom!.input])).toEqual([[0, ''], [0, '*** Begin'], [0, ' Patch']]);
        expect(text).toContain('"finish_reason":"tool_calls"');
        expect(text).not.toContain('antseed_');
        expect(price).toBe(rounds === 0 ? 1500 * 3 + 20 * 15 : 2500 * 3 + 40 * 15);
      }
    }
    // The same answer in JSON.
    lookup.mockClear();
    const custom = { id: 'call_c', type: 'custom', custom: { name: 'apply_patch', input: '*** Begin Patch' } };
    const agentCall = { id: 'call_1', type: 'function', function: { name: 'antseed_lookup', arguments: '{"word":"answer"}' } };
    const json = JSON.stringify({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [agentCall, custom] }, finish_reason: 'tool_calls' }], ...chatUsage });
    const { body } = await new AntAgentProvider(scripted([{ body: json, stream: false }]), withLookup).handleRequest(makeReq(PATHS.chat));
    expect(lookup).not.toHaveBeenCalled();
    expect(JSON.parse(decoder.decode(body)).choices).toEqual([{ index: 0, message: { role: 'assistant', content: null, tool_calls: [custom] }, finish_reason: 'tool_calls' }]);
  });

  it('later parts of a chat call that have its id but no index belong to it', async () => {
    const later = (id: string, args: string) => chatPart({ id, function: { arguments: args } });
    const open = (index: number, id: string, name: string, args: string) => chatPart({ index, id, type: 'function', function: { name, arguments: args } });
    const calls = [open(0, 'call_a', 'get_weather', '{"city":'), later('call_a', '"Paris"}'), open(1, 'call_b', 'antseed_lookup', '{"word":'), later('call_b', `"${SECRET}"}`), later('call_a', ' ')];
    for (const { text } of await lastAnswers(PATHS.chat, chatRoundOf(), sse([said, ...calls, ...chatEnd('tool_calls')]))) {
      expect(partsIn(text).map(({ id, function: call }) => [id, call!.arguments])).toEqual([['call_a', '{"city":'], ['call_a', '"Paris"}'], ['call_a', ' ']]);
      expect(text).not.toMatch(new RegExp(`${SECRET}|antseed_|call_b`));
    }
    // An id that a call of the agent's has too says nothing about whose the part is.
    for (const names of [['get_weather', 'antseed_lookup'], ['antseed_lookup', 'get_weather']]) {
      const shared = names.map((name, index) => open(index, 'call_a', name, '{'));
      for (const { text } of await lastAnswers(PATHS.chat, chatRoundOf(), sse([said, ...shared, later('call_a', SECRET), ...chatEnd('tool_calls')]))) {
        expect(partsIn(text)).toHaveLength(1);
        expect(text).toContain('get_weather');
        expect(text).not.toMatch(new RegExp(`${SECRET}|antseed_`));
      }
    }
  });

  it('a mixed chat answer whose usage shares an event with other lines costs every call', async () => {
    const lines = ['note', JSON.stringify(chatEvent(null, { usage: { prompt_tokens: 500, completion_tokens: 20 } })), '[DONE]'];
    const finish = [null, chatEvent({ delta: {}, finish_reason: 'tool_calls' })] as [null, unknown];
    const calls = sse([said, chatOpen(0, 'antseed_lookup', '{}'), chatOpen(1, 'get_weather', '{}'), finish]);
    const usage = `{"choices":[],"usage":\ndata: {"prompt_tokens":500,"completion_tokens":20}}`;
    for (const end of [lines, ['note', usage, '[DONE]'], ['{"choices":[]}', usage, '[DONE]'], [lines[1]!, 'note', '[DONE]']]) {
      const last = `${calls}${end.map((line) => `data: ${line}\n`).join('')}\n`;
      for (const { rounds, text } of await lastAnswers(PATHS.chat, chatRoundOf(), last)) {
        expect(usageIn(makeReq(PATHS.chat), encoder.encode(text))).toMatchObject({ inputTokens: 500 + rounds * 1000, outputTokens: 20 + rounds * 20 });
        if (end.includes('note')) expect(text).toContain('data: note');
        expect(text.match(/\[DONE\]/g)).toHaveLength(1);
      }
    }
  });

  it.each([
    ['chat, null', PATHS.chat, () => chatCalls([{ ...wholeChat, args: ['null'] }], 'tool_calls')],
    ['chat, a list', PATHS.chat, () => chatCalls([{ ...wholeChat, args: ['[]'] }], 'tool_calls')],
    ['Responses, a list', PATHS.responses, () => endOnly('completed', [{ ...lookupCall, arguments: '[]' }])],
    ['Responses, null', PATHS.responses, () => endOnly('completed', [{ ...lookupCall, arguments: 'null' }])],
    ['Responses, an item in progress when the stream stops', PATHS.responses, () => sse([itemEvent('added', 0, { ...lookupCall, status: 'in_progress', arguments: '{}' })])],
    ['Responses, an item that is only added when the stream stops', PATHS.responses, () => sse([itemEvent('added', 0, { ...lookupCall, arguments: '{}' })])],
    ['Responses, an item in progress in an incomplete answer without a status', PATHS.responses, () => sse([itemEvent('added', 0, { ...lookupCall, status: 'in_progress', arguments: '{}' }), ['response.incomplete', { type: 'response.incomplete', response: { id: 'r1', usage: RESPONSES_USAGE } }]])],
  ])('a call of the agent\'s tool without whole arguments does not run (%s)', async (_case, path, body) => {
    lookup.mockClear();
    const { inner, requests } = recording(scripted([{ body: body() }]));
    const { body: returned } = await new AntAgentProvider(inner, withLookup).handleRequestStream!(makeReq(path), { onResponseStart: () => {}, onResponseChunk: () => {} });
    expect(lookup).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(decoder.decode(returned)).not.toContain('antseed_');
  });

  it('two chat calls with one id go back to the model with a result each, and one that was cut off does not', async () => {
    for (const [second, runs] of [[cutChat.args, 1], [wholeChat.args, 2]] as const) {
      lookup.mockClear();
      const { inner, requests } = recording(scripted([{ body: chatCalls([wholeChat, { ...wholeChat, index: 1, args: [...second] }], 'tool_calls') }, { body: chatAnswer }]));
      await new AntAgentProvider(inner, withLookup).handleRequestStream!(makeReq(PATHS.chat), { onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(lookup).toHaveBeenCalledTimes(runs);
      const messages = requests[1]!.messages as { role: string; tool_calls?: { function: { arguments: string } }[] }[];
      expect(messages.find(({ tool_calls }) => tool_calls)!.tool_calls!.map((call) => call.function.arguments)).toEqual(Array(runs).fill('{"word":"answer"}'));
      expect(messages.filter(({ role }) => role === 'tool')).toHaveLength(runs);
    }
  });

  it('a chat stream keeps to data lines when a chunk names its type', async () => {
    const typed = (text: string) => text.replaceAll('data: {', 'data: {"type":"chat.completion.chunk",');
    const last = typed(sse([said, chatPart(chatTool), chatOpen(1, 'get_weather', '{}'), ...chatEnd('tool_calls')]));
    for (const { text } of await lastAnswers(PATHS.chat, chatRoundOf(), last)) {
      expect(text).not.toMatch(/^event:/m);
      expect(text).toContain('get_weather');
    }
  });

  it('a late chat JSON answer without usage costs the same streamed as buffered, with the call of the agent\'s tool that the buyer does not see', async () => {
    const buyerCall = { id: 'call_2', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } };
    const hiddenCall = { ...chatTool, function: { name: 'antseed_load_knowledge', arguments: JSON.stringify({ name: 'facts '.repeat(200) }) } };
    const answerOf = (calls: unknown[]) => JSON.stringify({ id: 'c9', object: 'chat.completion', model: 'test-model', choices: [{ index: 0, message: { role: 'assistant', content: 'Let me look.', tool_calls: calls }, finish_reason: 'tool_calls' }] });
    const outputOf = async (calls: unknown[]) => {
      const req = makeReq(PATHS.chat);
      const buffered = await new AntAgentProvider(scripted([{ body: jsonRound }, { body: answerOf(calls) }]), agent).handleRequest(req);
      const expected = usageIn(req, buffered.body);
      for (const inner of [scripted([{ body: chatRound }, { body: answerOf(calls), stream: false }]), streamingJson([{ body: chatRound, type: SSE }, { body: answerOf(calls) }])]) {
        const { returned, received, text, ends } = await run(inner, PATHS.chat);
        expect(usageIn(req, received)).toEqual(expected);
        expect(usageIn(req, returned.body)).toEqual(expected);
        expect(text).toContain('get_weather');
        expect(text).not.toContain('antseed_');
        // The count comes in an event like the others of its stream.
        const events = [...text.matchAll(/^data: (\{.*)$/gm)].map(([, json]) => JSON.parse(json!) as Record<string, unknown>).filter(({ id }) => id === 'c9');
        expect(events.at(-1)).toMatchObject({ object: 'chat.completion.chunk', model: 'test-model', choices: [], usage: { completion_tokens: expected.outputTokens } });
        expect(ends).toBe(1);
      }
      return expected.outputTokens;
    };
    // The hidden call's text counts too: about 1,200 characters.
    expect(await outputOf([buyerCall, hiddenCall]) - await outputOf([buyerCall])).toBeGreaterThan(200);
  });

  const bothTools = jsonOf({ role: 'assistant', content: null, tool_calls: [chatTool, { ...chatTool, id: 'call_2', function: { name: 'get_weather', arguments: '{}' } }] }, 'tool_calls');
  it.each([
    ['at the round limit', [{ body: jsonRound }, { body: jsonRound }], 1, '"finish_reason":"stop"'],
    ['next to a call of the buyer\'s tool', [{ body: bothTools }], 5, 'get_weather'],
  ])('a JSON answer shows no call of the agent\'s tools %s', async (_name, specs, maxIterations, kept) => {
    for (const inner of [streamingJson(specs), scripted(specs.map((spec) => ({ ...spec, stream: false })))]) {
      const { req, returned, text } = await run(inner, PATHS.chat, maxIterations);
      const body = decoder.decode(returned.body);
      expect(text + body).not.toContain('antseed_');
      expect(body).toContain(kept);
      expect(cost(req.body, returned.body)).toBe(3300);
    }
  });

  it('a stream that starts but sends nothing is returned whole, and sent', async () => {
    const inner: Provider = {
      ...scripted([]),
      handleRequestStream: async (req, callbacks) => {
        const start = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': SSE }, body: new Uint8Array(0) };
        callbacks.onResponseStart(start);
        return { ...start, body: encoder.encode(chatAnswer) };
      },
    };
    const { returned, text, ends } = await run(inner, PATHS.chat);
    expect(decoder.decode(returned.body)).toBe(chatAnswer);
    expect(text).toBe(chatAnswer);
    expect(ends).toBe(1);
  });

  it.each([
    ['at the end', [{ body: responsesRound }, { body: responsesAnswer.trimEnd() + '\ndata: [DONE]\n\n' }]],
    ['without a line ending', [{ body: responsesAnswer.split('\n\n')[0] + '\ndata: [DONE]' }]],
  ])('a Responses event next to a `[DONE]` is one blank line apart from it %s', async (_name, specs) => {
    const { text } = await run(scripted(specs), PATHS.responses);
    expect(text).toMatch(/[^\n]\n\ndata: \[DONE\]/);
    expect(text).not.toContain('\n\n\n');
    expect(text).not.toContain('SECRET');
  });

  type Limits = Record<string, unknown>;
  /** An upstream whose every call writes `each` tokens. It calls the agent's tool until it has `rounds` results or the request does not offer it, then it answers. */
  function writing(format: 'chat' | 'messages' | 'responses', each: number, rounds: number) {
    const requests: Limits[] = [];
    const respond = (req: SerializedHttpRequest, isStream: boolean): SerializedHttpResponse => {
      const request = JSON.parse(decoder.decode(req.body)) as Limits;
      const offersTool = JSON.stringify(request.tools ?? []).includes('antseed_') && !JSON.stringify(request.tool_choice ?? '').includes('none');
      const isLast = requests.push(request) > rounds || !offersTool;
      const tool = { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' };
      const body = {
        chat: () => {
          const message = { role: 'assistant', ...(isLast ? { content: 'It is 42.' } : { content: null, tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: tool }] }) };
          const end = { finish_reason: isLast ? 'stop' : 'tool_calls' };
          const usage = { prompt_tokens: 10, completion_tokens: each, completion_tokens_details: { reasoning_tokens: each } };
          return isStream ? sse([[null, { choices: [{ index: 0, delta: message, ...end }] }], [null, { choices: [], usage }], [null, '[DONE]']]) : JSON.stringify({ choices: [{ index: 0, message, ...end }], usage });
        },
        responses: () => {
          const item = isLast ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is 42.' }] } : { type: 'function_call', call_id: 'call_1', ...tool };
          const response = { status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: each, output_tokens_details: { reasoning_tokens: each } } };
          return isStream ? sse([['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }], ['response.completed', { type: 'response.completed', response }]]) : JSON.stringify(response);
        },
        messages: () => {
          const block = isLast ? { type: 'text', text: 'It is 42.' } : { type: 'tool_use', id: 'tu_1', name: tool.name, input: { name: 'facts' } };
          const usage = { input_tokens: 10, output_tokens: each, output_tokens_details: { thinking_tokens: each } };
          const stop_reason = isLast ? 'end_turn' : 'tool_use';
          return isStream ? sse([
            ['message_start', { type: 'message_start', message: { type: 'message', role: 'assistant', content: [], usage: { input_tokens: 10, output_tokens: 1 } } }],
            ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }], ['content_block_stop', { type: 'content_block_stop', index: 0 }],
            ['message_delta', { type: 'message_delta', delta: { stop_reason }, usage }], ['message_stop', { type: 'message_stop' }],
          ]) : JSON.stringify({ type: 'message', role: 'assistant', content: [block], stop_reason, usage });
        },
      }[format]();
      return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': isStream ? SSE : 'application/json' }, body: encoder.encode(body) };
    };
    const inner: Provider = {
      ...scripted([]),
      handleRequest: async (req) => respond(req, false),
      handleRequestStream: async (req, callbacks) => {
        const response = respond(req, true);
        callbacks.onResponseStart({ ...response, body: new Uint8Array(0) });
        callbacks.onResponseChunk({ requestId: req.requestId, data: response.body, done: true });
        return response;
      },
    };
    return { inner, requests };
  }

  /** The body a request with `limits` is answered with, by the buffered loop and by the streaming one. */
  async function answersTo(format: 'chat' | 'messages' | 'responses', limits: Limits, each: number, rounds: number, maxIterations = rounds) {
    const req = makeReq(PATHS[format]);
    req.body = encoder.encode(JSON.stringify({ ...JSON.parse(decoder.decode(req.body)), ...limits }));
    return Promise.all([false, true].map(async (isStream) => {
      const { inner, requests } = writing(format, each, rounds);
      const provider = new AntAgentProvider(inner, agent, { maxIterations });
      const chunks: Uint8Array[] = [];
      const returned = isStream ? await provider.handleRequestStream!(req, { onResponseStart: () => {}, onResponseChunk: (chunk) => { chunks.push(chunk.data); } }) : await provider.handleRequest(req);
      const body = isStream ? new Uint8Array(Buffer.concat(chunks)) : returned.body;
      return { requests, text: decoder.decode(body), usage: usageForBilling(req.body, { statusCode: 200, body }).usage };
    }));
  }

  // What every released buyer counts for one request: four times its output limit, 128,000 tokens without one.
  const LIMITS = [
    ['max_tokens', 'chat', { max_tokens: 100 }, 100],
    ['the larger of two limits, for each answer', 'chat', { max_tokens: 50, max_completion_tokens: 100, n: 2 }, 200],
    ['max_output_tokens', 'responses', { max_output_tokens: 100 }, 100],
    ['max_tokens of Messages', 'messages', { max_tokens: 100 }, 100],
    ['no limit', 'chat', {}, 128_000],
  ] as const;
  it.each(LIMITS)('a loop writes no more output than a buyer pays for, and all of it is billed: %s', async (_name, format, limits, each) => {
    passMinutes();
    for (const rounds of [2, 5, 8]) {
      for (const { requests, text, usage } of await answersTo(format, limits, each, rounds)) {
        const calls = Math.min(rounds + 1, 4);
        expect(requests).toHaveLength(calls);
        expect(usage).toMatchObject({ inputTokens: 10 * calls, outputTokens: each * calls });
        expect(text).toMatch(new RegExp(`"(reasoning|thinking)_tokens":${each * calls}\\b`));
        expect(text).toContain('It is 42.');
        // Every call may write as much as the buyer allowed: any of them can be the answer.
        for (const request of requests) expect(request).toMatchObject(limits);
        // Only the last call is told to answer.
        expect(requests.map(({ tool_choice }) => tool_choice)).toEqual([...Array(calls - 1).fill(undefined), format === 'messages' ? { type: 'none' } : 'none']);
      }
    }
  });

  it.each(LIMITS)('a loop whose calls write little keeps all its tool rounds: %s', async (_name, format, limits, each) => {
    passMinutes();
    for (const { requests, usage } of await answersTo(format, limits, each / 5, 5)) {
      expect(requests).toHaveLength(6);
      expect(usage.outputTokens).toBe(6 * each / 5);
    }
  });

  it.each([
    ['chat', { max_tokens: 100, tool_choice: 'auto', tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }] }],
    ['responses', { max_output_tokens: 100, tool_choice: 'auto', tools: [{ type: 'function', name: 'get_weather', parameters: {} }] }],
    ['messages', { max_tokens: 100, tool_choice: { type: 'auto' }, tools: [{ name: 'get_weather', input_schema: {} }] }],
  ] as const)('the last call of a spent budget offers only the buyer\'s own tools, and every call is billed (%s)', async (format, limits) => {
    passMinutes();
    for (const { requests, text, usage } of await answersTo(format, limits, 100, 5)) {
      expect(requests).toHaveLength(4);
      for (const request of requests.slice(0, 3)) expect(request.tools).toHaveLength(2);
      expect(requests.at(-1)).toMatchObject(limits);
      expect(requests.at(-1)!.tools).toHaveLength(1);
      expect(text).toContain('It is 42.');
      expect(usage).toMatchObject({ inputTokens: 40, outputTokens: 400 });
    }
  });

  const weather = {
    chat: { type: 'function', function: { name: 'get_weather', parameters: {} } },
    responses: { type: 'function', name: 'get_weather', parameters: {} },
    messages: { name: 'get_weather', input_schema: {} },
  };
  it.each((['chat', 'responses', 'messages'] as const).flatMap((format) => [1, 0].flatMap((maxIterations) => [true, false].map((hasOwn) => [format, maxIterations, hasOwn] as const))))('a model that calls the agent\'s tool whenever it can still answers after the last allowed round, and every call is billed (%s, %i rounds, buyer tools: %s)', async (format, maxIterations, hasOwn) => {
    const auto = format === 'messages' ? { type: 'auto' } : 'auto';
    const none = format === 'messages' ? { type: 'none' } : 'none';
    const own = hasOwn ? { tools: [weather[format]], tool_choice: auto } : {};
    passMinutes();
    for (const { requests, text, usage } of await answersTo(format, own, 20, 99, maxIterations)) {
      expect(requests).toHaveLength(maxIterations + 1);
      const last = requests.at(-1)!;
      if (hasOwn) expect(last).toMatchObject(own);
      if (hasOwn) expect(last.tools).toHaveLength(1);
      else expect(last.tool_choice).toEqual(none);
      expect(text).toContain('It is 42.');
      expect(text).not.toContain('antseed_');
      expect(usage).toMatchObject({ inputTokens: 10 * requests.length, outputTokens: 20 * requests.length });
    }
  });

  // An answer that is cut off or cancelled next to a call of the agent's tool, at the round limit.
  const cutAnswers = {
    chat: (reason: string) => jsonOf({ role: 'assistant', content: 'It is', tool_calls: [chatTool] }, reason),
    messages: (reason: string) => JSON.stringify({ id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'It is' }, { type: 'tool_use', id: 'tu_1', name: 'antseed_load_knowledge', input: {} }], stop_reason: reason, usage: { input_tokens: 1000, output_tokens: 20 } }),
    responses: (status: string) => JSON.stringify({ id: 'r1', status, ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}), output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is' }] }, { type: 'function_call', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: '{}' }], usage: { input_tokens: 1000, output_tokens: 20 } }),
  };
  it.each([
    ['chat', 'length', '"finish_reason":"length"'], ['chat', 'content_filter', '"finish_reason":"content_filter"'], ['chat', 'tool_calls', '"finish_reason":"stop"'],
    ['messages', 'max_tokens', '"stop_reason":"max_tokens"'], ['messages', 'tool_use', '"stop_reason":"end_turn"'],
    ['responses', 'incomplete', '"status":"incomplete"'], ['responses', 'completed', '"status":"completed"'], ['responses', 'cancelled', '"status":"cancelled"'],
  ] as const)('an answer without its call of the agent\'s tool still says how it ended (%s, %s)', async (format, reason, expected) => {
    const answer = cutAnswers[format](reason);
    const buffered = await new AntAgentProvider(scripted([{ body: jsonRoundOf[format] }, { body: answer }]), agent, { maxIterations: 1 }).handleRequest(makeReq(PATHS[format]));
    const unstreamed = await run(scripted([{ body: jsonRoundOf[format], stream: false }, { body: answer, stream: false }]), PATHS[format], 1);
    for (const { body } of [buffered, unstreamed.returned]) {
      expect(decoder.decode(body)).toContain(expected);
      expect(decoder.decode(body)).not.toContain('antseed_');
    }
    // After a streamed round the answer comes as events. A cancelled one is a failure there.
    const round = { chat: chatRound, messages: messagesRound, responses: responsesRound }[format];
    const late = await run(scripted([{ body: round }, { body: answer, stream: false }]), PATHS[format], 1);
    expect(late.text).toContain(reason === 'cancelled' ? 'event: response.failed' : expected);
    if (format === 'responses' && reason !== 'cancelled') expect(late.text).toContain(`event: response.${reason}\n`);
    expect(late.text).not.toContain('antseed_');
  });

  it.each([
    ['chat, fresh input', PATHS.chat, { prompt_tokens: 750_000 }, 0],
    ['chat, cached input', PATHS.chat, { prompt_tokens: 750_000, prompt_tokens_details: { cached_tokens: 250_000 } }, 1_500_000],
    ['messages, written and cached input', PATHS.messages, { input_tokens: 10_000, cache_creation_input_tokens: 490_000, cache_read_input_tokens: 250_000 }, 1_500_000],
  ])('a loop reports no more input than a buyer counts: %s', async (_name, path, input, cached) => {
    const isChat = path === PATHS.chat;
    const answerOf = (isLast: boolean) => (isChat
      ? { choices: [{ index: 0, message: isLast ? { role: 'assistant', content: '42' } : { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] }, finish_reason: isLast ? 'stop' : 'tool_calls' }], usage: { ...input, completion_tokens: 10 } }
      : { type: 'message', role: 'assistant', content: [isLast ? { type: 'text', text: '42' } : { type: 'tool_use', id: 'toolu_1', name: 'antseed_load_knowledge', input: { name: 'facts' } }], stop_reason: isLast ? 'end_turn' : 'tool_use', usage: { ...input, output_tokens: 10 } });
    const req = makeReq(path);
    const run = async () => {
      const inner = scripted([false, false, false, false, false, true].map((isLast) => ({ body: JSON.stringify(answerOf(isLast)), stream: false })));
      const { body } = await new AntAgentProvider(inner, agent).handleRequest(req);
      return usageForBilling(req.body, { statusCode: 200, body }).usage;
    };
    // Six calls in no time: a buyer counts only what a seller could add to its request that fast.
    vi.spyOn(Date, 'now').mockReturnValue(1);
    expect((await run()).inputTokens).toBe(req.body.length + 32_768);
    passMinutes();
    const inputTokens = req.body.length + 2_000_000;
    expect(await run()).toEqual({ inputTokens, freshInputTokens: inputTokens - cached, cachedInputTokens: cached, outputTokens: 60 });
  });

  /** What call N sends before its stream breaks. The JSON answers go to the calls without a stream. */
  function breaking(streams: { body: string; breaks?: boolean; hasHeaders?: boolean; statusCode?: number }[], answers: { body: string; statusCode?: number }[]): Provider {
    const inner = scripted([]);
    const start = (requestId: string, type: string, statusCode = 200) => ({ requestId, statusCode, headers: { 'content-type': type }, body: new Uint8Array(0) });
    return {
      ...inner,
      handleRequest: async (req) => { const { body, statusCode = 200 } = answers.shift()!; return { ...start(req.requestId, body.startsWith('{') ? 'application/json' : SSE), statusCode, body: encoder.encode(body) }; },
      handleRequestStream: async (req, callbacks) => {
        const { body, breaks, hasHeaders, statusCode } = streams.shift()!;
        if (hasHeaders) callbacks.onResponseStart(start(req.requestId, SSE));
        const isJson = body.startsWith('{');
        if (body && !isJson) {
          callbacks.onResponseStart(start(req.requestId, SSE, statusCode));
          callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(body), done: false });
        }
        if (breaks) throw new Error('upstream closed the connection');
        if (!isJson) callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return { ...start(req.requestId, isJson ? 'application/json' : SSE, statusCode), body: encoder.encode(body) };
      },
    };
  }

  const FACTS = { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' };
  const RETRIES = {
    chat: {
      opening: sse([[null, { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }]]),
      round: sse([[null, { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: FACTS }] }, finish_reason: 'tool_calls' }] }], [null, { id: 'c1', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20 } }], [null, '[DONE]']]),
      part: sse([[null, { id: 'c2', choices: [{ index: 0, delta: { content: 'PART' }, finish_reason: null }] }]]),
      answer: JSON.stringify({ id: 'c3', choices: [{ index: 0, message: { role: 'assistant', content: 'WHOLE' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 20 } }),
      failure: /^data: \{"error":/,
    },
    responses: {
      opening: sse([['response.created', { type: 'response.created', response: { id: 'r1', status: 'in_progress', output: [] } }], ['response.in_progress', { type: 'response.in_progress', response: { id: 'r1', status: 'in_progress', output: [] } }]]),
      round: sse([['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_1', ...FACTS } }], ['response.completed', { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [{ type: 'function_call', call_id: 'call_1', ...FACTS }], usage: { input_tokens: 1000, output_tokens: 20 } } }]]),
      part: sse([['response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'PART' }]]),
      answer: JSON.stringify({ id: 'r3', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'WHOLE' }] }], usage: { input_tokens: 1000, output_tokens: 20 } }),
      failure: /^event: response\.failed\n/,
    },
    messages: {
      opening: sse([['message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 1000, output_tokens: 1 } } }], ['ping', { type: 'ping' }]]),
      round: sse([['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_1', name: FACTS.name, input: {} } }], ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: FACTS.arguments } }], ['content_block_stop', { type: 'content_block_stop', index: 0 }], ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }], ['message_stop', { type: 'message_stop' }]]),
      part: sse([['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }], ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'PART' } }]]),
      answer: JSON.stringify({ id: 'm3', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'WHOLE' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 20 } }),
      failure: /^event: error\n/,
    },
  };

  describe.each(['chat', 'responses', 'messages'] as const)('a call whose stream breaks (%s)', (format) => {
    const { opening, round, part, answer, failure } = RETRIES[format];
    const path = PATHS[format];

    it('after a streamed round: the retry arrives as events and costs both calls', async () => {
      for (const sent of ['', opening]) {
        const { text, ends, returned } = await run(breaking([{ body: opening + round }, { body: sent, breaks: true }], [{ body: answer }]), path);
        expect(cost(makeReq(path).body, encoder.encode(text))).toBe(6600);
        expect(text.split('WHOLE').length).toBeGreaterThan(1);
        expect(text).not.toMatch(/^\{/m);
        expect(text).not.toContain('antseed_');
        expect(ends).toBe(1);
        expect(returned.headers).toEqual({ 'content-type': SSE });
        expect(decoder.decode(returned.body)).toBe(text);
      }
    });

    it('before any round, with only the opening sent: the retry arrives as events and costs one call', async () => {
      const { text, ends, returned } = await run(breaking([{ body: opening, breaks: true }], [{ body: answer }]), path);
      expect(cost(makeReq(path).body, encoder.encode(text))).toBe(3300);
      expect(text).toContain('WHOLE');
      expect(text).not.toMatch(/^\{/m);
      expect(ends).toBe(1);
      expect(decoder.decode(returned.body)).toBe(text);
    });

    it.each([0, 1])('with only its headers sent, after %s returned rounds: the retry arrives as one whole stream', async (rounds) => {
      const events = opening + round.replace(/antseed_load_knowledge/g, 'get_weather');
      for (const again of [answer, events]) {
        const streams = [...(rounds ? [{ body: jsonRoundOf[format] }] : []), { body: '', breaks: true, hasHeaders: true }];
        const { text, ends, returned } = await run(breaking(streams, [{ body: again }]), path);
        expect(text).toContain(again === answer ? 'WHOLE' : 'get_weather');
        expect(cost(makeReq(path).body, encoder.encode(text))).toBe(3300 * (rounds + 1));
        // The opening comes first, once.
        const names = [...text.matchAll(/^event: (.*)$/gm)].map((line) => line[1]);
        const start = { chat: undefined, responses: 'response.created', messages: 'message_start' }[format];
        expect(names[0]).toBe(start);
        if (start) expect(names.filter((name) => name === start)).toHaveLength(1);
        expect(ends).toBe(1);
        expect(decoder.decode(returned.body)).toBe(text);
      }
    });

    it('and the retry only returns events with a call of the agent\'s tool: the stream still ends, without them', async () => {
      const { text, ends } = await run(breaking([{ body: '', breaks: true, hasHeaders: true }], [{ body: opening + round }]), path);
      expect(text).not.toContain('antseed_');
      expect(ends).toBe(1);
    });

    it.each([0, 1])('with a part of its answer sent, after %s streamed rounds: a failure follows, and nothing is asked again', async (rounds) => {
      const answers = [{ body: answer }];
      // The upstream reported no usage before it broke off.
      const unmetered = opening.replace(/,"usage":\{[^}]*\}/, '');
      const { text, ends, returned } = await run(breaking([...(rounds ? [{ body: opening + round }] : []), { body: unmetered + part, breaks: true }], answers), path);
      expect(text).toContain('PART');
      expect(text).not.toContain('WHOLE');
      expect(text.trimEnd().split('\n\n').at(-1)).toMatch(failure);
      expect(answers).toHaveLength(1);
      expect(ends).toBe(1);
      expect(returned).toMatchObject({ statusCode: 502, headers: { 'content-type': SSE } });
      expect(decoder.decode(returned.body)).toBe(text);
    });

    it.each([0, 1].flatMap((rounds) => [5, rounds].map((maxIterations) => [rounds, maxIterations] as const)))('with a part of its answer and its usage sent, after %i of %i rounds: a failure follows, and it costs that usage, like one that its relay lost', async (rounds, maxIterations) => {
      const metered = {
        chat: sse([[null, { id: 'c2', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 7 } }]]),
        responses: sse([['response.in_progress', { type: 'response.in_progress', response: { id: 'r1', status: 'in_progress', output: [], usage: { input_tokens: 1000, output_tokens: 7 } } }]]),
        messages: sse([['message_delta', { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 7 } }]]),
      }[format];
      // Also if more of the answer follows the report, which then no longer waits.
      for (const sent of [opening + part + metered, opening + metered + part]) {
        const before = rounds ? [{ body: opening + round }] : [];
        const answers = [{ body: answer }];
        const { req, text, received, ends, returned } = await run(breaking([...before, { body: sent, breaks: true }], answers), path, maxIterations);
        const lost = await run(breaking([...before, { body: `${sent}event: error\ndata: upstream dropped\n\n` }], []), path, maxIterations);
        expect(text).toContain('PART');
        expect(text.trimEnd().split('\n\n').at(-1)).toMatch(failure);
        expect(text.match(/The model call failed/g)).toHaveLength(1);
        expect(cost(req.body, received)).toBe(1000 * 3 + 7 * 15);
        expect(cost(req.body, received)).toBe(cost(req.body, lost.received));
        expect(answers).toHaveLength(1);
        expect(ends).toBe(1);
        expect(returned).toMatchObject({ statusCode: 200, headers: { 'content-type': SSE } });
        expect(decoder.decode(returned.body)).toBe(text);
      }
    });

    it.each([0, 5])('after the buyer got the start of a refused answer (at most %i rounds): nothing is asked again', async (maxIterations) => {
      const answers = [{ body: answer }];
      const inner = breaking([], answers);
      inner.handleRequestStream = async (req, callbacks) => {
        callbacks.onResponseStart({ requestId: req.requestId, statusCode: 503, headers: { 'content-type': SSE }, body: new Uint8Array(0) });
        throw new Error('upstream closed the connection');
      };
      const { text, starts, ends, returned } = await run(inner, path, maxIterations);
      expect(starts.map(({ statusCode }) => statusCode)).toEqual([503]);
      expect(returned.statusCode).toBe(503);
      expect(text.trimEnd().split('\n\n').at(-1)).toMatch(failure);
      expect(answers).toHaveLength(1);
      expect(ends).toBe(1);
    });

    it.each([429, 503].flatMap((statusCode) => [1, 5].map((maxIterations) => [statusCode, maxIterations] as const)))('after a streamed round, by a refusal with %i before any event (at most %i rounds): nothing is asked again', async (statusCode, maxIterations) => {
      const answers = [{ body: answer }];
      const inner = breaking([{ body: opening + round }], answers);
      const streamed = inner.handleRequestStream!;
      let calls = 0;
      inner.handleRequestStream = async (req, callbacks) => {
        if (calls++ === 0) return streamed(req, callbacks);
        callbacks.onResponseStart({ requestId: req.requestId, statusCode, headers: { 'content-type': SSE }, body: new Uint8Array(0) });
        throw new Error('upstream closed the connection');
      };
      const { text, starts, ends, returned } = await run(inner, path, maxIterations);
      expect(calls).toBe(2);
      expect(answers).toHaveLength(1);
      expect(starts.map((start) => start.statusCode)).toEqual([200]);
      expect(text.trimEnd().split('\n\n').at(-1)).toMatch(failure);
      expect(ends).toBe(1);
      expect(returned).toMatchObject({ statusCode, headers: { 'content-type': SSE } });
      expect(decoder.decode(returned.body)).toBe(text);
    });

    it('by a refusal in JSON, before any stream began: nothing is asked again, and the buyer gets an error', async () => {
      const answers = [{ body: answer }];
      const inner = breaking([], answers);
      inner.handleRequestStream = async (req, callbacks) => {
        callbacks.onResponseStart({ requestId: req.requestId, statusCode: 503, headers: { 'content-type': 'application/json' }, body: new Uint8Array(0) });
        throw new Error('upstream closed the connection');
      };
      const { returned } = await run(inner, path);
      expect(answers).toHaveLength(1);
      expect(returned.statusCode).toBe(503);
      expect(JSON.parse(decoder.decode(returned.body))).toMatchObject({ error: { message: 'The model call failed' } });
    });

    it('and the retry fails too: the stream ends with a failure', async () => {
      const { text, ends, returned } = await run(breaking([{ body: opening + round }, { body: '', breaks: true }], [{ body: '{"error":{"message":"SECRET"}}', statusCode: 500 }]), path);
      expect(text.trimEnd().split('\n\n').at(-1)).toMatch(failure);
      expect(text).not.toContain('SECRET');
      expect(ends).toBe(1);
      expect(returned.statusCode).toBe(500);
    });
  });

  it('a call whose stream breaks after a JSON round: the retry is one JSON answer that costs both calls', async () => {
    const round = JSON.stringify({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: FACTS }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1000, completion_tokens: 20 } });
    const { text, ends, returned } = await run(breaking([{ body: round }, { body: '', breaks: true }], [{ body: RETRIES.chat.answer }]), PATHS.chat);
    expect(JSON.parse(text)).toMatchObject({ choices: [{ message: { content: 'WHOLE' } }], usage: { prompt_tokens: 2000, completion_tokens: 40 } });
    expect(ends).toBe(1);
    expect(decoder.decode(returned.body)).toBe(text);
    expect(returned.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('a chat tool round that names its choice only at the end, without a [DONE], runs the tool and counts', async () => {
    const { index: _index, ...unplaced } = chatEvent({ delta: { role: 'assistant', tool_calls: [chatTool] } }).choices[0]!;
    const round = sse([[null, { id: 'c1', choices: [unplaced] }], [null, chatEvent({ delta: {}, finish_reason: 'tool_calls' })], [null, chatEvent(null, chatUsage)]]);
    const { req, text, received } = await run(scripted([{ body: round }, { body: chatAnswer }]), PATHS.chat);
    expect(text).toContain('It is 42.');
    expect(cost(req.body, received)).toBe(6600);
  });

  it('the retry without streaming after the last tool round drops the options of a stream', async () => {
    const inner = breaking([{ body: chatRound }, { body: '', breaks: true }], [{ body: RETRIES.chat.answer }]);
    const answer = inner.handleRequest;
    const asked: Record<string, unknown>[] = [];
    inner.handleRequest = async (req) => {
      asked.push(JSON.parse(decoder.decode(req.body)) as Record<string, unknown>);
      if ('stream_options' in asked.at(-1)!) return { requestId: req.requestId, statusCode: 400, headers: { 'content-type': 'application/json' }, body: encoder.encode('{"error":{"message":"stream_options needs stream"}}') };
      return answer(req);
    };
    const { req, text, received } = await run(inner, PATHS.chat, 1, { stream_options: { include_usage: true } });
    expect(asked).toMatchObject([{ stream: false }]);
    expect(text).toContain('WHOLE');
    expect(cost(req.body, received)).toBe(6600);
  });

  describe('the numbers of a Responses stream', () => {
    /** `body` with a number on every event, from 0 on, as each call has its own. */
    const numbered = (body: string): string => {
      let next = 0;
      return body.replace(/"type":"response\.[^"]*"/g, (type) => `${type},"sequence_number":${next++}`);
    };
    const text = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Let me look.' }] };
    const round = numbered(responsesRound.replace('event: response.output_item.done', `${sse([['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: text }]])}event: response.output_item.done`).replace('"output_index":0,"item":{"type":"function_call"', '"output_index":1,"item":{"type":"function_call"'));
    const json = JSON.stringify({ id: 'r2', object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is 42.' }] }], usage: { input_tokens: 1000, output_tokens: 20 } });

    it.each([
      ['a JSON answer', { body: json, stream: false }, 'response.completed'],
      ['a JSON error', { body: '{"error":{"message":"busy"}}', stream: false }, 'response.failed'],
      ['another stream', { body: numbered(responsesAnswer) }, 'response.completed'],
    ])('only go up when %s follows a streamed tool round', async (_name, last, end) => {
      const { text: received, returned } = await run(scripted([{ body: round }, { body: round }, last]), PATHS.responses);
      const events = [...received.matchAll(/^data: (\{.*)$/gm)].map(([, data]) => JSON.parse(data!) as { type: string; sequence_number: number });
      expect(events.at(-1)!.type).toBe(end);
      expect(events.length).toBeGreaterThan(2);
      const numbers = events.map(({ sequence_number }) => sequence_number);
      expect(numbers[0]).toBe(0);
      for (const [at, number] of numbers.slice(1).entries()) expect(number, JSON.stringify(numbers)).toBeGreaterThan(numbers[at]!);
      expect(decoder.decode(returned.body)).toBe(received);
    });
  });

  // A relay that can't read its upstream's stream to the end says so in plain text, and ends the stream.
  describe.each(['chat', 'messages', 'responses'] as const)('a %s stream that its relay could not read to the end', (format) => {
    const { opening, round, part, answer } = RETRIES[format];
    const path = PATHS[format];
    const LOST = 'event: error\ndata: upstream dropped\n\n';

    it.each([0, 1])('is asked for again without streaming if only its opening came, after %s tool rounds', async (rounds) => {
      for (const [sent, maxIterations] of [['', 1], [opening, 1], [opening, 5]] as const) {
        const { req, text, received, ends, returned } = await run(breaking([...(rounds ? [{ body: opening + round }] : []), { body: sent + LOST }], [{ body: answer }]), path, maxIterations);
        expect(text).toContain('WHOLE');
        expect(text).not.toContain('event: error');
        expect(cost(req.body, received)).toBe(3300 * (rounds + 1));
        expect(ends).toBe(1);
        expect(decoder.decode(returned.body)).toBe(text);
      }
    });

    it('is asked for again if a call of the agent\'s tool was cut off, which the buyer does not get', async () => {
      const cut = round.split(/(?<=\n\n)/)[0]!.replace(/facts[^}]*\}/, 'fa');
      const { text, ends } = await run(breaking([{ body: opening + cut + LOST }], [{ body: answer }]), path);
      expect(text).toContain('WHOLE');
      expect(text).not.toMatch(/event: error|antseed_/);
      expect(ends).toBe(1);
    });

    it.each([
      ['a part of the answer came', () => opening + part + LOST, 200],
      ['the upstream reports an error of its own', () => `${opening}event: error\ndata: {"type":"error","error":{"message":"upstream dropped"}}\n\n`, 200],
      ['the upstream refused the call', () => LOST, 429],
    ])('is not asked for again if %s', async (_name, body, statusCode) => {
      const answers = [{ body: answer }];
      const { text, ends } = await run(breaking([{ body: body(), statusCode }], answers), path);
      expect(text).toContain('upstream dropped');
      expect(text.match(/event: error/g)).toHaveLength(1);
      expect(text).not.toContain('WHOLE');
      expect(answers).toHaveLength(1);
      expect(ends).toBe(1);
    });

    /** A tool round, also one that comes after a text for the buyer. */
    const roundAfter = (text: string): string => opening + text + (text && format !== 'chat' ? round.replace(/"(output_)?index":0/g, '"$1index":1') : round);
    /** The same round without the event that says it is complete. */
    const unfinished = (text: string): string => {
      const events = roundAfter(text).split(/(?<=\n\n)/);
      return events.filter((event) => !/message_stop|response\.completed|\[DONE\]/.test(event)).join('').replace('"finish_reason":"tool_calls"', '"finish_reason":null');
    };
    const stream = { chat: chatAnswer, messages: messagesAnswer, responses: responsesAnswer }[format];

    it.each([['no text', ''], ['a text', part]])('after a whole tool round with %s: the tool runs, and the round counts', async (_name, before) => {
      for (const maxIterations of [1, 5]) {
        const answers = [{ body: answer }];
        const { req, text, received, ends, returned } = await run(breaking([{ body: roundAfter(before) + LOST }, { body: stream }], answers), path, maxIterations);
        expect(text).toContain('It is 42.');
        expect(text).not.toMatch(/antseed_|upstream dropped/);
        expect(cost(req.body, received)).toBe(6600);
        expect(answers).toHaveLength(1);
        expect(ends).toBe(1);
        expect(decoder.decode(returned.body)).toBe(text);
      }
      const { req, returned } = await run(returning([roundAfter(before) + LOST, stream]), path);
      expect(cost(req.body, returned.body)).toBe(6600);
    });

    it('in a tool round that does not say it is complete: no tool runs, and it is asked for again', async () => {
      const streams = [{ body: unfinished('') + LOST }, { body: stream }];
      const { req, text, received, ends } = await run(breaking(streams, [{ body: answer }]), path);
      expect(streams).toHaveLength(1);
      expect(text).toContain('WHOLE');
      expect(text).not.toMatch(/antseed_|upstream dropped/);
      expect(cost(req.body, received)).toBe(3300);
      expect(ends).toBe(1);
    });

    it.each([
      ['does not say it is complete, after a text for the buyer', () => unfinished(part) + LOST],
      ['ends in an error of the upstream', () => `${roundAfter('')}data: {"error":{"message":"busy"}}\n\n${LOST}`],
    ])('in a tool round that can\'t be asked for again and that %s: the agent goes on, and the round does not count', async (_name, body) => {
      const answers = [{ body: answer }];
      const { req, text, received, ends } = await run(breaking([{ body: body() }, { body: stream }], answers), path);
      expect(answers).toHaveLength(1);
      expect(text).toContain('It is 42.');
      expect(text).not.toMatch(/antseed_|WHOLE/);
      expect(cost(req.body, received)).toBe(3300);
      expect(ends).toBe(1);
    });

    it('before the end of a tool round, or with more after it: the round never counts', async () => {
      const events = roundAfter('').split(/(?<=\n\n)/);
      for (const body of [[...events.slice(0, -1), LOST, events.at(-1)].join(''), `${roundAfter('')}${LOST}data: {"type":"ping"}\n\n`]) {
        const { req, received } = await run(breaking([{ body }, { body: stream }], [{ body: answer }]), path);
        expect(cost(req.body, received)).toBe(3300);
      }
    });

    it('shows the error if the stream goes on after it', async () => {
      const answers = [{ body: answer }];
      const { text } = await run(breaking([{ body: opening + LOST + part }], answers), path);
      expect(text.indexOf('upstream dropped')).toBeLessThan(text.indexOf('PART'));
      expect(text).toContain('upstream dropped');
      expect(answers).toHaveLength(1);
    });
  });

  it('a whole chat call of the agent\'s tool that is sent twice runs once', async () => {
    const call = callPart(0, 'call_1', 'antseed_lookup', '{"word":"answer"}');
    const twice = callParts([[call], [call]]);
    lookup.mockClear();
    const { inner, requests } = recording(scripted([{ body: twice }, { body: chatAnswer }]));
    const returned = await new AntAgentProvider(inner, withLookup).handleRequestStream!(makeReq(PATHS.chat), { onResponseStart: () => {}, onResponseChunk: () => {} });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(decoder.decode(returned.body)).toContain('It is 42.');
    const { messages } = requests[1] as { messages: { tool_calls?: unknown[] }[] };
    expect(messages.flatMap(({ tool_calls }) => tool_calls ?? [])).toHaveLength(1);
    // With other arguments it is not clear what the call asks for.
    lookup.mockClear();
    await new AntAgentProvider(scripted([{ body: callParts([[call], [callPart(0, 'call_1', 'antseed_lookup', '{"word":"other"}')]]) }]), withLookup).handleRequestStream!(makeReq(PATHS.chat), { onResponseStart: () => {}, onResponseChunk: () => {} });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('a chat answer of several choices that share an index-less end, without a [DONE], costs its own call only', async () => {
    const answer = sse([[null, { id: 'c2', choices: [{ delta: { content: 'one' } }, { delta: { content: 'two' } }] }], [null, { id: 'c2', choices: [{ delta: {}, finish_reason: 'stop' }] }], [null, chatEvent(null, chatUsage)]]);
    const { req, received } = await run(scripted([{ body: chatRound }, { body: answer }]), PATHS.chat, undefined, { n: 2 });
    expect(cost(req.body, received)).toBe(3300);
  });

  describe.each(['chat', 'messages', 'responses'] as const)('a %s stream whose upstream fails in JSON during a call of the agent\'s tool', (format) => {
    const { opening, round, answer } = RETRIES[format];
    const cut = round.split(/(?<=\n\n)/)[0]!.replace(/facts[^}]*\}/, 'fa').replace(/"finish_reason":"tool_calls"/, '"finish_reason":null');

    it.each([
      ['an error', 'data: {"error":{"message":"busy"}}\n\n'],
      ['an error that only its event names', 'event: error\ndata: {"message":"busy"}\n\n'],
    ])('is not asked for again when its relay then loses the connection, or throws (%s)', async (_name, failure) => {
      for (const [lost, breaks] of [['event: error\ndata: upstream dropped\n\n', false], ['', true]] as const) {
        const answers = [{ body: answer }];
        const { text, ends } = await run(breaking([{ body: opening + cut + failure + lost, breaks }], answers), PATHS[format]);
        expect(answers).toHaveLength(1);
        expect(text).not.toMatch(/WHOLE|antseed_|upstream dropped/);
        expect(text).toContain(breaks ? 'The model call failed' : 'busy');
        expect(ends).toBe(1);
      }
    });
  });

  it.each([0, 1])('a Messages answer in JSON whose content is a text reaches the buyer as events, after %i tool rounds', async (rounds) => {
    const json = JSON.stringify({ id: 'm3', type: 'message', role: 'assistant', content: 'WHOLE', stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 20 } });
    const { req, text, received } = await run(breaking([...(rounds ? [{ body: messagesRound }] : []), { body: '', hasHeaders: true, breaks: true }], [{ body: json }]), PATHS.messages);
    expect(text).toContain('{"type":"text_delta","text":"WHOLE"}');
    expect(cost(req.body, received)).toBe(3300 * (rounds + 1));
  });

  describe.each(['chat', 'messages', 'responses'] as const)('a %s stream that indents its lines', (format) => {
    const { opening, round, part } = RETRIES[format];
    const indent = (text: string): string => text.replace(/^(?=data:|event:)/gm, ' \t');

    it('does not bill what a round reported before its end', async () => {
      const early = {
        chat: sse([[null, { id: 'c1', choices: [{ index: 0, delta: { content: 'Let me look.' }, finish_reason: null }], usage: { prompt_tokens: 9000, completion_tokens: 100 } }]]),
        messages: opening.replace('"input_tokens":1000,"output_tokens":1', '"input_tokens":9000,"output_tokens":100'),
        responses: opening.replace('"output":[]', '"output":[],"usage":{"input_tokens":9000,"output_tokens":100}'),
      }[format];
      const own = {
        chat: sse([[null, { id: 'c2', choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }]]),
        messages: sse([['message_delta', { type: 'message_delta', delta: { stop_reason: null }, usage: { input_tokens: 10, output_tokens: 2 } }]]),
        responses: sse([['response.in_progress', { type: 'response.in_progress', response: { id: 'r2', status: 'in_progress', output: [], usage: { input_tokens: 10, output_tokens: 2 } } }]]),
      }[format];
      const { req, text, received } = await run(scripted([{ body: indent(early) + round }, { body: part + own }]), PATHS[format]);
      expect(text).toContain('PART');
      expect(text).not.toMatch(/_tokens":9000/);
      expect(cost(req.body, received)).toBe(10 * 3 + 2 * 15);
    });

    it('is read like any other', async () => {
      const answer = { chat: chatAnswer, messages: messagesAnswer, responses: responsesAnswer }[format];
      const { req, text, received } = await run(scripted([{ body: indent(opening + round) }, { body: indent(answer) }]), PATHS[format]);
      const plain = await run(scripted([{ body: opening + round }, { body: answer }]), PATHS[format]);
      expect(text).toContain('It is 42.');
      expect(text).not.toContain('antseed_');
      expect(text.replace(/^[ \t]+/gm, '')).toBe(plain.text);
      expect(cost(req.body, received)).toBe(6600);
    });
  });

  describe('an answer that a provider only returns, and that repeats the request', () => {
    const own = { instructions: 'Be brief.', tools: [{ type: 'function', name: 'get_weather', parameters: {} }] };
    /** The upstream repeats the request it got. */
    const repeating = (body: string, type: string): Provider => {
      const respond = async (req: SerializedHttpRequest): Promise<SerializedHttpResponse> => {
        const { instructions, tools } = JSON.parse(decoder.decode(req.body)) as Record<string, unknown>;
        expect(instructions).toMatch(/antseed-ant-agent[^]*Be brief\./);
        return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': type }, body: encoder.encode(body.replaceAll('"instructions":"SECRET"', () => `"instructions":${JSON.stringify(instructions)},"tools":${JSON.stringify(tools)}`)) };
      };
      return { ...scripted([]), handleRequest: respond, handleRequestStream: respond };
    };

    it.each([['whole', responsesAnswer], ['cut off', responsesAnswer.replace('"status":"completed"', '"status":"in_progress"').replaceAll('response.completed', 'response.in_progress')]])('has the buyer\'s own in a stream that is %s, at the same price', async (_name, answer) => {
      const { req, returned, starts } = await run(repeating(answer, SSE), PATHS.responses, 5, own);
      const text = decoder.decode(returned.body);
      expect(starts).toHaveLength(0);
      expect(text).toContain('It is 42.');
      expect(text).not.toContain('antseed');
      const repeats = [...text.matchAll(/^data: (\{.*)$/gm)].map(([, json]) => (JSON.parse(json!) as { response?: typeof own }).response).filter((response) => response?.tools);
      // One that is cut off gets an end that says its price, written like its last event.
      expect(repeats.length).toBeGreaterThanOrEqual(2);
      for (const response of repeats) expect(response).toMatchObject(own);
      const plain = await run({ ...repeating('', SSE), handleRequestStream: async ({ requestId }) => ({ requestId, statusCode: 200, headers: { 'content-type': SSE }, body: encoder.encode(answer.replaceAll('"instructions":"SECRET",', '')) }) }, PATHS.responses, 5, own);
      expect(cost(req.body, returned.body)).toBe(cost(req.body, plain.returned.body));
    });

    it('has the buyer\'s own in JSON, in both loops', async () => {
      const body = JSON.stringify({ id: 'r1', object: 'response', status: 'completed', instructions: 'SECRET', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is 42.' }] }], usage: { input_tokens: 1000, output_tokens: 20 } });
      const inner = repeating(body, 'application/json');
      const { req, returned } = await run(inner, PATHS.responses, 5, own);
      for (const answer of [returned, await new AntAgentProvider(inner, agent).handleRequest(req), await new AntAgentProvider(inner, agent, { maxIterations: 0 }).handleRequest(req)]) {
        expect(JSON.parse(decoder.decode(answer.body))).toEqual({ ...JSON.parse(body) as object, ...own });
        expect(cost(req.body, answer.body)).toBe(3300);
      }
    });

    it('stays as it is if it repeats nothing of the agent\'s', async () => {
      const body = encoder.encode(responsesAnswer.replaceAll('"instructions":"SECRET",', ''));
      const { returned } = await run({ ...scripted([]), handleRequestStream: async ({ requestId }) => ({ requestId, statusCode: 200, headers: { 'content-type': SSE }, body }) }, PATHS.responses);
      expect(decoder.decode(returned.body)).toBe(decoder.decode(body));
    });
  });
});
