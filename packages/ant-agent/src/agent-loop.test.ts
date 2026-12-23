import { describe, it, expect } from 'vitest';
import type {
  Provider,
  SerializedHttpRequest,
  SerializedHttpResponse,
  ProviderStreamCallbacks,
} from '@antseed/node';
import { runAgentLoopStream } from './agent-loop.js';
import { knowledgeTool, type AntAgentTool } from './tools.js';
import type { AntAgentDefinition, KnowledgeModule } from './loader.js';

// ─── Helpers ─────────────────────────────────────────────────────

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Format one SSE event. With an indent, its JSON payload spans several `data` lines. */
function sse(data: { type: string } & Record<string, unknown>, indent = 0): string {
  const json = JSON.stringify(data, null, indent).replaceAll('\n', '\ndata: ');
  return `event: ${data.type}\ndata: ${json}\n\n`;
}

/** Format one Chat Completions chunk as an SSE event. */
function chatCompletionChunk(delta: unknown, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
}

const CHAT_DONE = 'data: [DONE]\n\n';

function makeReq(path = '/v1/messages', body: Record<string, unknown> = {}): SerializedHttpRequest {
  return {
    requestId: 'req-1',
    method: 'POST',
    path,
    headers: {},
    body: encoder.encode(JSON.stringify({
      ...(path.includes('/responses') ? { input: 'hi' } : { messages: [{ role: 'user', content: 'hi' }] }),
      ...body,
    })),
  };
}

const KNOWLEDGE: KnowledgeModule[] = [
  { name: 'linkedin-posting', description: 'LinkedIn tips', content: '# LinkedIn\nPost daily.' },
];

const AGENT: AntAgentDefinition = {
  name: 'test-agent',
  persona: 'You are a helpful social media advisor.',
  guardrails: [],
  knowledge: KNOWLEDGE,
};

/**
 * Fake inner provider shell. `emit` drives the stream callbacks for one call
 * and returns the response body text.
 */
function fakeStreamProvider(
  name: string,
  emit: (req: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => string,
): Provider {
  return {
    name,
    services: ['claude-sonnet-4-5-20250929'],
    pricing: { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } },
    maxConcurrency: 1,
    getCapacity: () => ({ current: 0, max: 1 }),
    handleRequest: async (): Promise<SerializedHttpResponse> => {
      throw new Error('unexpected non-streaming call');
    },
    handleRequestStream: async (
      req: SerializedHttpRequest,
      callbacks: ProviderStreamCallbacks,
    ): Promise<SerializedHttpResponse> => {
      const start = {
        requestId: req.requestId,
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: new Uint8Array(0),
      };
      callbacks.onResponseStart(start);
      return { ...start, body: encoder.encode(emit(req, callbacks)) };
    },
  };
}

/**
 * Fake inner provider that streams each iteration's SSE text as raw network
 * chunks cut at arbitrary byte offsets (chunk boundaries that do not align
 * with SSE event boundaries, like a real upstream).
 */
function streamFake(
  streams: string[],
  splits: number[][],
  onRequest?: (req: SerializedHttpRequest) => void,
): Provider {
  let callIndex = 0;
  return fakeStreamProvider('fake', (req, callbacks) => {
    onRequest?.(req);
    const text = streams[callIndex] ?? '';
    const offsets = [...(splits[callIndex] ?? []), text.length].sort((a, b) => a - b);
    callIndex++;
    let prev = 0;
    for (const off of offsets) {
      const piece = encoder.encode(text.slice(prev, off));
      if (piece.length > 0) {
        callbacks.onResponseChunk({ requestId: req.requestId, data: piece, done: false });
      }
      prev = off;
    }
    callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
    return text;
  });
}

/** Collect the decoded body of every request a fake provider receives. */
function captureRequests() {
  const requests: Array<{ messages: Array<{ content: unknown[] }>; input: unknown[]; store?: boolean }> = [];
  const onRequest = (req: SerializedHttpRequest): void => {
    requests.push(JSON.parse(decoder.decode(req.body)));
  };
  return { requests, onRequest };
}

const KNOWLEDGE_CALL = { type: 'tool_use', id: 'toolu_1', name: 'antseed_load_knowledge' };
const KNOWLEDGE_INPUT = { name: 'linkedin-posting' };

function knowledgeCallSse(index: number): string[] {
  return [
    sse({ type: 'content_block_start', index, content_block: KNOWLEDGE_CALL }),
    sse({
      type: 'content_block_delta', index,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(KNOWLEDGE_INPUT) },
    }),
    sse({ type: 'content_block_stop', index }),
  ];
}

// Iteration 1: buyer text block, then an internal antseed_* tool call block.
const ITER1_SSE = [
  sse({ type: 'message_start', message: { id: 'msg_1', model: 'claude' } }),
  sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello buyer' } }),
  sse({ type: 'content_block_stop', index: 0 }),
  ...knowledgeCallSse(1),
  sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
  sse({ type: 'message_stop' }),
].join('');

// Iteration 2 (final): plain text answer.
const ITER2_SSE = [
  sse({ type: 'message_start', message: { id: 'msg_2', model: 'claude' } }),
  sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Final answer' } }),
  sse({ type: 'content_block_stop', index: 0 }),
  sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
  sse({ type: 'message_stop' }),
].join('');

function collectBuyerStream() {
  const chunks: Uint8Array[] = [];
  let doneCount = 0;
  return {
    callbacks: {
      onResponseStart: () => {},
      onResponseChunk: (chunk: { data: Uint8Array; done: boolean }) => {
        if (chunk.done) doneCount++;
        chunks.push(chunk.data);
      },
    } as ProviderStreamCallbacks,
    text: () => chunks.map(c => decoder.decode(c)).join(''),
    payloads: () => chunks.filter(c => c.length > 0).map(c => decoder.decode(c)),
    doneCount: () => doneCount,
  };
}

interface BlockEvent {
  type: string;
  index: number;
  content_block: { type: string; text?: string };
  delta: { type: string; text?: string };
}

/**
 * Every non-empty line of a forwarded SSE stream must be a complete SSE line.
 * Returns the events and their parsed payloads.
 */
function expectWellFormedSse<T = BlockEvent>(text: string): { events: string[]; payloads: T[] } {
  const lines = text.split('\n').filter(l => l.length > 0);
  for (const line of lines) {
    expect(line.startsWith('event: ') || line.startsWith('data: ') || line.startsWith('id:') || line.startsWith(':'),
      `malformed SSE line: ${JSON.stringify(line)}`).toBe(true);
  }
  const events = text.split('\n\n').filter(e => e.length > 0);
  const payloads: T[] = [];
  for (const event of events) {
    const dataLines = event.split('\n').filter(l => l.startsWith('data: '));
    if (dataLines.length === 0) continue;
    expect(() => {
      payloads.push(JSON.parse(dataLines.map(l => l.slice(6)).join('\n')));
    }, `unparseable SSE event data: ${JSON.stringify(event)}`).not.toThrow();
  }
  return { events, payloads };
}

/** Assemble the buyer's blocks by index, as a client does. Every block must start, stop and be unique. */
function assembleBlocks(payloads: BlockEvent[]): Array<{ type: string; text?: string }> {
  const blocks: Array<{ type: string; text?: string }> = [];
  const open = new Set<number>();
  for (const { type, index, content_block, delta } of payloads) {
    if (type === 'content_block_start') {
      expect(index).toBe(blocks.length);
      blocks.push({ ...content_block });
      open.add(index);
    } else if (type === 'content_block_delta') {
      expect(open.has(index)).toBe(true);
      if (delta.type === 'text_delta') {
        expect(blocks[index].type).toBe('text');
        blocks[index].text += delta.text!;
      }
    } else if (type === 'content_block_stop') {
      expect(open.delete(index)).toBe(true);
    }
  }
  expect(open.size).toBe(0);
  return blocks;
}

async function runLoop(
  inner: Provider,
  { maxIterations, path, body, tools = [knowledgeTool(KNOWLEDGE)] }: {
    maxIterations?: number; path?: string; body?: Record<string, unknown>; tools?: AntAgentTool[];
  } = {},
): Promise<{ text: string; payloads: string[]; doneCount: number; returned: string }> {
  const buyer = collectBuyerStream();
  const response = await runAgentLoopStream(
    inner,
    makeReq(path, body),
    () => ({ definition: AGENT, tools }),
    buyer.callbacks,
    { maxIterations },
  );
  return {
    text: buyer.text(), payloads: buyer.payloads(), doneCount: buyer.doneCount(), returned: decoder.decode(response.body),
  };
}

// ─── Tests ───────────────────────────────────────────────────────

describe('runAgentLoopStream — Anthropic thinking', () => {
  it.each([
    { display: 'omitted', parts: [''], maxIterations: 2 },
    { display: 'summarized', parts: ['Plan ', 'the answer.'], maxIterations: 2 },
    { display: 'summarized', parts: ['Plan ', 'the answer.'], maxIterations: 1 },
  ])('replays $display thinking and assembles the answer with a $maxIterations-round limit', async ({ parts, maxIterations }) => {
    const redacted = { type: 'redacted_thinking', data: 'opaque-redacted-block' };
    const first = [
      sse({ type: 'message_start', message: { id: 'msg_1', model: 'claude' } }),
      sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
      ...parts.map(thinking => sse({
        type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking },
      })),
      sse({
        type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'upstream-signature' },
      }),
      sse({ type: 'content_block_stop', index: 0 }),
      sse({ type: 'content_block_start', index: 1, content_block: redacted }),
      sse({ type: 'content_block_stop', index: 1 }),
      ...knowledgeCallSse(2),
      sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
      sse({ type: 'message_stop' }),
    ].join('');
    const { requests, onRequest } = captureRequests();
    const provider = streamFake([first, ITER2_SSE], [[first.indexOf('upstream-signature') + 4], []], onRequest);

    const { text, doneCount } = await runLoop(provider, { maxIterations });

    expect(requests).toHaveLength(2);
    expect(requests[1].messages.slice(-2)).toEqual([
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: parts.join(''), signature: 'upstream-signature' },
          redacted,
          { ...KNOWLEDGE_CALL, input: KNOWLEDGE_INPUT },
        ],
      },
      {
        role: 'user',
        content: [expect.objectContaining({ type: 'tool_result', tool_use_id: 'toolu_1' })],
      },
    ]);
    const { events, payloads } = expectWellFormedSse(text);
    const blocks = assembleBlocks(payloads);
    expect(blocks.map(block => block.type)).toEqual(['thinking', 'redacted_thinking', 'text']);
    expect(blocks[2].text).toBe('Final answer');
    expect(events.filter(event => event.startsWith('event: message_start'))).toHaveLength(1);
    expect(events.filter(event => event.startsWith('event: message_stop'))).toHaveLength(1);
    expect(doneCount).toBe(1);
  });
});

describe('runAgentLoopStream — multiline SSE payloads', () => {
  const start = (index: number) => ({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
  const delta = (index: number, text: string) => ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
  const stop = (index: number) => ({ type: 'content_block_stop', index });
  const messageStart = sse({ type: 'message_start', message: { id: 'msg_1', model: 'claude' } });
  const messageStop = sse({ type: 'message_stop' });

  it('keeps indexes unique when a multiline block start precedes a single-line one', async () => {
    const stream = [
      messageStart,
      sse(start(0), 2),
      sse(delta(0, 'First')),
      sse(stop(0)),
      sse(start(1)),
      sse(delta(1, 'Second')),
      sse(stop(1)),
      messageStop,
    ].join('');

    const { text } = await runLoop(streamFake([stream], [[]]));

    // No index changes in a single round, so every event passes through as is.
    expect(text).toBe(stream);
    expect(assembleBlocks(expectWellFormedSse(text).payloads).map(block => block.text)).toEqual(['First', 'Second']);
  });

  it.each([
    { name: 'LF', ending: '\n' },
    { name: 'CRLF', ending: '\r\n' },
    { name: 'CR', ending: '\r' },
  ])('remaps a multiline delta after a tool round with $name line endings', async ({ ending }) => {
    const second = [
      messageStart,
      sse(start(0)),
      `id: 7\n${sse(delta(0, 'Final answer'), 2)}`,
      sse(stop(0)),
      messageStop,
    ].join('').replaceAll('\n', ending);

    const { payloads } = await runLoop(streamFake([ITER1_SSE, second], [[], []]));

    const remapped = payloads.find(event => event.startsWith('id: 7'))!;
    expect(remapped).toBe(
      ['id: 7', 'event: content_block_delta', `data: ${JSON.stringify(delta(1, 'Final answer'))}`, '', ''].join(ending),
    );
    const forwarded = payloads.join('').replace(/\r\n|\r/g, '\n');
    expect(assembleBlocks(expectWellFormedSse(forwarded).payloads).map(block => block.text)).toEqual(['Hello buyer', 'Final answer']);
  });

  it('replays signed thinking and runs the tool when their payloads are multiline', async () => {
    const thinking = { type: 'thinking', thinking: 'Plan', signature: 'upstream-signature' };
    const first = [
      messageStart,
      sse({ type: 'content_block_start', index: 0, content_block: thinking }, 2),
      sse(stop(0), 2),
      sse({ type: 'content_block_start', index: 1, content_block: { ...KNOWLEDGE_CALL, input: KNOWLEDGE_INPUT } }, 2),
      sse(stop(1), 2),
      messageStop,
    ].join('');
    const { requests, onRequest } = captureRequests();

    const { text } = await runLoop(streamFake([first, ITER2_SSE], [[], []], onRequest));

    expect(requests).toHaveLength(2);
    expect(requests[1].messages.at(-2)).toEqual({
      role: 'assistant',
      content: [thinking, { ...KNOWLEDGE_CALL, input: KNOWLEDGE_INPUT }],
    });
    expect(text).toContain('Final answer');
  });

  it('hides an internal tool call whose name key and value are on separate data lines', async () => {
    const splitName = sse({ type: 'content_block_start', index: 1, content_block: KNOWLEDGE_CALL })
      .replace('"name":', '"name":\ndata: ');
    const first = ITER1_SSE.replace(knowledgeCallSse(1)[0], splitName);
    expect(first).toContain('"name":\ndata: "antseed_load_knowledge"');
    let calls = 0;

    const { text } = await runLoop(streamFake([first, ITER2_SSE], [[], []], () => { calls++; }));

    expect(calls).toBe(2);
    const { payloads } = expectWellFormedSse(text);
    expect(text).not.toContain('antseed_');
    expect(payloads.filter(p => p.type === 'message_start')).toHaveLength(1);
    expect(payloads.filter(p => p.type === 'message_stop')).toHaveLength(1);
    expect(payloads.at(-1)!.type).toBe('message_stop');
    expect(assembleBlocks(payloads).map(block => block.text)).toEqual(['Hello buyer', 'Final answer']);
  });

  it('replays a signature whose data lines come with and without a space after the colon', async () => {
    const signature = sse({
      type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'upstream signature' },
    });
    const spaced = signature.replace('"delta":', '\ndata:"delta":');
    const unspaced = signature.replace('data: ', 'data:').replace('"delta":', '\ndata: "delta":');
    const first = [
      messageStart,
      sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'Plan', signature: '' } }),
      spaced,
      unspaced,
      sse(stop(0)),
      ...knowledgeCallSse(1),
      messageStop,
    ].join('');
    const { requests, onRequest } = captureRequests();

    await runLoop(streamFake([first, ITER2_SSE], [[], []], onRequest));

    expect(requests).toHaveLength(2);
    expect(requests[1].messages.at(-2)!.content[0]).toEqual({
      type: 'thinking', thinking: 'Plan', signature: 'upstream signatureupstream signature',
    });
  });

  it('keeps the blank line after a remapped event that mixes line endings', async () => {
    const [head, tail] = JSON.stringify(delta(0, 'Final answer')).split('"delta":');
    const second = [
      messageStart,
      sse(start(0)),
      `event: content_block_delta\ndata: ${head}\rdata: "delta":${tail}\n\n`,
      sse(stop(0)),
      messageStop,
    ].join('');

    const { text } = await runLoop(streamFake([ITER1_SSE, second], [[], []]));

    // Read the stream as a client does: a CR followed by an LF is one line ending.
    const { payloads } = expectWellFormedSse(text.replace(/\r\n?/g, '\n'));
    expect(assembleBlocks(payloads).map(block => block.text)).toEqual(['Hello buyer', 'Final answer']);
  });
});

describe('runAgentLoopStream — chunk-boundary handling', () => {
  it.each([
    { name: 'is not a list', toolCalls: {} },
    { name: 'holds an entry without a usable name', toolCalls: [null, { function: { name: 7 } }] },
  ])('forwards the rest of an OpenAI chunk when tool_calls $name', async ({ toolCalls }) => {
    const stream = [chatCompletionChunk({ tool_calls: toolCalls }), chatCompletionChunk({}, 'stop'), CHAT_DONE].join('');

    const { text, doneCount } = await runLoop(streamFake([stream], [[]]), { path: '/v1/chat/completions' });

    expect(text).toBe(stream);
    expect(doneCount).toBe(1);
  });

  describe('with a Responses API stream', () => {
    const tools = [{ type: 'function', name: 'antseed_load_knowledge', parameters: {} }];
    const answer = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Final answer' }] };
    const call = {
      type: 'function_call', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: JSON.stringify(KNOWLEDGE_INPUT),
    };
    const answerStream = [
      sse({ type: 'response.created', response: { id: 'resp_1', output: [], tools } }),
      sse({ type: 'response.output_text.delta', output_index: 0, delta: 'Final answer' }),
      sse({ type: 'response.output_item.done', output_index: 0, item: answer }),
      sse({ type: 'response.completed', response: { id: 'resp_1', output: [answer], tools } }),
    ].join('');

    it('forwards a plain answer whose events echo an internal tool definition', async () => {
      const { text, doneCount } = await runLoop(streamFake([answerStream], [[]]), { path: '/v1/responses' });

      expect(text).toBe(answerStream);
      expect(doneCount).toBe(1);
    });

    it.each([
      { name: 'an output item', event: sse({ type: 'response.output_item.added', output_index: 0, item: call }) },
      { name: 'a whole response', event: sse({ type: 'response.completed', response: { id: 'resp_1', output: [call], tools } }) },
      { name: 'a whole response sent flat', event: sse({ type: 'response.completed', id: 'resp_1', output: [call], tools }) },
      {
        name: 'an output item before a whole response with an empty output',
        event: [
          sse({ type: 'response.output_item.done', output_index: 0, item: call }),
          sse({ type: 'response.completed', response: { id: 'resp_1', output: [], tools } }),
        ].join(''),
      },
    ])('hides an internal tool call that arrives in $name', async ({ event }) => {
      const callStream = [
        sse({ type: 'response.created', response: { id: 'resp_1', output: [], tools } }),
        event,
      ].join('');
      const { requests, onRequest } = captureRequests();

      const { text, payloads, doneCount } = await runLoop(
        streamFake([callStream, answerStream], [[], []], onRequest), { path: '/v1/responses' },
      );

      expect(requests).toHaveLength(2);
      expect(requests[1].input).toEqual([
        { role: 'user', content: 'hi' },
        call,
        expect.objectContaining({ type: 'function_call_output', call_id: 'call_1' }),
      ]);
      expect(text).not.toContain('call_1');
      expect(text).toContain('Final answer');
      expect(payloads.filter(p => p.startsWith('event: response.completed'))).toHaveLength(1);
      expect(payloads.filter(p => p.startsWith('event: response.created'))).toHaveLength(1);
      expect(doneCount).toBe(1);
    });

    describe('with visible items', () => {
      interface ResponsesEvent {
        type: string;
        sequence_number?: number;
        output_index: number;
        item: unknown;
        response: { id: string; status?: string; output: unknown[] };
      }
      const message = (id: string, text: string) => ({ id, type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
      const first = message('msg_1', 'Let me check.');
      const second = message('msg_2', 'Final answer');
      const buyerCall = { type: 'function_call', call_id: 'call_2', name: 'get_weather', arguments: '{}' };

      const events = (list: object[]): string => list.map(event => sse(event as { type: string })).join('');
      const itemEvents = (item: unknown, output_index: number) => [
        { type: 'response.output_item.added', output_index, item },
        { type: 'response.output_item.done', output_index, item },
      ];

      /** One upstream response. Like the API, it numbers its events and items from zero. */
      const round = (id: string, items: unknown[], { output = items, store }: { output?: unknown[]; store?: boolean } = {}): string =>
        events([
          { type: 'response.created', response: { id, store, output: [] } },
          { type: 'response.in_progress', response: { id, store, output: [] } },
          ...items.flatMap(itemEvents),
          { type: 'response.completed', response: { id, store, output } },
        ].map((event, sequence_number) => ({ ...event, sequence_number })));

      const runResponses = async (streams: string[], options: { maxIterations?: number; body?: Record<string, unknown> } = {}) => {
        const { requests, onRequest } = captureRequests();
        const provider = streamFake(streams, streams.map(() => []), onRequest);
        const { text, doneCount } = await runLoop(provider, { path: '/v1/responses', ...options });
        const { payloads } = expectWellFormedSse<ResponsesEvent>(text);
        return { text, payloads, final: payloads.at(-1)!, doneCount, requests };
      };

      const joined = [
        { type: 'response.created', response: { id: 'resp_1', output: [] } },
        { type: 'response.in_progress', response: { id: 'resp_1', output: [] } },
        ...itemEvents(first, 0),
        ...itemEvents(second, 1),
        { type: 'response.completed', response: { id: 'resp_1', output: [first, second] } },
      ];

      it.each([
        { name: 'joins two rounds into one response', maxIterations: 2, output: [second] },
        { name: 'joins them when the round limit is reached', maxIterations: 1, output: [second] },
        { name: 'lists every item when the final output is empty', maxIterations: 2, output: [] },
      ])('$name', async ({ maxIterations, output }) => {
        const { payloads, doneCount } = await runResponses(
          [round('resp_1', [first, call]), round('resp_2', [second], { output })], { maxIterations },
        );

        expect(payloads).toEqual(joined.map(event => expect.objectContaining(
          'response' in event ? { ...event, response: expect.objectContaining(event.response) } : event,
        )));
        const sequence = payloads.map(event => event.sequence_number!);
        expect(sequence).toEqual([...new Set(sequence)].sort((a, b) => a - b));
        expect(doneCount).toBe(1);
      });

      it('counts an item that only the whole response of a round holds', async () => {
        const firstRound = events([
          { type: 'response.created', response: { id: 'resp_1', output: [] } },
          { type: 'response.completed', response: { id: 'resp_1', output: [first, call] } },
        ]);

        const { payloads, final } = await runResponses([firstRound, round('resp_2', [second])]);

        expect(final.response.output).toEqual([first, second]);
        expect(payloads.filter(event => event.item).map(event => event.output_index)).toEqual([1, 1]);
      });

      it.each([
        { name: 'ends a stored response with the ID that holds the answer', store: true, echoed: undefined, finalId: 'resp_2' },
        { name: 'goes by the store setting that upstream reports', store: undefined, echoed: true, finalId: 'resp_2' },
        { name: 'keeps one ID when upstream reports that nothing is stored', store: true, echoed: false, finalId: 'resp_1' },
        { name: 'keeps one ID when nothing is stored', store: false, echoed: undefined, finalId: 'resp_1' },
      ])('$name', async ({ store, echoed, finalId }) => {
        const { payloads, requests } = await runResponses(
          [round('resp_1', [first, call]), round('resp_2', [second], { store: echoed })], { body: { store } },
        );

        expect(payloads.flatMap(({ type, response }) => (response ? [[type, response.id]] : []))).toEqual([
          ['response.created', 'resp_1'],
          ['response.in_progress', 'resp_1'],
          ['response.completed', finalId],
        ]);
        expect(requests[1].store).toBe(store);
      });

      it('stores everything the buyer was told under the ID a follow-up continues from', async () => {
        const { final, requests } = await runResponses(
          [round('resp_1', [first, call]), round('resp_2', [second])], { body: { store: true } },
        );

        // Upstream keeps a response as the input of its request and its own output.
        expect(final.response.id).toBe('resp_2');
        expect([...requests[1].input!, second]).toEqual([
          { role: 'user', content: 'hi' },
          first,
          call,
          expect.objectContaining({ type: 'function_call_output', call_id: call.call_id }),
          second,
        ]);
      });

      it.each([
        { name: 'finish in reverse order', finish: [1, 0] },
        { name: 'finish after the internal call starts', finish: [2, 1, 0] },
      ])('lists items by their streamed index when they $name', async ({ finish }) => {
        const items = [first, message('msg_1b', 'One moment.'), call];
        const started = (item: object) => ('content' in item ? { ...item, content: [] } : { ...item, arguments: '' });
        const firstRound = events([
          { type: 'response.created', response: { id: 'resp_1', output: [] } },
          ...items.map((item, output_index) => ({ type: 'response.output_item.added', output_index, item: started(item) })),
          { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Let me check.' },
          { type: 'response.function_call_arguments.delta', output_index: 2, delta: call.arguments },
          ...finish.map(output_index => ({ type: 'response.output_item.done', output_index, item: items[output_index] })),
          { type: 'response.completed', response: { id: 'resp_1', output: items } },
        ]);

        const { text, payloads, final } = await runResponses([firstRound, round('resp_2', [second])]);

        expect(text).not.toContain('call_1');
        expect(text).not.toContain('function_call_arguments');
        expect(final.response.output).toEqual([first, items[1], second]);
        const done = payloads.filter(event => event.type === 'response.output_item.done');
        expect(done).toHaveLength(3);
        for (const { output_index, item } of done) expect(final.response.output[output_index]).toEqual(item);
      });

      it.each([
        { name: 'comes after the internal one', stream: round('resp_1', [call, buyerCall]), streamed: true },
        { name: 'comes before the internal one', stream: round('resp_1', [buyerCall, call]), streamed: true },
        {
          name: 'arrives only in the whole response',
          stream: events([
            { type: 'response.created', response: { id: 'resp_1', output: [] } },
            { type: 'response.completed', response: { id: 'resp_1', output: [call, buyerCall] } },
          ]),
          streamed: false,
        },
      ])('delivers a buyer tool call that $name', async ({ stream, streamed }) => {
        const { text, payloads, final, requests, doneCount } = await runResponses([stream]);

        expect(requests).toHaveLength(1);
        expect(text).not.toContain('antseed_');
        expect(payloads.filter(event => event.item)).toEqual(
          streamed ? itemEvents(buyerCall, 0).map(event => expect.objectContaining(event)) : [],
        );
        expect(final).toMatchObject({ type: 'response.completed', response: { id: 'resp_1', output: [buyerCall] } });
        expect(doneCount).toBe(1);
      });

      it('hides an internal tool call that the final round still makes', async () => {
        const { text, final, doneCount } = await runResponses(
          [round('resp_1', [first, call]), round('resp_2', [second, call])], { maxIterations: 1 },
        );

        expect(text).not.toContain('antseed_');
        expect(final).toMatchObject({ type: 'response.completed', response: { output: [first, second] } });
        expect(doneCount).toBe(1);
      });
    });
  });

  describe('when a round calls an internal tool and one of the buyer\'s', () => {
    /** Run one mixed round. The loop must stop there and leave the call to the buyer. */
    async function runMixedRound(stream: string, path: string) {
      let calls = 0;
      const { text, doneCount } = await runLoop(streamFake([stream], [[40, 200]], () => { calls++; }), { path });
      expect(calls).toBe(1);
      expect(doneCount).toBe(1);
      expect(text).not.toContain('antseed_');
      expect(text).not.toContain('internal_1');
      return text;
    }
    const parse = (text: string) => text.split('\n\n')
      .map(event => event.split('\n').find(line => line.startsWith('data: '))?.slice(6))
      .filter((data): data is string => !!data && data !== '[DONE]')
      .map(data => JSON.parse(data));

    const responsesCall = (id: string, name: string) => ({ type: 'function_call', id: `fc_${id}`, call_id: id, name, arguments: '{}' });
    const internal = responsesCall('internal_1', 'antseed_load_knowledge');
    const buyers = responsesCall('buyer_1', 'get_weather');
    const callEvents = (index: number, item: typeof buyers) => [
      sse({ type: 'response.output_item.added', output_index: index, item: { ...item, arguments: '' } }),
      sse({ type: 'response.function_call_arguments.delta', output_index: index, item_id: item.id, delta: '{}' }),
      sse({ type: 'response.output_item.done', output_index: index, item }),
    ];

    it.each([
      { order: 'after', items: [internal, buyers] },
      { order: 'before', items: [buyers, internal] },
    ])('sends the buyer\'s Responses call that comes $order it, and the completion', async ({ items }) => {
      const text = await runMixedRound([
        sse({ type: 'response.created', response: { id: 'resp_1', output: [] } }),
        ...items.flatMap((item, index) => callEvents(index, item)),
        sse({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: items } }),
      ].join(''), '/v1/responses');

      expect(text).toBe([
        sse({ type: 'response.created', response: { id: 'resp_1', output: [] } }),
        ...callEvents(0, buyers),
        sse({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [buyers] } }),
      ].join(''));
    });

    it.each([
      { shape: 'nested', wrap: (response: object) => ({ type: 'response.completed', response }) },
      { shape: 'flat', wrap: (response: object) => ({ type: 'response.completed', ...response }) },
    ])('sends the buyer\'s Responses call that only a $shape completion holds', async ({ wrap }) => {
      const text = await runMixedRound(sse(wrap({ id: 'resp_1', output: [internal, buyers] })), '/v1/responses');

      expect(text).toBe(sse(wrap({ id: 'resp_1', output: [buyers] })));
    });

    it('sends the buyer\'s Anthropic call and the end of the message', async () => {
      const text = await runMixedRound([
        sse({ type: 'message_start', message: { id: 'msg_1' } }),
        sse({ type: 'content_block_start', index: 0, content_block: { ...KNOWLEDGE_CALL, id: 'internal_1' } }),
        sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } }),
        sse({ type: 'content_block_stop', index: 0 }),
        sse({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'buyer_1', name: 'get_weather' } }),
        sse({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } }),
        sse({ type: 'content_block_stop', index: 1 }),
        sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
        sse({ type: 'message_stop' }),
      ].join(''), '/v1/messages');

      const { payloads } = expectWellFormedSse(text);
      expect(assembleBlocks(payloads)).toEqual([{ type: 'tool_use', id: 'buyer_1', name: 'get_weather' }]);
      expect(payloads.slice(-2).map(p => p.type)).toEqual(['message_delta', 'message_stop']);
    });

    it.each([
      { layout: 'chunks of their own', together: false },
      { layout: 'one chunk', together: true },
    ])('sends the buyer\'s Chat Completions call when both arrive in $layout', async ({ together }) => {
      const starts = [
        { index: 0, id: 'internal_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '' } },
        { index: 1, id: 'buyer_1', type: 'function', function: { name: 'get_weather', arguments: '' } },
      ];
      const text = await runMixedRound([
        chatCompletionChunk({ role: 'assistant', content: null }),
        ...(together ? [chatCompletionChunk({ tool_calls: starts })] : starts.map(call => chatCompletionChunk({ tool_calls: [call] }))),
        chatCompletionChunk({ tool_calls: [{ index: 0, function: { arguments: '{"name":"x"}' } }] }),
        chatCompletionChunk({ tool_calls: [{ index: 1, function: { arguments: '{"city":"Pune"}' } }] }),
        chatCompletionChunk({}, 'tool_calls'),
        CHAT_DONE,
      ].join(''), '/v1/chat/completions');

      expect(parse(text).map(({ choices: [{ delta, finish_reason }] }) => ({ delta, finish_reason }))).toEqual([
        { delta: { role: 'assistant', content: null }, finish_reason: null },
        { delta: { tool_calls: [{ ...starts[1], index: 0 }] }, finish_reason: null },
        { delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"Pune"}' } }] }, finish_reason: null },
        { delta: {}, finish_reason: 'tool_calls' },
      ]);
      expect(text.endsWith(CHAT_DONE)).toBe(true);
    });
  });

  describe('with a Chat Completions tool call', () => {
    const start = (id: string, name: string, index?: number) => ({ index, id, type: 'function', function: { name, arguments: '' } });
    const answer = [chatCompletionChunk({ content: 'Final answer' }), chatCompletionChunk({}, 'stop'), CHAT_DONE].join('');
    const path = '/v1/chat/completions';

    it.each([
      { name: 'has empty arguments', deltas: [start('internal_1', 'antseed_load_knowledge', 0)] },
      {
        name: 'comes without an index',
        deltas: [start('internal_1', 'antseed_load_knowledge'), { function: { arguments: '{"name":"linkedin-posting"}' } }],
      },
    ])('runs an internal call that $name', async ({ deltas }) => {
      const first = [...deltas.map(call => chatCompletionChunk({ tool_calls: [call] })), chatCompletionChunk({}, 'tool_calls'), CHAT_DONE].join('');
      const { requests, onRequest } = captureRequests();

      const { text, doneCount } = await runLoop(streamFake([first, answer], [[], []], onRequest), { path });

      expect(requests).toHaveLength(2);
      expect(requests[1].messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'internal_1' });
      expect(text).toBe(answer);
      expect(doneCount).toBe(1);
    });

    it('leaves a buyer call with empty arguments to the buyer', async () => {
      const buyerCall = start('buyer_1', 'get_time', 1);
      const stream = [
        chatCompletionChunk({ tool_calls: [start('internal_1', 'antseed_load_knowledge', 0)] }),
        chatCompletionChunk({ tool_calls: [buyerCall] }),
        chatCompletionChunk({}, 'tool_calls'),
        CHAT_DONE,
      ].join('');

      const { text, doneCount } = await runLoop(streamFake([stream, answer], [[], []]), { path });

      expect(text).toBe([chatCompletionChunk({ tool_calls: [{ ...buyerCall, index: 0 }] }), chatCompletionChunk({}, 'tool_calls'), CHAT_DONE].join(''));
      expect(doneCount).toBe(1);
    });
  });

  describe('when the provider answers with one plain JSON body', () => {
    const internal = { ...KNOWLEDGE_CALL, input: KNOWLEDGE_INPUT };
    const buyers = { type: 'tool_use', id: 'buyer_1', name: 'get_weather', input: {} };

    it('hides an internal tool call and goes on', async () => {
      const body = JSON.stringify({ id: 'msg_1', content: [internal], stop_reason: 'tool_use' });

      const { text, doneCount } = await runLoop(streamFake([body, ITER2_SSE], [[20], []]));

      expect(text).toBe(ITER2_SSE);
      expect(doneCount).toBe(1);
    });

    it('sends the buyer\'s part of a mixed round', async () => {
      const body = { id: 'msg_1', content: [internal, buyers], stop_reason: 'tool_use' };

      const { text, doneCount } = await runLoop(streamFake([JSON.stringify(body)], [[]]));

      expect(JSON.parse(text)).toEqual({ ...body, content: [buyers] });
      expect(doneCount).toBe(1);
    });
  });

  describe('when the provider resolves with a plain response and never calls back', () => {
    const internal = { ...KNOWLEDGE_CALL, input: KNOWLEDGE_INPUT };
    const buyers = { type: 'tool_use', id: 'buyer_1', name: 'get_weather', input: {} };
    const text = { type: 'text', text: 'Final answer' };
    const message = (...content: unknown[]) => ({ id: 'msg_1', content, stop_reason: 'tool_use' });

    /** Answer each request with the next body: SSE text through the callbacks, an object as plain JSON without them. */
    function plainProvider(bodies: Array<string | object>): Provider {
      let calls = 0;
      const streamed = fakeStreamProvider('fake-plain', (req, callbacks) => {
        const body = bodies[calls - 1] as string;
        callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(body), done: true });
        return body;
      });
      return {
        ...streamed,
        handleRequestStream: async (req, callbacks) => {
          const body = bodies[calls++];
          if (typeof body === 'string') return streamed.handleRequestStream!(req, callbacks);
          return {
            requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
            body: encoder.encode(JSON.stringify(body)),
          };
        },
      };
    }

    it.each([
      { name: 'the answer after a tool round', bodies: [message(internal), message(text)], maxIterations: 2, expected: message(text) },
      { name: 'the buyer\'s part of a mixed round', bodies: [message(internal, buyers)], maxIterations: 2, expected: message(buyers) },
      {
        name: 'the final round without its internal call',
        bodies: [message(internal), message(text, internal)], maxIterations: 1,
        expected: { ...message(text), stop_reason: 'end_turn' },
      },
    ])('returns $name', async ({ bodies, maxIterations, expected }) => {
      const { payloads, doneCount, returned } = await runLoop(plainProvider(bodies), { maxIterations });

      expect(JSON.parse(returned)).toEqual(expected);
      expect(payloads).toEqual([]);
      expect(doneCount).toBe(0);
    });

    it('ends a stream that an earlier round opened', async () => {
      const { payloads, doneCount } = await runLoop(plainProvider([ITER1_SSE, message(internal, text), message(text)]));

      expect(payloads.at(-1)).toBe(JSON.stringify(message(text)));
      expect(payloads.join('')).not.toContain('antseed_');
      expect(doneCount).toBe(1);
    });
  });

  describe('when a round has an internal call that is not run', () => {
    const functionCall = (args: string) => ({ id: 'internal_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: args } });
    const chatRound = (args: string, finishReason: string) => [
      chatCompletionChunk({ content: 'Hello buyer' }),
      chatCompletionChunk({ tool_calls: [{ index: 0, ...functionCall(args) }] }),
      chatCompletionChunk({}, finishReason),
      CHAT_DONE,
    ].join('');
    const anthropicRound = (args: string, stopReason: string) => [
      ITER1_SSE.slice(0, ITER1_SSE.indexOf(knowledgeCallSse(1)[0])),
      sse({ type: 'content_block_start', index: 1, content_block: { ...KNOWLEDGE_CALL, input: {} } }),
      sse({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: args } }),
      sse({ type: 'content_block_stop', index: 1 }),
      sse({ type: 'message_delta', delta: { stop_reason: stopReason } }),
      sse({ type: 'message_stop' }),
    ].join('');
    const responsesRound = (args: string, status: string) => {
      const output = [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello buyer' }] },
        { type: 'function_call', call_id: 'internal_1', name: 'antseed_load_knowledge', arguments: args },
      ];
      return [
        sse({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } }),
        ...output.map((item, output_index) => sse({ type: 'response.output_item.done', output_index, item })),
        sse({ type: `response.${status}`, response: { id: 'resp_1', status, output } }),
      ].join('');
    };
    const formats = [
      { path: '/v1/chat/completions', round: chatRound, cut: 'length', finished: 'tool_calls', withoutCalls: '"finish_reason":"stop"' },
      { path: '/v1/messages', round: anthropicRound, cut: 'max_tokens', finished: 'tool_use', withoutCalls: '"stop_reason":"end_turn"' },
      { path: '/v1/responses', round: responsesRound, cut: 'incomplete', finished: 'completed', withoutCalls: '"status":"completed"' },
    ];

    /** Run the loop with a tool that counts its calls. */
    async function runCounted(streams: string[], path: string, maxIterations?: number) {
      let toolCalls = 0;
      const tool: AntAgentTool = {
        name: 'load_knowledge', description: '', parameters: {}, execute: () => { toolCalls++; return 'tips'; },
      };
      const { requests, onRequest } = captureRequests();
      const result = await runLoop(streamFake(streams, streams.map(() => []), onRequest), { path, maxIterations, tools: [tool] });
      return { ...result, toolCalls, requestCount: requests.length };
    }

    it.each(formats.flatMap(({ path, round, cut, finished, withoutCalls }) => [
      { path, why: 'cut off at the limit', stream: round('{"name":"linked', cut), reason: `"${cut}"` },
      { path, why: 'cut off before its arguments', stream: round('', cut), reason: `"${cut}"` },
      { path, why: 'malformed', stream: round('{"name":"linked', finished), reason: withoutCalls },
    ]))('does not run a $path call that is $why', async ({ path, stream, reason }) => {
      const { text, returned, doneCount, toolCalls, requestCount } = await runCounted([stream], path);

      expect(toolCalls).toBe(0);
      expect(requestCount).toBe(1);
      for (const seen of [text, returned]) {
        expect(seen).toContain('Hello buyer');
        expect(seen).toContain(reason);
        expect(seen).not.toContain('antseed_');
        expect(seen).not.toContain('linked');
      }
      expect(doneCount).toBe(1);
    });

    it.each(formats)('hides a $path call that the forced final round still makes', async ({ path, round, finished, withoutCalls }) => {
      const stream = round(JSON.stringify(KNOWLEDGE_INPUT), finished);

      const { text, returned, doneCount, toolCalls } = await runCounted([stream, stream], path, 1);

      expect(toolCalls).toBe(1);
      for (const seen of [text, returned]) {
        expect(seen).toContain(withoutCalls);
        expect(seen).not.toContain('antseed_');
        expect(seen).not.toContain('linkedin');
      }
      expect(doneCount).toBe(1);
    });

    it('leaves the round to the buyer when their Anthropic call was cut off', async () => {
      const stream = [
        sse({ type: 'message_start', message: { id: 'msg_1' } }),
        ...knowledgeCallSse(0),
        sse({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'buyer_1', name: 'get_weather', input: {} } }),
      ].join('');

      const { text, toolCalls, doneCount } = await runCounted([stream, ITER2_SSE], '/v1/messages');

      expect(toolCalls).toBe(0);
      expect(text).toContain('buyer_1');
      expect(text).not.toContain('Final answer');
      expect(doneCount).toBe(1);
    });
  });

  it('sends the text of a Chat Completions chunk that also holds an internal call and the end of its round', async () => {
    const call = { index: 0, id: 'internal_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: JSON.stringify(KNOWLEDGE_INPUT) } };
    const first = [chatCompletionChunk({ content: 'Let me check. ', tool_calls: [call] }, 'tool_calls'), CHAT_DONE].join('');
    const answer = [chatCompletionChunk({ content: 'Final answer' }, 'stop'), CHAT_DONE].join('');

    const { text, doneCount } = await runLoop(streamFake([first, answer], [[], []]), { path: '/v1/chat/completions' });

    expect(text).toBe([chatCompletionChunk({ content: 'Let me check. ' }), answer].join(''));
    expect(doneCount).toBe(1);
  });

  it.each([
    { path: '/v1/messages', first: ITER1_SSE.replaceAll('"index":1,', ''), answer: ITER2_SSE },
    {
      path: '/v1/responses',
      first: [
        sse({ type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_1', call_id: 'toolu_1', name: 'antseed_load_knowledge', arguments: '' } }),
        sse({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"name":"linkedin-posting"}' }),
      ].join(''),
      answer: sse({ type: 'response.completed', response: { id: 'resp_2', output: [] } }),
    },
  ])('hides an internal call whose $path events carry no index', async ({ path, first, answer }) => {
    const { text } = await runLoop(streamFake([first, answer], [[], []]), { path });

    expect(text).not.toContain('antseed_');
    expect(text).not.toContain('linkedin');
  });

  it('ends the stream when upstream leaves a gap in the block indexes', async () => {
    const stream = ITER2_SSE.replaceAll('"index":0', '"index":1');

    const { text, doneCount } = await runLoop(streamFake([stream], [[]]));

    expect(assembleBlocks(expectWellFormedSse(text).payloads)).toEqual([{ type: 'text', text: 'Final answer' }]);
    expect(doneCount).toBe(1);
  });

  it('calls the chunk callback on its own object', async () => {
    const buyer = {
      received: '',
      onResponseStart() {},
      onResponseChunk(chunk: { data: Uint8Array }) { this.received += decoder.decode(chunk.data); },
    };

    await runAgentLoopStream(
      streamFake([ITER2_SSE], [[]]), makeReq(), () => ({ definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] }), buyer,
    );

    expect(buyer.received).toBe(ITER2_SSE);
  });

  it('forwards the real message_start after one that carries no data', async () => {
    const { text } = await runLoop(streamFake([`event:message_start\n\n${ITER1_SSE}`, ITER2_SSE], [[], []]));

    const starts = expectWellFormedSse(text.replace('event:message_start\n\n', '')).payloads.filter(p => p.type === 'message_start');
    expect(starts).toHaveLength(1);
  });

  it('forwards well-formed events when chunks align with events (no splits)', async () => {
    const { text, doneCount } = await runLoop(streamFake([ITER1_SSE, ITER2_SSE], [[], []]));

    const { events } = expectWellFormedSse(text);
    expect(doneCount).toBe(1);
    expect(events.filter(e => e.includes('event: message_start'))).toHaveLength(1);
    expect(events.filter(e => e.includes('event: message_stop'))).toHaveLength(1);
    expect(text).toContain('Hello buyer');
    expect(text).toContain('Final answer');
    expect(text).not.toContain('antseed');
    expect(text).not.toContain('toolu_1');
  });

  it.each([
    {
      // Cut inside the antseed content_block_start event, before its name completes:
      // the first half contains no detectable marker, the second half does.
      name: 'does not forward a partial event whose tail reveals the internal tool call',
      cut: ITER1_SSE.indexOf('"name":"antseed') + 1,
    },
    {
      // Cut inside the buyer's text_delta event: its closing brace lands in the
      // next chunk together with the internal tool call start.
      name: 'does not drop the tail of a buyer event that shares a chunk with the tool call',
      cut: ITER1_SSE.indexOf('Hello buyer') + 'Hello buyer'.length,
    },
  ])('$name', async ({ cut }) => {
    expect(cut).toBeGreaterThan(0);

    const { text } = await runLoop(streamFake([ITER1_SSE, ITER2_SSE], [[cut], []]));

    const { events } = expectWellFormedSse(text);
    expect(events.filter(e => e.includes('event: message_start'))).toHaveLength(1);
    expect(events.filter(e => e.includes('event: message_stop'))).toHaveLength(1);
    expect(text).toContain('Hello buyer');
    expect(text).toContain('Final answer');
    expect(text).not.toContain('antseed');
    expect(text).not.toContain('toolu_1');
  });

  it('splits events on CR-only blank lines', async () => {
    // CR-only line endings are valid SSE. Without recognizing \r\r as a
    // boundary the whole round buffers into one event, and the internal tool
    // call in it would suppress the buyer's text too.
    const iter1 = ITER1_SSE.replace(/\n/g, '\r');
    const iter2 = ITER2_SSE.replace(/\n/g, '\r');
    // Also cut between the two CRs of a boundary.
    const cut = iter1.indexOf('\r\r') + 1;

    const { text, payloads, doneCount } = await runLoop(streamFake([iter1, iter2], [[cut], []]));

    expect(doneCount).toBe(1);
    for (const payload of payloads) expect(payload.endsWith('\r\r')).toBe(true);
    const { events } = expectWellFormedSse(text.replace(/\r/g, '\n'));
    expect(events.filter(e => e.includes('event: message_start'))).toHaveLength(1);
    expect(events.filter(e => e.includes('event: message_stop'))).toHaveLength(1);
    expect(text).toContain('Hello buyer');
    expect(text).toContain('Final answer');
    expect(text).not.toContain('antseed');
  });

  it.each([
    { name: 'inside the line ending before the blank line', offset: 1 },
    { name: 'inside the blank line itself', offset: 3 },
  ])('keeps a CRLF split across chunks $name with its event', async ({ offset }) => {
    const iter1 = ITER1_SSE.replace(/\n/g, '\r\n');
    const iter2 = ITER2_SSE.replace(/\n/g, '\r\n');
    // Cut right after a CR of the first event's \r\n\r\n boundary.
    const cut = iter1.indexOf('\r\n\r\n') + offset;

    const { text, payloads } = await runLoop(streamFake([iter1, iter2], [[cut], []]));

    // Every forwarded event is whole: none ends in a lone CR or starts with
    // the stray LF of a split CRLF.
    for (const payload of payloads) {
      expect(payload.endsWith('\r\n\r\n')).toBe(true);
      expect(payload.startsWith('\n')).toBe(false);
    }
    const { events } = expectWellFormedSse(text.replace(/\r\n/g, '\n'));
    expect(events.filter(e => e.includes('event: message_start'))).toHaveLength(1);
    expect(text).toContain('Hello buyer');
    expect(text).toContain('Final answer');
    expect(text).not.toContain('antseed');
  });

  it('keeps a nonempty partial chunk buffered until its event completes', async () => {
    // First chunk ends inside the first event's data line, before the first
    // event delimiter. The prefix alone is not a valid SSE event.
    const cut = ITER1_SSE.indexOf('message_start') + 5;
    expect(cut).toBeGreaterThan(0);

    const { text } = await runLoop(streamFake([ITER1_SSE, ITER2_SSE], [[cut], []]));

    const { events } = expectWellFormedSse(text);
    expect(events.filter(e => e.includes('event: message_start'))).toHaveLength(1);
    // No truncated prefix from the first chunk leaked through as its own event.
    expect(events.some(e => e.startsWith('event: mess\n'))).toBe(false);
  });

  it('delivers a nonempty terminal chunk exactly once', async () => {
    // Provider error paths can emit a complete event body in a done:true chunk.
    // The framing drains it through the event filter, then forwards an empty
    // terminal marker — the payload must not also be replayed raw.
    const payload = ITER2_SSE;
    const inner = fakeStreamProvider('fake-terminal', (req, callbacks) => {
      callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(payload), done: true });
      return payload;
    });
    const { text, doneCount } = await runLoop(inner);
    expect(doneCount).toBe(1);
    expect(text).toBe(payload);
  });

  it('forwards a buffered unterminated tail on an empty terminal chunk exactly once', async () => {
    // A nonempty chunk ends mid-event (no trailing blank line); the next chunk
    // is the empty done:true marker. The buffered tail must be flushed through
    // the event filter and reach the buyer exactly once before completion.
    const cut = ITER2_SSE.indexOf('message_start') + 5;
    expect(cut).toBeGreaterThan(0);
    const tail = ITER2_SSE.slice(0, cut);
    const inner = fakeStreamProvider('fake-empty-terminal', (req, callbacks) => {
      // Nonempty unterminated tail with done:false, then an empty done:true.
      callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(tail), done: false });
      callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
      return tail;
    });
    const { text, doneCount } = await runLoop(inner);
    expect(doneCount).toBe(1);
    // The unterminated prefix was buffered, then flushed as an event on the
    // empty terminal chunk. It reaches the buyer once, not zero times and not
    // replayed raw a second time alongside the empty marker.
    expect(text).toBe(tail);
  });

  it('suppresses a message_start split across chunks on a later iteration', async () => {
    // Cut inside iteration 2's message_start event line.
    const cut = ITER2_SSE.indexOf('message_start') + 5;
    expect(cut).toBeGreaterThan(0);

    const { text } = await runLoop(streamFake([ITER1_SSE, ITER2_SSE], [[], [cut]]));

    const { events } = expectWellFormedSse(text);
    expect(events.filter(e => e.includes('message_start'))).toHaveLength(1);
    expect(events.filter(e => e.includes('event: message_stop'))).toHaveLength(1);
    expect(text).toContain('Final answer');
  });
});
