import { describe, expect, it } from 'vitest';
import { usageForBilling, type Provider, type SerializedHttpRequest, type SerializedHttpResponse } from '@antseed/node';
import { AntAgentProvider } from './provider.js';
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

  async function run(inner: Provider, path: string, maxIterations?: number) {
    const req = makeReq(path);
    const starts: SerializedHttpResponse[] = [];
    const chunks: Uint8Array[] = [];
    const returned = await new AntAgentProvider(inner, agent, { maxIterations }).handleRequestStream!(req, { onResponseStart: (start) => { starts.push(start); }, onResponseChunk: (chunk) => { chunks.push(chunk.data); } });
    const received = new Uint8Array(Buffer.concat(chunks));
    return { req, starts, returned, received, text: decoder.decode(received) };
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
  function streamingJson(specs: { body: string; type?: string; status?: number }[]): Provider {
    let i = 0;
    return {
      ...scripted([]),
      handleRequestStream: async (req, callbacks) => {
        const { body, type = 'application/json', status = 200 } = specs[i++]!;
        const start = { requestId: req.requestId, statusCode: status, headers: { 'Content-Type': type }, body: new Uint8Array(0) };
        callbacks.onResponseStart(start);
        const data = encoder.encode(body);
        callbacks.onResponseChunk({ requestId: req.requestId, data: data.slice(0, 9), done: false });
        callbacks.onResponseChunk({ requestId: req.requestId, data: data.slice(9), done: true });
        return { ...start, body: data };
      },
    };
  }
  const jsonOf = (message: unknown, finish_reason: string) => JSON.stringify({ id: 'c1', choices: [{ index: 0, message, finish_reason }], ...chatUsage });
  const jsonRound = jsonOf({ role: 'assistant', content: null, tool_calls: [chatTool] }, 'tool_calls');
  const jsonAnswer = jsonOf({ role: 'assistant', content: 'It is 42.' }, 'stop');
  const SSE = 'text/event-stream';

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

  it('a stream the provider returns without sending it stays whole', async () => {
    for (const [path, round, answer] of [[PATHS.chat, chatRound, chatAnswer], [PATHS.messages, messagesRound, messagesAnswer]] as const) {
      const bodies = [round, answer];
      const inner: Provider = { ...scripted([]), handleRequestStream: async (req) => ({ requestId: req.requestId, statusCode: 200, headers: {}, body: encoder.encode(bodies.shift()!) }) };
      const { returned, text } = await run(inner, path);
      expect(text).toBe('');
      expect(decoder.decode(returned.body)).toBe(answer);
    }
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

  it.each([['length', 6600], ['error', 0]])('a late chat JSON answer with an empty tool call list still ends with "%s"', async (reason, price) => {
    const { req, received, text } = await run(scripted([{ body: chatRound }, { body: jsonOf({ role: 'assistant', content: 'It is', tool_calls: [] }, reason), stream: false }]), PATHS.chat);
    expect(text).toContain(`"finish_reason":"${reason}"`);
    expect(text).not.toContain('"finish_reason":"stop"');
    if (price) expect(cost(req.body, received)).toBe(price);
    else expect(cost(req.body, received)).toBeLessThan(6600);
  });

  it('a Responses stream never gets a Messages event', async () => {
    const bodies = [responsesRound, responsesAnswer];
    const inner: Provider = {
      ...scripted([]),
      // The second answer comes whole with the start of its stream.
      handleRequestStream: async (req, callbacks) => {
        const body = encoder.encode(bodies.shift()!);
        const start = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': SSE }, body: new Uint8Array(0) };
        callbacks.onResponseStart(bodies.length === 0 ? { ...start, body } : start);
        callbacks.onResponseChunk({ requestId: req.requestId, data: bodies.length === 0 ? new Uint8Array(0) : body, done: true });
        return { ...start, body };
      },
    };
    expect((await run(inner, PATHS.responses)).text).not.toContain('message_delta');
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

  it('JSON streamed without a content type is returned as it was sent, so buyer and seller bill the same bytes', async () => {
    const answerOf = (block: unknown) => JSON.stringify({ id: 'm1', type: 'message', role: 'assistant', content: [block], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 20 } });
    const { returned, text } = await run(streamingJson([
      { body: answerOf({ type: 'tool_use', id: 'tu_1', name: 'antseed_load_knowledge', input: { name: 'facts' } }), type: '' },
      { body: answerOf({ type: 'text', text: 'It is 42.' }), type: '' },
    ]), PATHS.messages);
    expect(text).toContain('It is 42.');
    expect(decoder.decode(returned.body)).toBe(text);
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

  it('a stream that starts but sends nothing is returned whole', async () => {
    const inner: Provider = {
      ...scripted([]),
      handleRequestStream: async (req, callbacks) => {
        const start = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': SSE }, body: new Uint8Array(0) };
        callbacks.onResponseStart(start);
        return { ...start, body: encoder.encode(chatAnswer) };
      },
    };
    expect(decoder.decode((await run(inner, PATHS.chat)).returned.body)).toBe(chatAnswer);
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
});
