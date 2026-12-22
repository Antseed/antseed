import { describe, it, expect } from 'vitest';
import type {
  Provider,
  SerializedHttpRequest,
  SerializedHttpResponse,
  ProviderStreamCallbacks,
} from '@antseed/node';
import { runAgentLoopStream } from './agent-loop.js';
import { knowledgeTool } from './tools.js';
import type { AntAgentDefinition, KnowledgeModule } from './loader.js';

// ─── Helpers ─────────────────────────────────────────────────────

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Format one SSE event. With an indent, its JSON payload spans several `data` lines. */
function sse(data: { type: string } & Record<string, unknown>, indent = 0): string {
  const json = JSON.stringify(data, null, indent).replaceAll('\n', '\ndata: ');
  return `event: ${data.type}\ndata: ${json}\n\n`;
}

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
      const body = emit(req, callbacks);
      return {
        requestId: req.requestId,
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: encoder.encode(body),
      };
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
  const requests: Array<{
    messages: Array<{ content: unknown[] }>; input?: unknown[]; store?: boolean; previous_response_id?: string;
  }> = [];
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
function expectWellFormedSse(text: string): { events: string[]; payloads: BlockEvent[] } {
  const lines = text.split('\n').filter(l => l.length > 0);
  for (const line of lines) {
    expect(line.startsWith('event: ') || line.startsWith('data: ') || line.startsWith('id:') || line.startsWith(':'),
      `malformed SSE line: ${JSON.stringify(line)}`).toBe(true);
  }
  const events = text.split('\n\n').filter(e => e.length > 0);
  const payloads: BlockEvent[] = [];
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
  { maxIterations, path, body }: { maxIterations?: number; path?: string; body?: Record<string, unknown> } = {},
): Promise<{ text: string; payloads: string[]; doneCount: number }> {
  const buyer = collectBuyerStream();
  await runAgentLoopStream(
    inner,
    makeReq(path, body),
    () => ({ definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] }),
    buyer.callbacks,
    { maxIterations },
  );
  return { text: buyer.text(), payloads: buyer.payloads(), doneCount: buyer.doneCount() };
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
    const chunk = (delta: unknown, finishReason: string | null) =>
      `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
    const stream = [chunk({ tool_calls: toolCalls }, null), chunk({}, 'stop'), 'data: [DONE]\n\n'].join('');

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
        expect.objectContaining({ type: 'function_call_output', call_id: call.call_id }),
      ]);
      expect(text).not.toContain('call_1');
      expect(text).toContain('Final answer');
      expect(payloads.filter(p => p.startsWith('event: response.created'))).toHaveLength(1);
      expect(doneCount).toBe(1);
    });

    describe('with visible items in two rounds', () => {
      const message = (id: string, text: string) => ({ id, type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
      const first = message('msg_1', 'Let me check.');
      const second = message('msg_2', 'Final answer');

      /** One upstream response. Like the API, it numbers its events and items from zero. */
      const round = (id: string, items: Array<Record<string, unknown>>, finalOutput = items): string => [
        { type: 'response.created', response: { id, output: [] } },
        { type: 'response.in_progress', response: { id, output: [] } },
        ...items.flatMap((item, output_index) => [
          { type: 'response.output_item.added', output_index, item },
          { type: 'response.output_item.done', output_index, item },
        ]),
        { type: 'response.completed', response: { id, output: finalOutput } },
      ].map((event, sequence_number) => sse({ ...event, sequence_number })).join('');

      const joined = [
        { type: 'response.created', response: { id: 'resp_1', output: [] } },
        { type: 'response.in_progress', response: { id: 'resp_1', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: first },
        { type: 'response.output_item.done', output_index: 0, item: first },
        { type: 'response.output_item.added', output_index: 1, item: second },
        { type: 'response.output_item.done', output_index: 1, item: second },
        { type: 'response.completed', response: { id: 'resp_1', output: [first, second] } },
      ].map((event, sequence_number) => ({ ...event, sequence_number }));

      it.each([
        { name: 'joins them into one response', maxIterations: 2, finalOutput: [second] },
        { name: 'joins them when the round limit is reached', maxIterations: 1, finalOutput: [second] },
        { name: 'lists them all when the final output is empty', maxIterations: 2, finalOutput: [] },
      ])('$name', async ({ maxIterations, finalOutput }) => {
        const provider = streamFake([round('resp_1', [first, call]), round('resp_2', [second], finalOutput)], [[], []]);

        const { text, doneCount } = await runLoop(provider, { maxIterations, path: '/v1/responses' });

        expect(expectWellFormedSse(text).payloads).toEqual(joined);
        expect(doneCount).toBe(1);
      });

      it.each([
        { name: 'ends a stored response with the ID that holds the answer', store: true, echoed: undefined, finalId: 'resp_2' },
        { name: 'goes by the store setting that upstream reports', store: undefined, echoed: true, finalId: 'resp_2' },
        { name: 'keeps one ID when upstream reports that nothing is stored', store: true, echoed: false, finalId: 'resp_1' },
        { name: 'keeps one ID when nothing is stored', store: false, echoed: undefined, finalId: 'resp_1' },
      ])('$name', async ({ store, echoed, finalId }) => {
        const answer = round('resp_2', [second]).replaceAll('"id":"resp_2"', `"id":"resp_2"${echoed === undefined ? '' : `,"store":${echoed}`}`);
        const { requests, onRequest } = captureRequests();
        const provider = streamFake([round('resp_1', [first, call]), answer], [[], []], onRequest);

        const { text } = await runLoop(provider, { path: '/v1/responses', body: { store } });

        const payloads = expectWellFormedSse(text).payloads as unknown as Array<{ type: string; response?: { id: string } }>;
        expect(payloads.flatMap(({ type, response }) => (response ? [[type, response.id]] : []))).toEqual([
          ['response.created', 'resp_1'],
          ['response.in_progress', 'resp_1'],
          ['response.completed', finalId],
        ]);
        expect(requests[1].store).toBe(store);
      });

      it('continues a follow-up from the round that holds the stored answer', async () => {
        // Stores each response the way the API does: its own output, under its own ID.
        const stored = new Map<string, unknown[]>();
        const rounds = [
          { id: 'resp_1', items: [first, call] },
          { id: 'resp_2', items: [second] },
          { id: 'resp_3', items: [message('msg_3', 'Follow-up answer')] },
        ];
        let continuedFrom: unknown;
        const { onRequest, requests } = captureRequests();
        const provider = streamFake(rounds.map(({ id, items }) => round(id, items)), [[], [], []], (req) => {
          onRequest(req);
          const { id, items } = rounds[requests.length - 1];
          stored.set(id, items);
          const previousId = requests.at(-1)!.previous_response_id;
          if (previousId) continuedFrom = stored.get(previousId);
        });

        const { text } = await runLoop(provider, { path: '/v1/responses', body: { store: true } });
        const completed = expectWellFormedSse(text).payloads.at(-1) as unknown as { response: { id: string } };
        await runLoop(provider, { path: '/v1/responses', body: { store: true, previous_response_id: completed.response.id } });

        expect(continuedFrom).toEqual([second]);
      });

      it.each([
        { name: 'that finish in reverse order', firstRoundEnds: [1, 0] },
        { name: 'when one is still open at the tool call', firstRoundEnds: [1] },
      ])('lists items by their streamed index $name', async ({ firstRoundEnds }) => {
        const items = [first, message('msg_1b', 'One moment.')];
        const firstRound = [
          { type: 'response.created', response: { id: 'resp_1', output: [] } },
          ...items.map((item, output_index) => ({ type: 'response.output_item.added', output_index, item })),
          ...firstRoundEnds.map(output_index => ({ type: 'response.output_item.done', output_index, item: items[output_index] })),
          { type: 'response.output_item.added', output_index: 2, item: call },
          { type: 'response.output_item.done', output_index: 2, item: call },
          { type: 'response.completed', response: { id: 'resp_1', output: [...items, call] } },
        ].map(event => sse(event)).join('');

        const { text } = await runLoop(streamFake([firstRound, round('resp_2', [second])], [[], []]), { path: '/v1/responses' });

        const payloads = expectWellFormedSse(text).payloads as unknown as Array<{
          type: string; output_index: number; item: unknown; response: { output: unknown[] };
        }>;
        const { output } = payloads.at(-1)!.response;
        expect(output).toEqual([...items, second]);
        for (const { type, output_index, item } of payloads) {
          if (type === 'response.output_item.done') expect(output[output_index]).toEqual(item);
        }
      });
    });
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
