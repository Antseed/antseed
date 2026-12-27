import { describe, it, expect } from 'vitest';
import type { Provider, SerializedHttpRequest, SerializedHttpResponse } from '@antseed/node';
import { runAgentLoop, runAgentLoopStream, type AgentLoopOptions } from './agent-loop.js';
import { knowledgeTool } from './tools.js';
import type { AntAgentDefinition } from './loader.js';

type Json = Record<string, unknown>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const AGENT: AntAgentDefinition = {
  name: 'test-agent',
  persona: 'You are a social media advisor.',
  guardrails: ['Stay on topic.'],
  knowledge: [{ name: 'posting', description: 'Posting tips', content: 'Post daily.' }],
};
const AGENT_TOOLS = [knowledgeTool(AGENT.knowledge)];

const BUYER_TOOL = { type: 'function', name: 'get_weather', parameters: { type: 'object' } };
const ANSWER = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Final answer' }] };
const INTERNAL_CALL = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: '{"name":"posting"}' };

/** What the buyer sent, and what a Response object that answers it echoes. */
const BUYERS = [
  { buyer: 'sent none of the fields', sent: {}, echoed: { instructions: null, tools: [], tool_choice: 'auto' } },
  {
    buyer: 'sent their own fields',
    sent: { instructions: 'Be brief.', tools: [BUYER_TOOL], tool_choice: 'required' },
    echoed: { instructions: 'Be brief.', tools: [BUYER_TOOL], tool_choice: 'required' },
  },
];
const AGENTS = [{ agent: 'with tools', tools: AGENT_TOOLS }, { agent: 'without tools', tools: [] }];
const CASES = AGENTS.flatMap(agent => BUYERS.map(buyer => ({ ...agent, ...buyer })));

/** How a Response object echoes the request the upstream received. */
function echoOf(request: Json): Json {
  return { instructions: request.instructions ?? null, tools: request.tools ?? [], tool_choice: request.tool_choice ?? 'auto' };
}

function responseObject(output: unknown[], echo: Json, status = 'completed'): Json {
  return { id: 'resp_1', object: 'response', status, output, ...echo };
}

/** One upstream round: the body it answers with, given the request's echoed fields and the request. */
type Round = (echo: Json, request: Json) => string;

const wholeRound = (output: unknown[]): Round => echo => JSON.stringify(responseObject(output, echo));

const sse = (data: Json): string => `event: ${data.type as string}\ndata: ${JSON.stringify(data)}\n\n`;

function streamRound(output: Json[]): Round {
  return echo => [
    sse({ type: 'response.created', response: responseObject([], echo, 'in_progress') }),
    sse({ type: 'response.in_progress', response: responseObject([], echo, 'in_progress') }),
    ...output.flatMap((item, output_index) => [
      sse({ type: 'response.output_item.added', output_index, item }),
      sse({ type: 'response.output_item.done', output_index, item }),
    ]),
    sse({ type: 'response.completed', response: responseObject(output, echo) }),
  ].join('');
}

interface UpstreamOptions {
  contentType?: string;
  /** The stream breaks off, so the loop falls back to a request that does not stream. */
  streamFails?: boolean;
  /** Every stream after the first round's fails. */
  laterStreamFails?: boolean;
  /** How many of each stream's first bytes come with the response start. */
  startBytes?: number;
  /** A whole JSON answer comes with the response start and again as a chunk. */
  repeatsStart?: boolean;
  /** The whole answer comes with the response start, and no chunk follows. */
  onlyStart?: boolean;
  /** A whole JSON answer is only returned, with no callback, as for a response that does not stream. */
  onlyReturned?: boolean;
  /** What the last chunk holds. */
  lastChunk?: string;
  /** The status of the last round's answer. */
  lastStatus?: number;
}

/** An upstream that answers round by round and echoes the request it received. */
function upstream(rounds: Round[], options: UpstreamOptions = {}): { provider: Provider; requests: Json[]; answers: Uint8Array[] } {
  const requests: Json[] = [];
  const answers: Uint8Array[] = [];
  const answer = (req: SerializedHttpRequest): SerializedHttpResponse => {
    const request = JSON.parse(decoder.decode(req.body)) as Json;
    const body = encoder.encode(rounds[requests.length]!(echoOf(request), request));
    requests.push(request);
    answers.push(body);
    const statusCode = requests.length === rounds.length ? options.lastStatus ?? 200 : 200;
    return { requestId: req.requestId, statusCode, headers: { 'content-type': options.contentType ?? 'text/event-stream' }, body };
  };
  const provider: Provider = {
    name: 'fake',
    services: ['example-model'],
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    maxConcurrency: 1,
    getCapacity: () => ({ current: 0, max: 1 }),
    handleRequest: async (req) => answer(req),
    handleRequestStream: async (req, callbacks) => {
      if (options.streamFails || (options.laterStreamFails && requests.length > 0)) throw new Error('stream failed');
      const response = answer(req);
      if (options.onlyReturned && !/^(?:event|data):/.test(decoder.decode(response.body))) return response;
      const startBytes = options.startBytes ?? 0;
      callbacks.onResponseStart({ ...response, body: response.body.slice(0, startBytes) });
      // Network chunks end anywhere, also inside an event.
      const isWhole = decoder.decode(response.body).startsWith('{');
      if (isWhole && options.onlyStart) return response;
      const isRepeated = isWhole && options.repeatsStart;
      for (let at = isRepeated ? 0 : startBytes; at < response.body.length; at += 7) {
        callbacks.onResponseChunk({ requestId: req.requestId, data: response.body.slice(at, at + 7), done: false });
      }
      callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(options.lastChunk ?? ''), done: true });
      return response;
    },
  };
  return { provider, requests, answers };
}

function makeReq(body: Json, path = '/v1/responses'): SerializedHttpRequest {
  return { requestId: 'req-1', method: 'POST', path, headers: {}, body: encoder.encode(JSON.stringify({ input: [], ...body })) };
}

type Tools = typeof AGENT_TOOLS;

async function runWhole(provider: Provider, req: SerializedHttpRequest, tools: Tools, options?: AgentLoopOptions): Promise<string> {
  const response = await runAgentLoop(provider, req, () => ({ definition: AGENT, tools }), options);
  return decoder.decode(response.body);
}

async function runStream(provider: Provider, req: SerializedHttpRequest, tools: Tools, options?: AgentLoopOptions) {
  const received: Uint8Array[] = [];
  let doneCount = 0;
  const response = await runAgentLoopStream(provider, req, () => ({ definition: AGENT, tools }), {
    onResponseStart: (start) => { received.push(start.body); },
    onResponseChunk: (chunk) => {
      received.push(chunk.data);
      if (chunk.done) doneCount++;
    },
  }, options);
  return { text: received.map(data => decoder.decode(data)).join(''), returned: decoder.decode(response.body), doneCount };
}

const TERMINAL = ['response.completed', 'response.incomplete', 'response.failed', 'error'];

/** The events a client reads from a stream. Fails on anything that is not a whole, named event. */
function eventsIn(stream: string): Json[] {
  expect(stream.endsWith('\n\n')).toBe(true);
  return stream.slice(0, -2).split('\n\n').map((event) => {
    const [, name, data] = /^event: (\S+)\ndata: (.*)$/.exec(event) ?? expect.fail(`not an event: ${event}`);
    const payload = JSON.parse(data!) as Json;
    expect(payload.type).toBe(name);
    return payload;
  });
}

/** The Response objects in a stream, nested or flat, in order. */
function echoesIn(stream: string): Json[] {
  return stream.split('\n\n').filter(Boolean)
    .map(event => JSON.parse(event.split('\n').find(line => line.startsWith('data:'))!.slice(5)) as Json)
    .map(payload => (payload.response ?? payload) as Json)
    .filter(response => 'instructions' in response)
    .map(({ instructions, tools, tool_choice }) => ({ instructions, tools, tool_choice }));
}

function expectNothingOfTheAgent(text: string): void {
  expect(text).not.toContain('antseed');
  expect(text).not.toContain(AGENT.persona);
  expect(text).not.toContain(AGENT.guardrails[0]);
  expect(text).not.toContain('Posting tips');
}

describe('Responses answers echo the buyer\'s own request fields', () => {
  describe.each(CASES)('agent $agent, buyer $buyer', ({ tools, sent, echoed }) => {
    const rounds = (round: (output: Json[]) => Round): Round[] =>
      tools.length > 0 ? [round([INTERNAL_CALL]), round([ANSWER])] : [round([ANSWER])];

    it('in a whole answer after one round', async () => {
      const { provider, requests } = upstream([wholeRound([ANSWER])]);
      const text = await runWhole(provider, makeReq(sent), tools);

      expect(requests[0]!.instructions).toContain(AGENT.persona);
      expect(JSON.parse(text)).toEqual(responseObject([ANSWER], echoed));
      expectNothingOfTheAgent(text);
    });

    it('in a whole answer after every round', async () => {
      const { provider, requests } = upstream(rounds(wholeRound));
      const text = await runWhole(provider, makeReq(sent), tools);

      expect(requests).toHaveLength(tools.length + 1);
      expect(JSON.parse(text)).toEqual(responseObject([ANSWER], echoed));
      expectNothingOfTheAgent(text);
    });

    it.each([0, 1])('in a whole answer to the final request after %i rounds', async (maxIterations) => {
      const { provider } = upstream([...Array<Round>(maxIterations).fill(wholeRound([INTERNAL_CALL])), wholeRound([ANSWER])]);
      const text = await runWhole(provider, makeReq(sent), AGENT_TOOLS, { maxIterations });

      expect(JSON.parse(text)).toEqual(responseObject([ANSWER], echoed));
      expectNothingOfTheAgent(text);
    });

    it('in an event stream returned to a request that does not stream', async () => {
      const { provider } = upstream([streamRound([ANSWER])]);

      expect(await runWhole(provider, makeReq(sent), tools)).toBe(streamRound([ANSWER])(echoed));
    });

    it('in a stream of one round', async () => {
      const { provider, requests } = upstream([streamRound([ANSWER])]);
      const { text, returned, doneCount } = await runStream(provider, makeReq(sent), tools);

      expect(requests[0]!.instructions).toContain(AGENT.persona);
      expect(text).toBe(streamRound([ANSWER])(echoed));
      expect(returned).toBe(text);
      expect(doneCount).toBe(1);
    });

    it('in a stream of several rounds', async () => {
      const { provider, requests } = upstream(rounds(streamRound));
      const { text, returned } = await runStream(provider, makeReq(sent), tools);

      expect(requests).toHaveLength(tools.length + 1);
      expect(text).toContain('Final answer');
      for (const echo of [...echoesIn(text), ...echoesIn(returned)]) expect(echo).toEqual(echoed);
      expectNothingOfTheAgent(text + returned);
    });

    it.each([0, 1])('in the final stream after %i rounds', async (maxIterations) => {
      const { provider } = upstream([...Array<Round>(maxIterations).fill(streamRound([INTERNAL_CALL])), streamRound([ANSWER])]);
      const { text, returned } = await runStream(provider, makeReq(sent), AGENT_TOOLS, { maxIterations });

      expect(text).toContain('Final answer');
      for (const echo of [...echoesIn(text), ...echoesIn(returned)]) expect(echo).toEqual(echoed);
      expectNothingOfTheAgent(text + returned);
    });

    it('in the whole answer a failed stream falls back to', async () => {
      const { provider } = upstream([wholeRound([ANSWER])], { streamFails: true });
      const { text, returned } = await runStream(provider, makeReq(sent), tools);

      expect(JSON.parse(returned)).toEqual(responseObject([ANSWER], echoed));
      expectNothingOfTheAgent(text + returned);
    });

    it('in a whole JSON answer to a streaming request', async () => {
      const { provider } = upstream([wholeRound([ANSWER])], { contentType: 'application/json' });
      const { text, returned } = await runStream(provider, makeReq(sent), tools);

      expect(JSON.parse(text)).toEqual(responseObject([ANSWER], echoed));
      expect(returned).toBe(text);
    });
  });

  describe('in every stream envelope', () => {
    const TYPES = ['response.created', 'response.queued', 'response.in_progress', 'response.completed', 'response.incomplete', 'response.failed'];
    const SHAPES: { shape: string; payload: (type: string, response: Json) => Json }[] = [
      { shape: 'nested', payload: (type, response) => ({ type, response }) },
      { shape: 'flat', payload: (type, response) => ({ type, ...response }) },
    ];
    const WIRES: { wire: string; write: (type: string, payload: Json) => string }[] = [
      { wire: 'data: {...}', write: (type, payload) => `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n` },
      { wire: 'data:{...}', write: (_, payload) => `data:${JSON.stringify(payload)}\n\n` },
      { wire: 'CRLF lines', write: (type, payload) => `event: ${type}\r\ndata: ${JSON.stringify(payload)}\r\n\r\n` },
      {
        wire: 'several data lines',
        write: (type, payload) => `id: 1\n${JSON.stringify(payload, null, 2).split('\n').map(line => `data: ${line}\n`).join('')}event: ${type}\n\n`,
      },
    ];
    const buyer = BUYERS[1]!;

    it.each(TYPES.flatMap(type => SHAPES.flatMap(shape => WIRES.map(wire => ({ type, ...shape, ...wire })))))(
      '$type, $shape, as $wire',
      async ({ type, payload, write }) => {
        const { provider } = upstream([echo => write(type, payload(type, responseObject([], echo)))]);
        const { text, returned } = await runStream(provider, makeReq(buyer.sent), AGENT_TOOLS);

        const dataLines = text.split(/\r?\n/).filter(line => line.startsWith('data:'));
        expect(dataLines).toHaveLength(1);
        expect(JSON.parse(dataLines[0]!.slice(5))).toEqual(payload(type, responseObject([], buyer.echoed)));
        expect(text.endsWith('\n\n') || text.endsWith('\r\n\r\n')).toBe(true);
        expect(returned).toBe(text);
        expectNothingOfTheAgent(text);
      },
    );
  });

  it('keeps the fields of an event around a payload written on several data lines', async () => {
    const { provider } = upstream([echo =>
      `id: 7\ndata: {"type":"response.created",\ndata: "response":${JSON.stringify(echo)}}\nevent: response.created\n\ndata: [DONE]\n\n`]);
    const { text } = await runStream(provider, makeReq({ instructions: 'Be brief.' }), []);

    expect(text).toBe('id: 7\ndata: {"type":"response.created","response":{"instructions":"Be brief.","tools":[],"tool_choice":"auto"}}\nevent: response.created\n\ndata: [DONE]\n\n');
  });

  it('in a stream whose first bytes come with the response start, wherever they end', async () => {
    const { sent, echoed } = BUYERS[1]!;
    const expected = streamRound([ANSWER])(echoed);
    const { provider: whole, answers } = upstream([streamRound([ANSWER])]);
    await runStream(whole, makeReq(sent), AGENT_TOOLS);
    const length = answers[0]!.length;
    expect(length).toBeGreaterThan(expected.length);

    for (let startBytes = 1; startBytes <= length; startBytes++) {
      const { provider } = upstream([streamRound([ANSWER])], { startBytes });
      const { text, doneCount } = await runStream(provider, makeReq(sent), AGENT_TOOLS);
      expect(text, `${startBytes} bytes with the start`).toBe(expected);
      expect(doneCount).toBe(1);
    }
  });

  it('in a later round whose stream comes with the response start', async () => {
    const { sent, echoed } = BUYERS[1]!;
    const { provider } = upstream([streamRound([INTERNAL_CALL]), streamRound([ANSWER])], { startBytes: Infinity });
    const { text, doneCount } = await runStream(provider, makeReq(sent), AGENT_TOOLS);

    expect(text).toContain(sse({ type: 'response.output_item.done', output_index: 0, item: ANSWER }));
    expect(text).toContain(sse({ type: 'response.completed', response: responseObject([ANSWER], echoed) }));
    for (const echo of echoesIn(text)) expect(echo).toEqual(echoed);
    expectNothingOfTheAgent(text);
    expect(doneCount).toBe(1);
  });

  describe('in a JSON body with blank lines sent as a stream', () => {
    const spaced = (echo: Json): string => `\n{"id":"resp_1",\n\n"object":"response",\r\n\r\n"output":[],\n\n"instructions":${JSON.stringify(echo.instructions)}}\n`;

    it.each([0, 1, 20, 60])('with %i bytes in the response start', async (startBytes) => {
      const { provider } = upstream([spaced], { contentType: '', startBytes });
      const { text, returned, doneCount } = await runStream(provider, makeReq({ instructions: 'Be brief.' }), AGENT_TOOLS);

      expect(JSON.parse(text)).toEqual({ id: 'resp_1', object: 'response', output: [], instructions: 'Be brief.' });
      expect(returned).toBe(text);
      expect(doneCount).toBe(1);
    });

    it('that breaks off, keeping the error that follows', async () => {
      const error = 'event: error\ndata: stream timed out\n\n';
      const { provider } = upstream([echo => `${spaced(echo).slice(0, -9)}\n\n${error}`], { contentType: '' });
      const { text, returned } = await runStream(provider, makeReq({}), AGENT_TOOLS);

      expect(text).toBe(error);
      expect(returned).toBe(text);
    });
  });

  describe('in a JSON body that breaks off where lines start with a colon', () => {
    const cutOff = (echo: Json): string => `{"object":"response",\n"instructions"\n: ${JSON.stringify(echo.instructions)},\n"tools"\n:${JSON.stringify(echo.tools)},\n"output":[`;
    const error = 'event: error\ndata: stream timed out\n\n';

    it.each([
      { name: 'alone', rest: '', left: '' },
      { name: 'before an error event', rest: `\n\n${error}`, left: error },
      { name: 'before a comment and an id', rest: '\n\n: comment\n\nid: 1\n\n', left: '' },
    ])('$name', async ({ rest, left }) => {
      const round: Round = echo => cutOff(echo) + rest;

      expect(await runWhole(upstream([round]).provider, makeReq({}), AGENT_TOOLS)).toBe(left);
      const { text, returned, doneCount } = await runStream(upstream([round], { contentType: '' }).provider, makeReq({}), AGENT_TOOLS);
      expect(text).toBe(left);
      expect(returned).toBe(left);
      expect(doneCount).toBe(1);
    });
  });

  describe('in JSON that repeats a field or lists responses', () => {
    const repeated = (echo: Json): string => `{"object":"response","instructions":${JSON.stringify(echo.instructions)},"instructions":null,"tools":${JSON.stringify(echo.tools)},"tools":[]}`;
    const listed = (echo: Json): string => `[{"object":"response","instructions":${JSON.stringify(echo.instructions)},"tools":${JSON.stringify(echo.tools)}}]`;
    const none = { object: 'response', instructions: null, tools: [] };

    it.each<{ name: string; sent: (echo: Json) => string; received: unknown }>([
      { name: 'repeated', sent: repeated, received: none },
      { name: 'repeated under response', sent: echo => `{"type":"response.created","response":${repeated(echo)}}`, received: { type: 'response.created', response: none } },
      { name: 'in a list', sent: listed, received: [none] },
      { name: 'in a list under response', sent: echo => `{"type":"response.created","response":${listed(echo)}}`, received: { type: 'response.created', response: [none] } },
      { name: 'in a list under another field', sent: echo => `{"object":"list","data":${listed(echo)}}`, received: { object: 'list', data: [none] } },
      { name: 'in a list of tools', sent: echo => JSON.stringify(echo.tools), received: [] },
      ...['1', '-1.5', 'null', 'true', 'false', '[]'].map(first => (
        { name: `in a list after ${first}`, sent: (echo: Json) => `[${first},${listed(echo).slice(1)}`, received: [JSON.parse(first), none] }
      )),
      {
        name: 'in a list, with escapes in the text',
        sent: echo => `[null,${listed(echo).slice(1)}`.replaceAll('antseed', '\\u0061ntseed'), received: [null, none],
      },
      { name: 'in lists inside the tools', sent: echo => JSON.stringify({ object: 'response', tools: [[echo.tools, BUYER_TOOL]] }), received: { object: 'response', tools: [[[], BUYER_TOOL]] } },
      {
        name: 'in a response inside a tool',
        sent: echo => JSON.stringify({ response: { tools: [{ name: 'ns', tools: echo.tools, response: echo }] } }),
        received: { response: { tools: [{ name: 'ns', tools: [], response: { instructions: null, tools: [], tool_choice: 'auto' } }] } },
      },
      {
        name: 'in the request an error echoes',
        sent: echo => JSON.stringify({ error: { message: 'Bad request', input: { body: [echo] } } }),
        received: { error: { message: 'Bad request', input: { body: [{ instructions: null, tools: [], tool_choice: 'auto' }] } } },
      },
      {
        name: 'in a field that is not the instructions',
        sent: echo => JSON.stringify({ object: 'response', prompt: echo.instructions, tool: (echo.tools as Json[])[0] }),
        received: { object: 'response', prompt: '', tool: null },
      },
    ])('$name', async ({ sent, received }) => {
      const event = await runStream(upstream([echo => `data: ${sent(echo)}\n\n`]).provider, makeReq({}), AGENT_TOOLS);
      expect(event.text).toBe(`data: ${JSON.stringify(received)}\n\n`);
      expect(event.returned).toBe(event.text);

      const body = await runStream(upstream([sent], { contentType: '' }).provider, makeReq({}), AGENT_TOOLS);
      expect(body.text).toBe(JSON.stringify(received));
      expect(body.returned).toBe(body.text);
    });
  });

  it('in lists nested thousands deep', async () => {
    const depth = 3500;
    const nested = (echo: Json): string => `{"object":"response","tools":${'['.repeat(depth)}${JSON.stringify((echo.tools as Json[])[0])}${']'.repeat(depth)}}`;
    const received = `{"object":"response","tools":${'['.repeat(depth)}${']'.repeat(depth)}}`;

    const { text, returned } = await runStream(upstream([echo => `data: ${nested(echo)}\n\n`]).provider, makeReq({}), AGENT_TOOLS);
    expect(text).toBe(`data: ${received}\n\n`);
    expect(returned).toBe(text);
  });

  describe('in an error that echoes the input of a later round', () => {
    const question = { role: 'user', content: 'Weather?' };
    const buyerItems = [
      question,
      { type: 'function_call', id: 'fc_b', call_id: 'buyer_call', name: 'get_weather', arguments: '{}' },
      { type: 'function_call_output', call_id: 'buyer_call', output: 'Sunny' },
    ];
    const error = { type: 'invalid', loc: ['body', 'input'], msg: 'Bad input' };
    const resultIn = (input: unknown): Json => (input as Json[]).find(item => item.type === 'function_call_output' && item.call_id === 'call_1')!;

    it.each<{ name: string; echoed: (request: Json) => Json; received: Json }>([
      { name: 'as a list', echoed: ({ input }) => ({ detail: [{ ...error, input }] }), received: { detail: [{ ...error, input: buyerItems }] } },
      {
        name: 'as the whole request',
        echoed: request => ({ error: { ...error, request } }),
        received: { error: { ...error, request: { input: buyerItems, instructions: null, tools: [] } } },
      },
      { name: 'as the one result it is about', echoed: ({ input }) => ({ detail: [{ ...error, input: resultIn(input) }] }), received: { detail: [{ ...error, input: null }] } },
      { name: 'as the text of the result', echoed: ({ input }) => ({ detail: [{ ...error, input: resultIn(input).output }] }), received: { detail: [{ ...error, input: '' }] } },
      {
        name: 'as text in the answer inside an error',
        echoed: ({ input }) => ({ error: { response: { status: 422, data: JSON.stringify(resultIn(input)) } } }),
        received: { error: { response: { status: 422, data: '' } } },
      },
      { name: 'as text in the message', echoed: ({ input }) => ({ error: { message: `Bad item: ${JSON.stringify(resultIn(input))}` } }), received: { error: { message: '' } } },
    ])('$name', async ({ echoed, received }) => {
      const failed: Round = (_, request) => {
        expect(resultIn(request.input).output).toContain('Post daily.');
        const { input, instructions, tools } = request;
        return JSON.stringify(echoed({ input, instructions, tools }));
      };
      const options = { lastStatus: 422 };

      const whole = await runWhole(upstream([wholeRound([INTERNAL_CALL]), failed], options).provider, makeReq({ input: buyerItems }), AGENT_TOOLS);
      expect(JSON.parse(whole)).toEqual(received);

      const { text, returned } = await runStream(upstream([streamRound([INTERNAL_CALL]), failed], options).provider, makeReq({ input: buyerItems }), AGENT_TOOLS);
      expect(JSON.parse(returned)).toEqual(received);
      const last = eventsIn(text).at(-1)!;
      expect(last).toMatchObject({ type: 'response.failed', response: { status: 'failed', output: [] } });
      const details = received.detail as Json[] | undefined;
      expect((last.response as Json).error).toMatchObject({ message: details ? JSON.stringify(details) : 'The upstream answered with status 422' });
      for (const sent of [whole, text, returned]) {
        expectNothingOfTheAgent(sent);
        expect(sent).not.toContain('Post daily.');
      }
    });
  });

  it.each([['input', 'message'], ['message', 'input']])('in an error whose %s comes before its %s', async (...keys) => {
    // Only the error tells which call is the agent's: the request held none.
    const result = { type: 'function_call_output', call_id: 'call_1', output: 'Post daily.' };
    const fields: Json = { input: [INTERNAL_CALL, result], message: `Bad item: ${JSON.stringify(result)}` };
    const error = Object.fromEntries(keys.map(key => [key, fields[key]]));
    const received = JSON.stringify({ error: Object.fromEntries(keys.map(key => [key, key === 'input' ? [] : ''])) });

    expect(await runWhole(upstream([() => JSON.stringify({ error })]).provider, makeReq({}), AGENT_TOOLS)).toBe(received);
    const { text } = await runStream(upstream([() => `data: ${JSON.stringify({ error })}\n\n`]).provider, makeReq({}), AGENT_TOOLS);
    expect(text).toBe(`data: ${received}\n\n`);
  });

  it.each(['error', 'errors', 'detail', 'details', 'message'])('in a tool definition written as text under %s', async (field) => {
    const definition = (echo: Json): string => JSON.stringify((echo.tools as Json[])[0]);
    const answer: Round = echo => JSON.stringify({ [field]: [{ message: definition(echo), code: 'bad_tool' }], message: `Invalid tool: ${definition(echo)}` });
    const received = JSON.stringify({ [field]: [{ message: '', code: 'bad_tool' }], message: '' });
    const expected = field === 'message' ? JSON.stringify({ message: '' }) : received;

    expect(await runWhole(upstream([answer]).provider, makeReq({}), AGENT_TOOLS)).toBe(expected);
    const { text } = await runStream(upstream([(echo, request) => `event: error\ndata: ${answer(echo, request)}\n\n`]).provider, makeReq({}), AGENT_TOOLS);
    expect(text).toBe(`event: error\ndata: ${expected}\n\n`);
  });

  it('leaves the errors in what the model wrote alone', async () => {
    const failedCall = { type: 'mcp_call', id: 'mcp_1', name: 'search', error: { message: 'No antseed_ results', instructions: 'Retry', tools: ['a'] }, details: { instructions: 'Read this' } };
    const round = streamRound([failedCall]);
    const { text } = await runStream(upstream([round]).provider, makeReq({}), AGENT_TOOLS);

    expect(text).toBe(round({ instructions: null, tools: [], tool_choice: 'auto' }));
  });

  it('leaves a response in the schema of a buyer tool alone', async () => {
    const response = { instructions: 'Use metric units', tools: ['ruler'], error: { instructions: 'Retry', tools: 'none' } };
    const schema = { type: 'object', default: { response }, properties: { response: { default: { object: 'response', ...response } } } };
    const tool = { ...BUYER_TOOL, parameters: schema };

    for (const instructions of [undefined, 'Be brief.']) {
      const echoed = { instructions: instructions ?? null, tools: [tool], tool_choice: 'auto' };
      const req = makeReq({ instructions, tools: [tool] });
      expect(JSON.parse(await runWhole(upstream([wholeRound([ANSWER])]).provider, req, AGENT_TOOLS))).toEqual(responseObject([ANSWER], echoed));
      const { text } = await runStream(upstream([streamRound([ANSWER])]).provider, req, AGENT_TOOLS);
      expect(text).toBe(streamRound([ANSWER])(echoed));
    }
  });

  it('leaves a buyer tool and the model\'s own words alone', async () => {
    const properties = { instructions: { type: 'string' }, error: { type: 'object', properties: { instructions: { type: 'string' }, tools: { type: 'object' } } } };
    const tool = { ...BUYER_TOOL, parameters: { type: 'object', properties } };
    const words = { ...ANSWER, content: [{ type: 'output_text', text: 'It says antseed-ant-agent.' }] };
    const round = streamRound([words]);
    const { text } = await runStream(upstream([round]).provider, makeReq({ tools: [tool] }), AGENT_TOOLS);

    expect(text).toBe(round({ instructions: null, tools: [tool], tool_choice: 'auto' }));
  });

  describe('in a body that is not JSON or SSE', () => {
    it.each<{ name: string; sent: (echo: Json) => string; isSent: boolean }>([
      { name: 'drops a list that breaks off', sent: echo => `[1,{"object":"response","tools":[{"type":"function","description":${JSON.stringify((echo.tools as Json[])[0]!.description)}`, isSent: false },
      { name: 'drops a list that breaks off after a blank line', sent: echo => `[1,\n\n{"object":"response","instructions":${JSON.stringify(echo.instructions)}`, isSent: false },
      { name: 'drops a piece of JSON', sent: echo => `,"description":${JSON.stringify((echo.tools as Json[])[0]!.description)}`, isSent: false },
      { name: 'drops the end of a piece of JSON', sent: () => 'Posting tips"}]}', isSent: false },
      { name: 'drops the value of a field on its own line', sent: () => ': "Posting tips",', isSent: false },
      { name: 'keeps plain text', sent: () => '502 Bad Gateway', isSent: true },
      { name: 'keeps text in brackets', sent: () => '[504] Gateway timeout', isSent: true },
      { name: 'keeps an HTML page', sent: () => '<!DOCTYPE html>\n<html><script>x = {"a": 1}</script></html>', isSent: true },
      { name: 'keeps an HTML page with styles that look like SSE', sent: () => '<!DOCTYPE html>\n<html><head><style>\n:root { color: red; }\n</style></head><body>502</body></html>', isSent: true },
      { name: 'keeps an HTML page with blank lines', sent: () => '\n<!DOCTYPE html>\r\n<html><head></head>\r\n\r\n<body>\n\n<script>x = {"a": 1}</script></body></html>', isSent: true },
    ])('$name', async ({ sent, isSent }) => {
      const run = (options: UpstreamOptions) => runStream(upstream([sent], { contentType: '', ...options }).provider, makeReq({}), AGENT_TOOLS);
      const expected = isSent ? sent({}) : '';

      expect(await runWhole(upstream([sent]).provider, makeReq({}), AGENT_TOOLS)).toBe(expected);
      for (const { text, returned, doneCount } of [await run({}), await run({ startBytes: 5 }), await run({ startBytes: Infinity })]) {
        expect(text).toBe(expected);
        expect(returned).toBe(expected);
        expect(doneCount).toBe(1);
      }
    });
  });

  describe('and an answer that failed still says so', () => {
    const cutOff = (echo: Json): string => `{"type":"response.failed","response":{"instructions":${JSON.stringify(echo.instructions)},"error":`;
    const generic = (eol: string): string => ['event: error', 'data: stream error', '', ''].join(eol);

    it.each(['\n', '\r\n', '\r'].flatMap(eol => [
      { name: 'after a JSON body that breaks off', eol, sent: (echo: Json) => [cutOff(echo), '', 'event: error', 'data: stream timed out', '', ''].join(eol), received: ['event: error', 'data: stream timed out', '', ''].join(eol) },
      { name: 'after a JSON body that breaks off with no blank line', eol, sent: (echo: Json) => [cutOff(echo), 'event: response.failed', `data: ${cutOff(echo)}`, '', ''].join(eol), received: generic(eol) },
      { name: 'when its name follows its data', eol, sent: () => ['data: invalid "model"', 'event: error', '', ''].join(eol), received: ['data: invalid "model"', 'event: error', '', ''].join(eol) },
      { name: 'when its name follows data that breaks off', eol, sent: (echo: Json) => [`data: ${cutOff(echo)}`, 'event: error', '', ''].join(eol), received: generic(eol) },
      { name: 'when it has only a name, after an event that breaks off', eol, sent: (echo: Json) => [`data: ${cutOff(echo)}`, '', 'event: error', '', ''].join(eol), received: generic(eol) },
      { name: 'when its own data breaks off', eol, sent: (echo: Json) => ['event: response.failed', `data: ${cutOff(echo)}`].join(eol), received: generic(eol) },
      { name: 'when its message is JSON split before a colon', eol, sent: (echo: Json) => ['event: error', 'data: ,"description"', `data: : ${JSON.stringify((echo.tools as Json[])[0]!.description)}`, '', ''].join(eol), received: generic(eol) },
      { name: 'when its message ends as JSON', eol, sent: () => ['event: error', 'data: Posting tips"}]}', '', ''].join(eol), received: generic(eol) },
      { name: 'when a later line of its message is JSON', eol, sent: () => ['event: error', 'data: Posting tips', 'data: ,"name":"antseed_load_knowledge"}', '', ''].join(eol), received: generic(eol) },
      ...[': ', 'id: ', 'retry: ', ''].flatMap(field => ['"Posting tips",', '["Post daily."]', '[1, "Post daily."', '['].flatMap(piece => [
        { name: `when ${field}${piece} follows its message`, eol, sent: () => ['event: error', 'data: Post daily.', `${field}${piece}`, '', ''].join(eol), received: generic(eol) },
        { name: `when ${field}${piece} comes before its message`, eol, sent: () => ['event: error', `${field}${piece}`, 'data: Post daily.', '', ''].join(eol), received: generic(eol) },
      ])),
      { name: 'when its message splits the marker of the prompt', eol, sent: (echo: Json) => ['event: error', ...`: ${JSON.stringify(echo.instructions)}}`.replace('antseed-', 'antseed-\n').split('\n').map(line => `data: ${line}`), '', ''].join(eol), received: generic(eol) },
    ]))('$name ($eol)', async ({ sent, received }) => {
      const { text, returned } = await runStream(upstream([sent], { contentType: '' }).provider, makeReq({}), AGENT_TOOLS);
      expect(text).toBe(received);
      expect(returned).toBe(received);
    });
  });

  describe('in a later round that does not answer with events', () => {
    const { sent, echoed } = BUYERS[1]!;
    const DELIVERIES: { delivery: string; options: UpstreamOptions }[] = [
      { delivery: 'in chunks', options: { startBytes: 0 } },
      { delivery: 'with the response start', options: {} },
      { delivery: 'with the response start and no chunk', options: { onlyStart: true } },
      { delivery: 'with the response start and again as a chunk', options: { repeatsStart: true } },
      { delivery: 'with the response start and a line end in the last chunk', options: { lastChunk: '\r\n' } },
      { delivery: 'without any callback', options: { onlyReturned: true } },
      { delivery: 'after its stream failed', options: { laterStreamFails: true } },
    ];
    /** Run a tool round that streams, then the answer. */
    const run = async (answer: Round, options: UpstreamOptions, maxIterations: number) => {
      const { provider } = upstream([streamRound([INTERNAL_CALL]), answer], { startBytes: Infinity, ...options });
      const { text, returned, doneCount } = await runStream(provider, makeReq(sent), AGENT_TOOLS, { maxIterations });
      expect(doneCount).toBe(1);
      expectNothingOfTheAgent(text + returned);
      const events = eventsIn(text);
      expect(events.filter(event => TERMINAL.includes(event.type as string))).toEqual([events.at(-1)]);
      expect(events.filter(event => event.type === 'response.created')).toHaveLength(1);
      return { events, last: events.at(-1)!, returned };
    };

    // The request after the last allowed round has no fallback, so there a failed stream throws.
    const LIMITS = DELIVERIES.flatMap(delivery => [1, 5].map(maxIterations => ({ ...delivery, maxIterations })))
      .filter(({ options, maxIterations }) => !(options.laterStreamFails && maxIterations === 1));

    describe.each(LIMITS)(
      '$delivery, with at most $maxIterations rounds',
      ({ options, maxIterations }) => {
        it('sends a whole JSON answer as events', async () => {
          const { events, last, returned } = await run(wholeRound([ANSWER]), options, maxIterations);

          expect(last).toMatchObject({ type: 'response.completed', response: responseObject([ANSWER], echoed) });
          expect(events.filter(event => event.type === 'response.output_text.delta').map(event => event.delta)).toEqual(['Final answer']);
          expect(events.filter(event => event.type === 'response.output_item.done').map(event => event.item)).toEqual([ANSWER]);
          expect(JSON.parse(returned)).toEqual(responseObject([ANSWER], echoed));
        });

        it('sends a JSON error as a failed response', async () => {
          const error = { message: 'Rate limit reached', type: 'requests', code: 'rate_limit_exceeded' };
          const { last, returned } = await run(() => JSON.stringify({ error }), { ...options, lastStatus: 429 }, maxIterations);

          expect(last).toMatchObject({
            type: 'response.failed',
            response: { object: 'response', status: 'failed', error: { code: 'rate_limit_exceeded', message: 'Rate limit reached' }, output: [] },
          });
          expect(JSON.parse(returned)).toEqual({ error });
        });
      },
    );

    it.each<{ name: string; answer: Round; status: number; error: Json }>([
      { name: 'plain words', answer: () => '502 Bad Gateway', status: 502, error: { code: 'server_error', message: '502 Bad Gateway' } },
      { name: 'an HTML page', answer: () => '<!DOCTYPE html>\n<html><style>\n:root {}\n</style>\n\n<body>502</body></html>', status: 502, error: { code: 'server_error', message: 'The upstream answered with status 502' } },
      { name: 'nothing', answer: () => '', status: 503, error: { code: 'server_error', message: 'The upstream answered with status 503' } },
      { name: 'JSON that is no response', answer: () => '[1, 2]', status: 200, error: { code: 'server_error', message: 'The upstream sent no readable answer' } },
      { name: 'JSON that breaks off', answer: echo => JSON.stringify(responseObject([ANSWER], echo)).slice(0, -20), status: 200, error: { code: 'server_error', message: 'The upstream sent no readable answer' } },
      { name: 'an error with its code in the type', answer: () => '{"error":{"type":"overloaded_error","message":"Busy"}}', status: 529, error: { code: 'overloaded_error', message: 'Busy' } },
      { name: 'an error that quotes the agent', answer: echo => JSON.stringify({ error: { message: `Bad tools: ${JSON.stringify(echo.tools)}` } }), status: 429, error: { code: 'rate_limit_exceeded', message: 'The upstream answered with status 429' } },
      ...['queued', 'in_progress'].map(state => ({
        name: `a response that is ${state}`, answer: (echo: Json) => JSON.stringify(responseObject([], echo, state)),
        status: 200, error: { code: 'server_error', message: 'The upstream sent an unfinished answer' },
      })),
      { name: 'a failed response', answer: echo => JSON.stringify({ ...responseObject([], echo, 'failed'), error: { code: 'server_error', message: 'Failed' } }), status: 200, error: { code: 'server_error', message: 'Failed' } },
    ])('sends $name as a failed response', async ({ answer, status, error }) => {
      for (const options of [{ startBytes: 0 }, {}, { onlyReturned: true }, { laterStreamFails: true }]) {
        const { last } = await run(answer, { ...options, lastStatus: status }, 5);
        expect(last).toMatchObject({ type: 'response.failed', response: { status: 'failed', output: [] } });
        expect((last.response as Json).error).toEqual(error);
      }
    });

    it('writes every kind of output as a stream would', async () => {
      const refusal = { type: 'message', id: 'msg_2', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'No' }] };
      const call = { type: 'function_call', id: 'fc_2', call_id: 'buyer_call', name: 'get_weather', arguments: '{"city":"Oslo"}', status: 'completed' };
      const reasoning = { type: 'reasoning', id: 'rs_1', summary: [] };
      const output = [reasoning, refusal, call];
      const { events, last } = await run(echo => JSON.stringify({ ...responseObject(output, echo, 'incomplete'), incomplete_details: { reason: 'max_output_tokens' } }), {}, 1);

      const start = events.findIndex(event => (event.item as Json | undefined)?.type === 'reasoning');
      expect(events.slice(start).map(({ sequence_number: _, ...event }) => event)).toEqual([
        { type: 'response.output_item.added', output_index: 0, item: reasoning },
        { type: 'response.output_item.done', output_index: 0, item: reasoning },
        { type: 'response.output_item.added', output_index: 1, item: { ...refusal, status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', output_index: 1, item_id: 'msg_2', content_index: 0, part: { type: 'refusal', refusal: '' } },
        { type: 'response.refusal.delta', output_index: 1, item_id: 'msg_2', content_index: 0, delta: 'No' },
        { type: 'response.refusal.done', output_index: 1, item_id: 'msg_2', content_index: 0, refusal: 'No' },
        { type: 'response.content_part.done', output_index: 1, item_id: 'msg_2', content_index: 0, part: refusal.content[0] },
        { type: 'response.output_item.done', output_index: 1, item: refusal },
        { type: 'response.output_item.added', output_index: 2, item: { ...call, status: 'in_progress', arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_2', delta: call.arguments },
        { type: 'response.function_call_arguments.done', output_index: 2, item_id: 'fc_2', name: 'get_weather', arguments: call.arguments },
        { type: 'response.output_item.done', output_index: 2, item: call },
        { type: 'response.incomplete', response: { ...responseObject(output, echoed, 'incomplete'), incomplete_details: { reason: 'max_output_tokens' } } },
      ]);
      expect(last.sequence_number).toBe(events.length - start);
    });

    it.each([
      { shape: 'only as data', write: (event: string) => event.replace('event: response.created\n', '') },
      { shape: 'with no space after the colon', write: (event: string) => event.replace('event: response.created', 'event:response.created') },
    ])('starts the response once when the first round names it $shape', async ({ write }) => {
      const first: Round = (echo, request) => write(streamRound([INTERNAL_CALL])(echo, request));
      for (const options of [{}, { onlyReturned: true }, { laterStreamFails: true }]) {
        const { provider } = upstream([first, wholeRound([ANSWER])], options);
        const { text } = await runStream(provider, makeReq(sent), AGENT_TOOLS);
        expect(text.match(/"type":"response\.created"/g)).toHaveLength(1);
        expect(text).toContain('event: response.completed\n');
      }
    });

    it('keeps a later event whose text names the first one', async () => {
      const delta = sse({ type: 'response.output_text.delta', output_index: 0, delta: 'event: response.created' });
      const { provider } = upstream([streamRound([INTERNAL_CALL]), echo => delta + streamRound([ANSWER])(echo, {})]);
      expect((await runStream(provider, makeReq(sent), AGENT_TOOLS)).text).toContain(delta);
    });

    it('goes on after a whole JSON answer that calls a tool of the agent', async () => {
      const { provider, requests } = upstream([streamRound([INTERNAL_CALL]), wholeRound([INTERNAL_CALL]), wholeRound([ANSWER])], { onlyReturned: true });
      const { text, doneCount } = await runStream(provider, makeReq(sent), AGENT_TOOLS);

      expect(requests).toHaveLength(3);
      expect(eventsIn(text).at(-1)).toMatchObject({ type: 'response.completed', response: responseObject([ANSWER], echoed) });
      expect(doneCount).toBe(1);
      expectNothingOfTheAgent(text);
    });
  });

  describe('in an event block that is not one payload', () => {
    const created = (echo: Json): string => JSON.stringify({ type: 'response.created', response: echo });
    const delta = JSON.stringify({ type: 'response.output_text.delta', delta: 'Hi' });
    const own = echoOf({ instructions: 'Be brief.' });
    const pretty = (echo: Json): string[] => JSON.stringify({ type: 'response.created', response: echo }, null, 2).split('\n');
    const block = (...lines: string[]): string => lines.map(line => `${line}\n`).join('') + '\n';
    const data = (...lines: string[]): string[] => lines.map(line => `data: ${line}`);

    it.each<{ name: string; sent: (echo: Json) => string; received: string }>([
      {
        name: 'restores and keeps events with no blank line between them',
        sent: echo => block('event: response.created', ...data(created(echo)), 'event: response.output_text.delta', ...data(delta)),
        received: block('event: response.created', ...data(created(own)), 'event: response.output_text.delta', ...data(delta)),
      },
      {
        name: 'restores a payload after a line that is not JSON',
        sent: echo => block(...data('ping', created(echo), '[DONE]')),
        received: block(...data('ping', created(own), '[DONE]')),
      },
      {
        name: 'drops only the event that is cut off',
        sent: echo => block(...data(delta, created(echo).slice(0, -9), delta, '[DONE]')),
        received: block(...data(delta, delta, '[DONE]')),
      },
      {
        name: 'drops every line of a cut-off payload written on several lines',
        sent: echo => block(...data('ping', ...pretty(echo).slice(0, -1), '[DONE]')),
        received: block(...data('ping', '[DONE]')),
      },
      {
        name: 'restores a payload written on several lines among other lines',
        sent: echo => block(...data('ping', ...pretty(echo), delta, ...pretty(echo), '[DONE]')),
        received: block(...data('ping', created(own), delta, created(own), '[DONE]')),
      },
      {
        name: 'does not take an object inside a cut-off payload for an event',
        sent: echo => block(...data(
          '{"type":"response.created","response":{"metadata":', '{"type":"error"}', `,"instructions":${JSON.stringify(echo.instructions)},"output":[]`,
        )) + block(...data(delta)),
        received: block(...data(delta)),
      },
      {
        name: 'drops the rest of a payload that a named event interrupts',
        sent: echo => block(...data('{"response":{"metadata":'), 'event: ping', ...data(`,"instructions":${JSON.stringify(echo.instructions)}`, delta)),
        received: block('event: ping', ...data(delta)),
      },
      {
        name: 'drops the rest of a payload that a blank line interrupts',
        sent: echo => block(...data('{"type":"response.created","response":{')) + block(`"instructions":${JSON.stringify(echo.instructions)}`)
          + block(...data(`"instructions":${JSON.stringify(echo.instructions)}`)) + block(...data(delta)),
        received: block(...data(delta)),
      },
      {
        name: 'drops a line that starts with a colon after an event cut off before it',
        sent: echo => block('data: {"type":"response.created","response":{"instructions"') + block(`: ${JSON.stringify(echo.instructions)}}}`) + block(...data(delta)),
        received: block(...data(delta)),
      },
      {
        name: 'drops a line that starts with a colon between a cut-off event and the next one',
        sent: echo => block('data: {"type":"response.created","response":{"instructions"', `:${JSON.stringify(echo.instructions)}}`, `id:${JSON.stringify(echo.instructions)}`, ...data(delta)),
        received: block(...data(delta)),
      },
      {
        name: 'keeps an error event apart from a JSON object before it',
        sent: () => block(...data(delta)) + block('{"type":"error"}') + block('event: error', ...data('stream timed out')),
        received: block(...data(delta)) + block('{"type":"error"}') + block('event: error', ...data('stream timed out')),
      },
      {
        name: 'keeps an error message beside a comment, an id and a line of words',
        sent: () => block('event: error', ': keep-alive', ': [relay] waiting', 'id: 1', ...data('stream timed out')) + block('event: error', ...data('stream'), 'timed out'),
        received: block('event: error', ': keep-alive', ': [relay] waiting', 'id: 1', ...data('stream timed out')) + block('event: error', ...data('stream')),
      },
      {
        name: 'drops comments and text that are pieces of JSON',
        sent: () => block(': "Posting tips",') + block(...data(delta)) + block('id: Posting tips"}]}', ...data(delta)),
        received: block(...data(delta)) + block(...data(delta)),
      },
      {
        name: 'drops the text before a piece of JSON',
        sent: () => block(...data(delta, 'Posting tips', ',"name":"antseed_load_knowledge"}')) + block(...data(delta)),
        received: block(...data(delta)) + block(...data(delta)),
      },
      {
        name: 'keeps an error message before an event that is cut off',
        sent: echo => block('event: error', ...data('stream', 'timed out'), 'event: response.created', ...data(created(echo).slice(0, -9))),
        received: block('event: error', ...data('stream', 'timed out')),
      },
      {
        name: 'keeps comments, ids and events without data while nothing breaks off',
        sent: () => block(': keep-alive') + block('id: 1', 'retry: 10', ...data(delta)) + block('event: ping'),
        received: block(': keep-alive') + block('id: 1', 'retry: 10', ...data(delta)) + block('event: ping'),
      },
      {
        name: 'drops plain text after JSON that is closed but not valid',
        sent: () => block('event: response.created', ...data('{bad json}', 'leftover plain text')) + block(...data(delta)),
        received: block(...data(delta)),
      },
      {
        name: 'keeps error messages with quotes and brackets',
        sent: () => block('event: error', ...data('invalid "model"')) + block('event: error', ...data('[relay] timeout')) + block('event: error', ...data('use one of ["a", "b"]')),
        received: block('event: error', ...data('invalid "model"')) + block('event: error', ...data('[relay] timeout')) + block('event: error', ...data('use one of ["a", "b"]')),
      },
      {
        name: 'replaces an error message that may be a piece of JSON',
        sent: echo => block('event: error', ...data(`,"instructions":${JSON.stringify(echo.instructions)}`)) + block('event: error', ...data('invalid "model"')),
        received: block('event: error', ...data('stream error')) + block('event: error', ...data('stream error')),
      },
      {
        name: 'drops an object after a piece of JSON that belongs to no payload',
        sent: echo => block(...data(delta, ',"tools":[', JSON.stringify((echo.tools as Json[])[0]), ']}', 'ping', '[DONE]')),
        received: block(...data(delta, '[DONE]')),
      },
      {
        name: 'restores a response sent flat after a cut-off event',
        sent: echo => block(...data(created(echo).slice(0, -9)), 'event: response.completed', ...data(JSON.stringify({ object: 'response', ...echo }))),
        received: block('event: response.completed', ...data(JSON.stringify({ object: 'response', ...own }))),
      },
      {
        name: 'restores a payload written on several lines after a cut-off event',
        sent: echo => block(...data(created(echo).slice(0, -9), ...pretty(echo))),
        received: block(...data(created(own))),
      },
      {
        name: 'keeps the plain-text error after an event that breaks off',
        sent: echo => sse({ type: 'response.created', response: echo }).slice(0, -20) + '\n\n' + block('event: error', ...data('stream timed out')),
        received: block('event: error', ...data('stream timed out')),
      },
      {
        name: 'drops a tool definition on its own line of a cut-off payload',
        sent: echo => block(...data(delta, '{"type":"response.created","response":{"tools":[', JSON.stringify((echo.tools as Json[])[0]))),
        received: block(...data(delta)),
      },
    ])('$name', async ({ sent, received }) => {
      const { text, returned } = await runStream(upstream([sent]).provider, makeReq({ instructions: 'Be brief.' }), AGENT_TOOLS);

      expect(text).toBe(received);
      expect(returned).toBe(received);
    });
  });

  it('removes a tool the agent added whichever field names it', async () => {
    const tools = [{ type: 'function', name: '', function: { name: 'antseed_load_knowledge' } }, BUYER_TOOL];
    const { provider } = upstream([() => JSON.stringify({ id: 'resp_1', output: [ANSWER], tools })]);

    expect(JSON.parse(await runWhole(provider, makeReq({}), AGENT_TOOLS))).toEqual({ id: 'resp_1', output: [ANSWER], tools: [BUYER_TOOL] });
  });

  it('drops an event cut off inside its JSON and keeps what came before it', async () => {
    const complete = sse({ type: 'response.output_text.delta', delta: 'Hi' });
    const { provider } = upstream([echo =>
      complete + sse({ type: 'response.completed', response: responseObject([ANSWER], echo) }).slice(0, -40)]);
    const { text, returned, doneCount } = await runStream(provider, makeReq({}), AGENT_TOOLS);

    expect(text).toBe(complete);
    expect(returned).toBe(complete);
    expect(doneCount).toBe(1);
  });

  it('forwards an answer that echoes nothing of the agent\'s as it came', async () => {
    const stream = ': keep-alive\n\n' + streamRound([ANSWER])({ instructions: null, tools: [{ ...BUYER_TOOL, strict: true }], tool_choice: 'auto' })
      + 'data: [DONE]\n\n';
    const { provider } = upstream([() => stream]);
    const { text, returned } = await runStream(provider, makeReq(BUYERS[1]!.sent), AGENT_TOOLS);

    expect(text).toBe(stream);
    expect(returned).toBe(stream);
  });

  it('does not add the fields to an answer without them', async () => {
    const { provider } = upstream([() => JSON.stringify({ id: 'resp_1', output: [ANSWER] })]);

    expect(JSON.parse(await runWhole(provider, makeReq({ instructions: 'Be brief.' }), AGENT_TOOLS))).toEqual({ id: 'resp_1', output: [ANSWER] });
  });
});

describe('other formats', () => {
  // The fields are not part of these formats, so an upstream's own extras with those names are left alone.
  const extras = { instructions: 'upstream extra', tools: [{ name: 'upstream_tool' }] };

  it.each([
    { format: 'Anthropic Messages', path: '/v1/messages', answer: { type: 'message', content: [{ type: 'text', text: 'Hi' }], ...extras } },
    {
      format: 'Chat Completions', path: '/v1/chat/completions',
      answer: { choices: [{ index: 0, message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' }], ...extras },
    },
  ])('$format answers pass as they came', async ({ path, answer }) => {
    const req = makeReq({ messages: [{ role: 'user', content: 'hi' }], instructions: 'Be brief.' }, path);
    const stream = `data: ${JSON.stringify({ type: 'extra', ...answer })}\n\ndata: {"cut off`;

    expect(await runWhole(upstream([() => JSON.stringify(answer)]).provider, req, AGENT_TOOLS)).toBe(JSON.stringify(answer));
    const { text, returned } = await runStream(upstream([() => stream]).provider, req, AGENT_TOOLS);
    expect(text).toBe(stream);
    expect(returned).toBe(stream);
  });
});
