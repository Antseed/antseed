import { describe, it, expect } from 'vitest';
import type {
  Provider,
  SerializedHttpRequest,
  SerializedHttpResponse,
  ProviderStreamCallbacks,
} from '@antseed/node';
import { createStreamingAdapter } from '../../api-adapter/src/index.js';
import { runAgentLoop, runAgentLoopStream } from './agent-loop.js';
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
  const requests: Array<{
    messages: Array<{ content: unknown[] }>; input: unknown[]; store?: boolean; tools?: unknown[]; tool_choice?: unknown;
  }> = [];
  const onRequest = (req: SerializedHttpRequest): void => {
    requests.push(JSON.parse(decoder.decode(req.body)));
  };
  return { requests, onRequest };
}

const PROTOCOLS = {
  '/v1/chat/completions': 'openai-chat-completions',
  '/v1/messages': 'anthropic-messages',
  '/v1/responses': 'openai-responses',
} as const;

/** Read a forwarded stream through the adapter of a buyer who speaks another protocol. */
function readThroughAdapter(text: string, path: string) {
  const from = PROTOCOLS[path as keyof typeof PROTOCOLS];
  const to = from === 'anthropic-messages' ? 'openai-chat-completions' : 'anthropic-messages';
  const adapter = createStreamingAdapter({ from, to })!;
  const adapted = adapter.adaptChunk({ requestId: 'req-1', data: encoder.encode(text), done: true })
    .map(chunk => decoder.decode(chunk.data)).join('');
  const { payloads } = expectWellFormedSse<Partial<BlockEvent & ChatChunk>>(adapted);
  const answer = payloads.map(({ delta, choices }) => delta?.text ?? choices?.[0]?.delta.content ?? '').join('');
  return { answer, outcome: adapter.outcome() };
}

const KNOWLEDGE_CALL = { type: 'tool_use', id: 'toolu_1', name: 'antseed_load_knowledge' };
const KNOWLEDGE_INPUT = { name: 'linkedin-posting' };

function knowledgeCallSse(index: number, args = JSON.stringify(KNOWLEDGE_INPUT)): string[] {
  return [
    sse({ type: 'content_block_start', index, content_block: { ...KNOWLEDGE_CALL, input: {} } }),
    sse({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: args } }),
    sse({ type: 'content_block_stop', index }),
  ];
}

const ITER1_PREFIX = [
  sse({ type: 'message_start', message: { id: 'msg_1', model: 'claude' } }),
  sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello buyer' } }),
  sse({ type: 'content_block_stop', index: 0 }),
];

// Iteration 1: buyer text block, then an internal antseed_* tool call block.
const ITER1_SSE = [
  ...ITER1_PREFIX,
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
  let opening = '';
  return {
    callbacks: {
      onResponseStart: ({ body }) => { opening += decoder.decode(body); },
      onResponseChunk: (chunk: { data: Uint8Array; done: boolean }) => {
        if (chunk.done) doneCount++;
        chunks.push(chunk.data);
      },
    } as ProviderStreamCallbacks,
    text: () => chunks.map(c => decoder.decode(c)).join(''),
    payloads: () => chunks.filter(c => c.length > 0).map(c => decoder.decode(c)),
    doneCount: () => doneCount,
    opening: () => opening,
  };
}

interface BlockEvent {
  type: string;
  index: number;
  content_block: { type: string; text?: string };
  delta: { type: string; text?: string };
}

interface ChatChunk {
  choices: { delta: { content?: string | null; tool_calls?: unknown[] }; finish_reason: string | null }[];
}

/**
 * Every non-empty line of a forwarded SSE stream must be a complete SSE line.
 * Returns the events and their parsed payloads, without the [DONE] marker.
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
    if (dataLines.length === 0 || dataLines[0] === 'data: [DONE]') continue;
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

/** Check a Responses stream as a client reads it: text only goes to an open part of an open item, and all of them close. */
function expectAnnouncedItems(payloads: { type: string; output_index?: number; content_index?: number }[]): void {
  const open = new Set<string>();
  for (const { type, output_index, content_index } of payloads) {
    const [, kind, step] = type.split('.');
    if (output_index === undefined || !step) continue;
    const item = `${output_index}`;
    const key = kind === 'output_item' ? item : `${item}/${content_index}`;
    if (kind !== 'output_item') expect(open, `${type} for an item that was not announced`).toContain(item);
    if (step === 'added') open.add(key);
    else if (content_index !== undefined || kind === 'output_item') expect(open, `${type} for ${key}`).toContain(key);
    if (step === 'done' && (kind === 'output_item' || kind === 'content_part')) open.delete(key);
  }
  expect([...open]).toEqual([]);
}

async function runLoop(
  inner: Provider,
  { maxIterations, path, body, tools = [knowledgeTool(KNOWLEDGE)] }: {
    maxIterations?: number; path?: string; body?: Record<string, unknown>; tools?: AntAgentTool[];
  } = {},
): Promise<{ text: string; payloads: string[]; doneCount: number; opening: string; returned: string }> {
  const buyer = collectBuyerStream();
  const response = await runAgentLoopStream(
    inner,
    makeReq(path, body),
    () => ({ definition: AGENT, tools }),
    buyer.callbacks,
    { maxIterations },
  );
  return {
    text: buyer.text(), payloads: buyer.payloads(), doneCount: buyer.doneCount(), opening: buyer.opening(),
    returned: decoder.decode(response.body),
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
    const buyerTool = { type: 'function', name: 'get_weather', parameters: {}, strict: true };
    const tools = [buyerTool, { type: 'function', name: 'antseed_load_knowledge', description: 'Private catalog', parameters: {} }];
    const answer = { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Final answer' }] };
    const call = {
      type: 'function_call', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: JSON.stringify(KNOWLEDGE_INPUT),
    };
    const place = { item_id: 'msg_1', output_index: 0, content_index: 0 };
    /** An answer whose envelopes hold what upstream echoes of the request. */
    const streamAnswer = (echo: object) => [
      sse({ type: 'response.created', response: { id: 'resp_1', output: [], ...echo } }),
      sse({ type: 'response.in_progress', response: { id: 'resp_1', output: [], ...echo } }),
      sse({ type: 'response.output_item.added', output_index: 0, item: { ...answer, content: [] } }),
      sse({ type: 'response.content_part.added', ...place, part: { type: 'output_text', text: '' } }),
      sse({ type: 'response.output_text.delta', ...place, delta: 'Final answer' }),
      sse({ type: 'response.output_text.done', ...place, text: 'Final answer' }),
      sse({ type: 'response.content_part.done', ...place, part: answer.content[0] }),
      sse({ type: 'response.output_item.done', output_index: 0, item: answer }),
      sse({ type: 'response.completed', response: { id: 'resp_1', output: [answer], ...echo } }),
    ].join('');
    const answerStream = streamAnswer({ tools });

    it.each([
      { name: 'the buyer sent none', body: {}, instructions: null, tool_choice: 'auto' },
      {
        name: 'the buyer sent their own', body: { instructions: 'Be brief.', tool_choice: 'required' },
        instructions: 'Be brief.', tool_choice: 'required',
      },
    ])('takes the agent\'s prompt and tools out of the echoed request when $name', async ({ body, instructions, tool_choice }) => {
      const echo = { instructions: `${AGENT.persona} Be brief.`, tools, tool_choice: 'none' };
      const own = { instructions, tools: [buyerTool], tool_choice };
      const options = { path: '/v1/responses', body };

      const streamed = await runLoop(streamFake([streamAnswer(echo)], [[]]), options);
      expect(streamed.text).toBe(streamAnswer(own));
      expect(streamed.returned).toBe(streamAnswer(own));

      const whole = encoder.encode(JSON.stringify({ id: 'resp_1', output: [answer], ...echo }));
      const provider: Provider = {
        ...streamFake([], []),
        handleRequest: async ({ requestId }) => ({ requestId, statusCode: 200, headers: {}, body: whole }),
      };
      const buffered = await runAgentLoop(
        provider, makeReq(options.path, body), () => ({ definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] }),
      );
      expect(JSON.parse(decoder.decode(buffered.body))).toEqual({ id: 'resp_1', output: [answer], ...own });
    });

    it('forwards an answer that echoes nothing of the agent\'s as it came', async () => {
      const stream = streamAnswer({ instructions: null, tools: [buyerTool] });

      const { text, doneCount } = await runLoop(streamFake([stream], [[]]), { path: '/v1/responses' });

      expect(text).toBe(stream);
      expect(doneCount).toBe(1);
    });

    it.each([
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
      const itemEvents = (item: { id?: string; content?: { type: string; text: string }[] }, output_index: number) => {
        const place = { item_id: item.id, output_index, content_index: 0 };
        return [
          { type: 'response.output_item.added', output_index, item: { ...item, status: 'in_progress', ...(item.content && { content: [] }) } },
          ...(item.content ?? []).flatMap(part => [
            { type: 'response.content_part.added', ...place, part: { ...part, text: '' } },
            { type: 'response.output_text.delta', ...place, delta: part.text },
            { type: 'response.output_text.done', ...place, text: part.text },
            { type: 'response.content_part.done', ...place, part },
          ]),
          { type: 'response.output_item.done', output_index, item },
        ];
      };

      /** One upstream response. Like the API, it numbers its events and items from zero. */
      const round = (id: string, items: Parameters<typeof itemEvents>[0][], { output = items, store }: { output?: unknown[]; store?: boolean } = {}): string =>
        events([
          { type: 'response.created', response: { id, store, output: [] } },
          { type: 'response.in_progress', response: { id, store, output: [] } },
          ...items.flatMap(itemEvents),
          { type: 'response.completed', response: { id, store, output } },
        ].map((event, sequence_number) => ({ ...event, sequence_number })));

      const runResponses = async (streams: string[], { maxIterations, body = { store: false } }: { maxIterations?: number; body?: Record<string, unknown> } = {}) => {
        const { requests, onRequest } = captureRequests();
        const provider = streamFake(streams, streams.map(() => []), onRequest);
        const { text, doneCount } = await runLoop(provider, { path: '/v1/responses', maxIterations, body });
        const { payloads } = expectWellFormedSse<ResponsesEvent>(text);
        expectAnnouncedItems(payloads);
        return { text, payloads, final: payloads.at(-1)!, doneCount, requests };
      };

      const joinItems = (...items: Parameters<typeof itemEvents>[0][]) => [
        { type: 'response.created', response: { id: 'resp_1', output: [] } },
        { type: 'response.in_progress', response: { id: 'resp_1', output: [] } },
        ...items.flatMap(itemEvents),
        { type: 'response.completed', response: { id: 'resp_1', output: items } },
      ];
      const joined = joinItems(first, second);
      const reasoning = { type: 'reasoning', id: 'rs_1', summary: [] };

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

      it.each([
        { name: 'only the whole response holds', events: [] },
        { name: 'was only announced', events: [{ type: 'response.output_item.added', output_index: 0, item: { ...first, status: 'in_progress', content: [] } }] },
        { name: 'came without its text events', events: [itemEvents(first, 0)[0], itemEvents(first, 0).at(-1)!] },
        { name: 'came whole', events: itemEvents(first, 0) },
        {
          name: 'came without an index',
          events: [...itemEvents({ ...call, id: 'fc_1' }, 0), ...itemEvents(first, 1)].map(({ output_index: _index, ...event }) => event),
          output: [{ ...call, id: 'fc_1' }, first],
        },
        {
          name: 'follows an item that only the whole response holds', events: itemEvents(first, 0),
          output: [reasoning, first, call], visible: [first, reasoning],
        },
        { name: 'was only announced and follows an internal call', events: [itemEvents(first, 0)[0]], output: [call, first] },
        { name: 'has another ID in the whole response', events: itemEvents(first, 0), output: [{ ...first, id: 'msg_1b' }, call] },
      ])('streams a first-round message once when it $name', async ({ events: streamed, output = [first, call], visible = [first] }) => {
        const firstRound = events([
          { type: 'response.created', response: { id: 'resp_1', output: [] } },
          { type: 'response.in_progress', response: { id: 'resp_1', output: [] } },
          ...streamed,
          { type: 'response.completed', response: { id: 'resp_1', output } },
        ]);

        const { text, payloads } = await runResponses([firstRound, events([
          { type: 'response.created', response: { id: 'resp_2', output: [] } },
          ...itemEvents(second, 0),
          { type: 'response.completed', response: { id: 'resp_2', output: [second] } },
        ])]);

        expect(payloads).toEqual(joinItems(...visible, second));
        expect(readThroughAdapter(text, '/v1/responses')).toEqual({ answer: 'Let me check.Final answer', outcome: 'completed' });
      });

      it.each([
        { name: 'in a round that goes on', rounds: 2, late: [] },
        { name: 'in the only round', rounds: 1, late: [] },
        { name: 'and announced after it', rounds: 1, late: itemEvents(first, 0).slice(0, 2) },
      ])('announces an item once when upstream sent its text first $name', async ({ rounds, late }) => {
        const place = { item_id: first.id, output_index: 0, content_index: 0 };
        const output = rounds === 2 ? [first, call] : [first];
        const early = events([
          { type: 'response.created', response: { id: 'resp_1', output: [] } },
          { type: 'response.output_text.delta', ...place, delta: 'Let me ' },
          ...late,
          { type: 'response.output_text.delta', ...place, delta: 'check.' },
          { type: 'response.completed', response: { id: 'resp_1', output } },
        ]);

        const { payloads } = await runResponses([early, round('resp_2', [second])].slice(0, rounds));

        const part = { type: 'output_text', text: '' };
        expect(payloads.slice(1, 8)).toEqual([
          { type: 'response.output_item.added', output_index: 0, item: { ...first, status: 'in_progress', content: [] } },
          { type: 'response.content_part.added', ...place, part },
          { type: 'response.output_text.delta', ...place, delta: 'Let me ' },
          { type: 'response.output_text.delta', ...place, delta: 'check.' },
          ...itemEvents(first, 0).slice(-3),
        ]);
      });

      it.each([
        { name: 'only the message', output: [first] },
        { name: 'the message under another ID', output: [{ ...first, id: 'msg_1b' }] },
      ])('runs a finished internal call when the whole response lists $name', async ({ output }) => {
        const { payloads, requests } = await runResponses([
          round('resp_1', [first, { ...call, id: 'fc_1' }], { output }), round('resp_2', [second]),
        ]);

        expect(requests).toHaveLength(2);
        expect(requests[1].input).toEqual([
          { role: 'user', content: 'hi' },
          ...output,
          { ...call, id: 'fc_1' },
          expect.objectContaining({ type: 'function_call_output', call_id: call.call_id }),
        ]);
        expect(payloads.at(-1)!.response.output).toEqual([first, second]);
      });

      it('replays reasoning that upstream stored when the whole response lists no output', async () => {
        const { requests } = await runResponses(
          [round('resp_1', [reasoning, call], { output: [], store: true }), round('resp_2', [second])], { body: {} },
        );

        expect(requests[1].input).toEqual([
          { role: 'user', content: 'hi' },
          reasoning,
          call,
          expect.objectContaining({ type: 'function_call_output', call_id: call.call_id }),
        ]);
      });

      it.each([
        { name: 'under the same ID', item: first },
        { name: 'under another ID in the whole response', item: { ...first, id: 'msg_1b' } },
      ])('announces a message once when its index comes after its first text, $name', async ({ item }) => {
        const [added, part, delta, ...ending] = itemEvents(first, 0);
        const { payloads } = await runResponses([events([
          { type: 'response.created', response: { id: 'resp_1', output: [] } },
          { type: 'response.output_text.delta', item_id: first.id, content_index: 0, delta: 'Let me check.' },
          ...ending,
          ...itemEvents(call, 1),
          { type: 'response.completed', response: { id: 'resp_1', output: [item, call] } },
        ]), round('resp_2', [second])]);

        expect(payloads.slice(1, 7).map(({ type }) => type)).toEqual([added, part, delta, ...ending].map(({ type }) => type));
        expect(payloads.filter(({ type }) => type === 'response.output_item.done').map(event => event.item)).toEqual([first, second]);
      });

      it('goes on counting events when the last response comes flat', async () => {
        const { payloads } = await runResponses([round('resp_1', [first, call]), events([
          { type: 'response.created', id: 'resp_2', output: [] },
          ...itemEvents(second, 0),
          { type: 'response.completed', id: 'resp_2', output: [second] },
        ].map((event, sequence_number) => ({ ...event, sequence_number })))]);

        const sequence = payloads.map(event => event.sequence_number!);
        expect(sequence).toEqual([...new Set(sequence)].sort((a, b) => a - b));
      });

      it('ends with what the whole response adds to a streamed item', async () => {
        const encrypted = { ...reasoning, encrypted_content: 'opaque' };
        const { payloads, final } = await runResponses([
          round('resp_1', [reasoning, call], { output: [encrypted, call] }),
          round('resp_2', [{ ...reasoning, id: 'rs_2' }, second], { output: [{ ...encrypted, id: 'rs_2' }, second] }),
        ]);

        expect(final.response.output).toEqual([encrypted, { ...encrypted, id: 'rs_2' }, second]);
        expect(payloads.filter(event => event.type === 'response.output_item.done')).toHaveLength(3);
      });

      it('delivers a buyer call that takes the place of an unfinished internal one', async () => {
        const { text, payloads, final } = await runResponses([events([
          { type: 'response.created', response: { id: 'resp_1', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item: { ...call, id: 'fc_1', arguments: '' } },
          { type: 'response.completed', response: { id: 'resp_1', output: [{ ...buyerCall, id: 'fc_2' }] } },
        ])]);

        expect(text).not.toContain('antseed_');
        expect(payloads.slice(1, -1)).toEqual(itemEvents({ ...buyerCall, id: 'fc_2' }, 0));
        expect(final.response.output).toEqual([{ ...buyerCall, id: 'fc_2' }]);
      });

      it('sends a call that upstream announced too late only once it knows whose it is', async () => {
        const items = [{ ...call, id: 'fc_1' }, { ...buyerCall, id: 'fc_2' }];
        const { text, payloads } = await runResponses([events([
          { type: 'response.created', response: { id: 'resp_1', output: [] } },
          ...items.map((item, output_index) => (
            { type: 'response.function_call_arguments.delta', item_id: item.id, output_index, delta: item.arguments })),
          { type: 'response.completed', response: { id: 'resp_1', output: items } },
        ])]);

        expect(text).not.toContain('linkedin');
        expect(payloads.slice(1, -1)).toEqual(itemEvents(items[1], 0));
      });

      it.each([
        { name: 'an item of another type', item: reasoning },
        { name: 'another message', item: message('msg_1b', 'One moment.') },
      ])('keeps $name that takes the place of a streamed one missing from the whole response', async ({ item }) => {
        const { payloads, final } = await runResponses([events([
          { type: 'response.created', response: { id: 'resp_1', output: [] } },
          ...itemEvents(first, 0),
          ...itemEvents(call, 1),
          { type: 'response.completed', response: { id: 'resp_1', output: [item, call] } },
        ]), round('resp_2', [second])]);

        expect(payloads.filter(event => event.type === 'response.output_item.done').map(event => event.item)).toEqual([first, item, second]);
        expect(final.response.output).toEqual([first, item, second]);
      });

      it.each([
        { name: 'only the end of its content part', kept: ['output_item.added', 'content_part.added', 'content_part.done', 'output_item.done'] },
        { name: 'only the end of its text', kept: ['output_item.added', 'output_text.done', 'output_item.done'] },
      ])('sends the text of a message in order when upstream sent it in $name', async ({ kept }) => {
        const { payloads } = await runResponses([events([
          { type: 'response.created', response: { id: 'resp_1', output: [] } },
          ...itemEvents(first, 0).filter(({ type }) => kept.includes(type.replace('response.', ''))),
          { type: 'response.completed', response: { id: 'resp_1', output: [first] } },
        ])]);

        expect(payloads.slice(1, -1)).toEqual(itemEvents(first, 0));
      });

      it('streams a message that only the whole response of the last round holds', async () => {
        const { payloads, text } = await runResponses([
          round('resp_1', [first, call]),
          events([{ type: 'response.completed', response: { id: 'resp_2', output: [second] } }]),
        ]);

        expect(payloads).toEqual(joined.map((event, sequence_number) => expect.objectContaining(
          'response' in event ? { type: event.type, sequence_number } : { ...event, sequence_number },
        )));
        expect(readThroughAdapter(text, '/v1/responses')).toEqual({ answer: 'Let me check.Final answer', outcome: 'completed' });
      });

      it.each([
        { name: 'ends a stored response with the ID that holds the answer', store: true, echoed: undefined, finalId: 'resp_2' },
        { name: 'goes by the store setting that upstream reports', store: undefined, echoed: true, finalId: 'resp_2' },
        { name: 'keeps one ID when upstream reports that nothing is stored', store: true, echoed: false, finalId: 'resp_1' },
        { name: 'ends with the ID that holds the answer when nobody says whether it is stored', store: undefined, echoed: undefined, finalId: 'resp_2' },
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
        { name: 'comes after the internal one', stream: round('resp_1', [call, buyerCall]) },
        { name: 'comes before the internal one', stream: round('resp_1', [buyerCall, call]) },
        {
          name: 'arrives only in the whole response',
          stream: events([
            { type: 'response.created', response: { id: 'resp_1', output: [] } },
            { type: 'response.completed', response: { id: 'resp_1', output: [call, buyerCall] } },
          ]),
        },
      ])('delivers a buyer tool call that $name', async ({ stream }) => {
        const { text, payloads, final, requests, doneCount } = await runResponses([stream]);

        expect(requests).toHaveLength(1);
        expect(text).not.toContain('antseed_');
        expect(payloads.filter(event => event.item)).toEqual(itemEvents(buyerCall, 0).map(event => expect.objectContaining(event)));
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

      expect(text).toBe([
        sse({ type: 'response.output_item.added', output_index: 0, item: { ...buyers, status: 'in_progress' } }),
        sse({ type: 'response.output_item.done', output_index: 0, item: buyers }),
        sse(wrap({ id: 'resp_1', output: [buyers] })),
      ].join(''));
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

      expect(expectWellFormedSse<ChatChunk>(text).payloads.map(({ choices: [{ delta, finish_reason }] }) => ({ delta, finish_reason }))).toEqual([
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
      { name: 'has empty arguments', deltas: [start('internal_1', 'antseed_load_knowledge', 0)], result: 'Knowledge module "" not found.' },
      {
        name: 'comes without an index',
        deltas: [start('internal_1', 'antseed_load_knowledge'), { function: { arguments: '{"name":"linkedin-posting"}' } }],
        result: KNOWLEDGE[0].content,
      },
      {
        name: 'repeats its ID in every piece',
        deltas: [
          start('internal_1', 'antseed_load_knowledge', 0),
          ...['{"name":', '"linkedin-posting"}'].map(args => ({ index: 0, id: 'internal_1', function: { arguments: args } })),
        ],
        result: KNOWLEDGE[0].content,
      },
    ])('runs an internal call that $name', async ({ deltas, result }) => {
      const first = [...deltas.map(call => chatCompletionChunk({ tool_calls: [call] })), chatCompletionChunk({}, 'tool_calls'), CHAT_DONE].join('');
      const { requests, onRequest } = captureRequests();

      const { text, doneCount } = await runLoop(streamFake([first, answer], [[], []], onRequest), { path });

      expect(requests).toHaveLength(2);
      expect(requests[1].messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'internal_1', content: result });
      expect(text).toBe(answer);
      expect(doneCount).toBe(1);
    });

    it('goes on for the choice with only an internal call and keeps the one with a buyer call too', async () => {
      const chunk = (...choices: object[]) => `data: ${JSON.stringify({ id: 'c1', choices })}\n\n`;
      const choice = (index: number, delta: object, finish_reason: string | null = null) => ({ index, delta, finish_reason });
      const internalCall = start('internal_1', 'antseed_load_knowledge', 0);
      const buyerCall = start('buyer_1', 'get_time', 1);
      const stream = [
        chunk(choice(0, { tool_calls: [internalCall] }), choice(1, { content: 'It is ' })),
        chunk(choice(0, { content: 'Hello' }), choice(1, { tool_calls: [{ ...internalCall, id: 'internal_2' }, buyerCall] })),
        chunk(choice(0, {}, 'tool_calls'), choice(1, {}, 'tool_calls')),
        CHAT_DONE,
      ].join('');
      const second = [
        chunk(choice(0, { content: ', done' }), choice(1, { content: 'Again' })),
        chunk(choice(0, {}, 'stop'), choice(1, {}, 'stop')),
        CHAT_DONE,
      ].join('');
      const { requests, onRequest } = captureRequests();

      const { text, doneCount } = await runLoop(streamFake([stream, second], [[], []], onRequest), { path, body: { n: 2 } });

      expect(requests).toHaveLength(2);
      expect(text).toBe([
        chunk(choice(1, { content: 'It is ' })),
        chunk(choice(0, { content: 'Hello' }), choice(1, { tool_calls: [{ ...buyerCall, index: 0 }] })),
        chunk(choice(1, {}, 'tool_calls')),
        chunk(choice(0, { content: ', done' })),
        chunk(choice(0, {}, 'stop')),
        CHAT_DONE,
      ].join(''));
      expect(doneCount).toBe(1);
    });

    describe('when only one of two choices calls an internal tool', () => {
      const chunk = (...choices: object[]) => `data: ${JSON.stringify({ id: 'c1', choices })}\n\n`;
      const internalCalls = [start('internal_1', 'antseed_load_knowledge', 0)];
      const whole = (contents: (string | null)[]) => ({
        id: 'c1',
        choices: contents.map((content, index) => (content === null
          ? { index, message: { role: 'assistant', content, tool_calls: internalCalls }, finish_reason: 'tool_calls' }
          : { index, message: { role: 'assistant', content }, finish_reason: 'stop' })),
      });

      it.each([
        { caller: 0, contents: [null, 'Kept'], expected: ['New 0', 'Kept'] },
        { caller: 1, contents: ['Kept', null], expected: ['Kept', 'New 1'] },
      ])('answers both once in a stream when choice $caller does', async ({ caller, contents, expected }) => {
        const first = contents.flatMap((content, index) => [
          chunk({ index, delta: content === null ? { tool_calls: internalCalls } : { content }, finish_reason: null }),
          chunk({ index, delta: {}, finish_reason: content === null ? 'tool_calls' : 'stop' }),
        ]).join('') + CHAT_DONE;
        const second = chunk(...[0, 1].map(index => ({ index, delta: { content: `New ${index}` }, finish_reason: 'stop' }))) + CHAT_DONE;
        const { requests, onRequest } = captureRequests();

        const { text } = await runLoop(streamFake([first, second], [[], []], onRequest), { path, body: { n: 2 } });

        expect(requests).toHaveLength(2);
        expect(requests[1].messages.at(-2)).toMatchObject({ role: 'assistant', tool_calls: [{ id: 'internal_1' }] });
        const seen = expectWellFormedSse<ChatChunk>(text).payloads.flatMap(({ choices }) => choices as (ChatChunk['choices'][number] & { index: number })[]);
        for (const [index, content] of expected.entries()) {
          const own = seen.filter(choice => choice.index === index);
          expect(own.map(({ delta }) => delta.content ?? '').join('')).toBe(content);
          expect(own.map(choice => choice.finish_reason).filter(Boolean)).toEqual(['stop']);
        }
      });

      it.each([
        { way: 'the buffered loop', maxIterations: 5, stream: false },
        { way: 'the buffered loop at its round limit', maxIterations: 1, stream: false },
        { way: 'the streaming loop', maxIterations: 5, stream: true },
        { way: 'the streaming loop at its round limit', maxIterations: 1, stream: true },
      ])('answers both once in the plain body of $way', async ({ maxIterations, stream }) => {
        const bodies = [whole([null, 'Kept']), whole(['New 0', 'New 1'])];
        const answerNext = async (): Promise<SerializedHttpResponse> => ({
          requestId: 'req-1', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(bodies.shift())),
        });
        const inner: Provider = { ...fakeStreamProvider('fake', () => ''), handleRequest: answerNext, handleRequestStream: answerNext };
        const resolve = () => ({ definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] });
        const req = makeReq(path, { n: 2 });

        const response = stream
          ? await runAgentLoopStream(inner, req, resolve, collectBuyerStream().callbacks, { maxIterations })
          : await runAgentLoop(inner, req, resolve, { maxIterations });

        expect(bodies).toEqual([]);
        expect(JSON.parse(decoder.decode(response.body))).toEqual(whole(['New 0', 'Kept']));
      });
    });

    it('goes on from the first choice when every choice holds only internal calls', async () => {
      const chunk = (...choices: object[]) => `data: ${JSON.stringify({ id: 'c1', choices })}\n\n`;
      const choice = (index: number, delta: object, finish_reason: string | null = null) => ({ index, delta, finish_reason });
      const call = (id: string) => ({ tool_calls: [start(id, 'antseed_load_knowledge', 0)] });
      const first = [
        chunk(choice(0, call('internal_1'))),
        chunk(choice(0, {}, 'tool_calls')),
        // Upstream may finish one choice before it goes on with the next.
        chunk(choice(1, { reasoning_content: 'Second thoughts' })),
        chunk(choice(1, call('internal_2'))),
        chunk(choice(1, {}, 'tool_calls')),
        CHAT_DONE,
      ].join('');
      const second = [chunk(choice(0, { content: 'One' }, 'stop')), chunk(choice(1, { content: 'Two' }, 'stop')), CHAT_DONE].join('');
      const { requests, onRequest } = captureRequests();

      const { text, doneCount } = await runLoop(streamFake([first, second], [[], []], onRequest), { path, body: { n: 2 } });

      expect(requests).toHaveLength(2);
      expect(requests[1].messages.slice(-2)).toMatchObject([
        { role: 'assistant', tool_calls: [{ id: 'internal_1' }] },
        { role: 'tool', tool_call_id: 'internal_1' },
      ]);
      expect(text).toBe(chunk(choice(1, { reasoning_content: 'Second thoughts' })) + second);
      expect(doneCount).toBe(1);
    });

    it.each(['a stream', 'a plain body'])('keeps the reasoning that comes with the end of a tool round in %s', async (kind) => {
      const message = {
        role: 'assistant', content: null, refusal: null, reasoning_content: 'I should look that up',
        tool_calls: [start('internal_1', 'antseed_load_knowledge', 0)],
      };
      const first = kind === 'a stream'
        ? chatCompletionChunk(message, 'tool_calls') + CHAT_DONE
        : JSON.stringify({ id: 'c1', choices: [{ index: 0, message, finish_reason: 'tool_calls' }] });

      const { text } = await runLoop(streamFake([first, answer], [[], []]), { path });

      const { payloads } = expectWellFormedSse<ChatChunk>(text);
      expect(payloads.map(({ choices: [{ delta, finish_reason }] }) => ({ delta, finish_reason }))).toEqual([
        { delta: { role: 'assistant', content: null, refusal: null, reasoning_content: 'I should look that up' }, finish_reason: null },
        { delta: { content: 'Final answer' }, finish_reason: null },
        { delta: {}, finish_reason: 'stop' },
      ]);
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

  describe('when the provider answers with one plain JSON body in an SSE stream', () => {
    const internal = { ...KNOWLEDGE_CALL, input: KNOWLEDGE_INPUT };
    const buyers = { type: 'tool_use', id: 'buyer_1', name: 'get_weather', input: { city: 'Pune' } };

    it('hides an internal tool call and goes on', async () => {
      const body = JSON.stringify({ id: 'msg_1', content: [internal], stop_reason: 'tool_use' });

      const { text, doneCount } = await runLoop(streamFake([body, ITER2_SSE], [[20], []]));

      const { payloads } = expectWellFormedSse(text);
      expect(payloads.map(({ type }) => type)).toEqual(expectWellFormedSse(ITER2_SSE).payloads.map(({ type }) => type));
      expect(assembleBlocks(payloads)).toEqual([{ type: 'text', text: 'Final answer' }]);
      expect(doneCount).toBe(1);
    });

    it('streams the buyer\'s part of a mixed round', async () => {
      const usage = { input_tokens: 5, output_tokens: 7 };
      const thinking = { type: 'thinking', thinking: 'Plan', signature: 'sig' };
      const body = { id: 'msg_1', content: [thinking, internal, buyers], stop_reason: 'tool_use', usage };

      const { text, doneCount } = await runLoop(streamFake([JSON.stringify(body)], [[]]));

      const block = (index: number, content_block: object, ...deltas: object[]) => [
        { type: 'content_block_start', index, content_block },
        ...deltas.map(delta => ({ type: 'content_block_delta', index, delta })),
        { type: 'content_block_stop', index },
      ];
      expect(expectWellFormedSse(text).payloads).toEqual([
        { type: 'message_start', message: { id: 'msg_1', content: [], stop_reason: null, stop_sequence: null, usage } },
        ...block(0, { type: 'thinking', thinking: '', signature: '' },
          { type: 'thinking_delta', thinking: 'Plan' }, { type: 'signature_delta', signature: 'sig' }),
        ...block(1, { ...buyers, input: {} }, { type: 'input_json_delta', partial_json: '{"city":"Pune"}' }),
        { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage },
        { type: 'message_stop' },
      ]);
      expect(doneCount).toBe(1);
    });
  });

  describe('when a later round answers with a plain body', () => {
    const args = JSON.stringify(KNOWLEDGE_INPUT);
    const message = (text: string) => ({ type: 'message', id: `msg_${text.length}`, role: 'assistant', content: [{ type: 'output_text', text }] });
    const responsesCall = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: args };
    const formats = [
      {
        path: '/v1/chat/completions',
        first: [
          chatCompletionChunk({ content: 'Hello buyer' }),
          chatCompletionChunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: args } }] }),
          chatCompletionChunk({}, 'tool_calls'),
          CHAT_DONE,
        ].join(''),
        answer: { id: 'c2', choices: [{ index: 0, message: { role: 'assistant', content: 'Final answer' }, finish_reason: 'stop' }] },
      },
      { path: '/v1/messages', first: ITER1_SSE, answer: { id: 'msg_2', content: [{ type: 'text', text: 'Final answer' }], stop_reason: 'end_turn' } },
      {
        path: '/v1/responses',
        first: [
          sse({ type: 'response.created', response: { id: 'resp_1', output: [] } }),
          sse({ type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_11', delta: 'Hello buyer' }),
          sse({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [message('Hello buyer'), responsesCall] } }),
        ].join(''),
        answer: { id: 'resp_2', status: 'completed', output: [message('Final answer')] },
      },
    ];
    const rateLimit = JSON.stringify({ error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'Limit reached for organization org-seller' } });

    /** Stream the first round, then answer with a plain body in one of the ways that a provider can. */
    function plainAfterStream(first: string, body: string, way: string): Provider {
      let calls = 0;
      const provider = streamFake([first, body], [[], []]);
      const plain = (req: SerializedHttpRequest) =>
        ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(body) });
      return {
        ...provider,
        handleRequest: async req => plain(req),
        handleRequestStream: async (req, callbacks) => {
          if (calls++ === 0 || way === 'in a chunk') return provider.handleRequestStream!(req, callbacks);
          if (way === 'after a failed stream') throw new Error('connection reset');
          return plain(req);
        },
      };
    }

    const cases = formats.flatMap(format =>
      ['without a callback', 'after a failed stream', 'in a chunk'].map(way => ({ ...format, way })));

    it.each(cases)('streams a $path answer that comes $way', async ({ path, first, answer, way }) => {
      const { text, doneCount } = await runLoop(plainAfterStream(first, JSON.stringify(answer), way), { path });

      const { payloads } = expectWellFormedSse(text);
      if (path === '/v1/responses') expectAnnouncedItems(payloads);
      expect(text).not.toContain('antseed_');
      expect(readThroughAdapter(text, path)).toEqual({ answer: 'Hello buyerFinal answer', outcome: 'completed' });
      expect(doneCount).toBe(1);
    });

    it.each([
      ...cases.map(format => ({ ...format, body: rateLimit, kind: 'JSON', code: 'rate_limit_exceeded' })),
      { ...cases[0], body: '<html>\n\n<h1>502 org-seller</h1>\n\n</html>', kind: 'HTML', code: 'api_error' },
      { ...cases[0], body: 'Error: 502 org-seller', kind: 'text', code: 'api_error' },
    ])('ends the stream with an error when a $kind error for $path comes $way', async ({ path, first, body, way, code }) => {
      const { text, doneCount } = await runLoop(plainAfterStream(first, body, way), { path });

      const { events } = expectWellFormedSse(text);
      expect(events.filter(event => event.startsWith('event: error\n'))).toEqual([events.at(-1)]);
      expect(events.at(-1)).toContain(code);
      expect(text).not.toContain('org-seller');
      expect(readThroughAdapter(text, path)).toEqual({ answer: 'Hello buyer', outcome: 'error' });
      expect(doneCount).toBe(1);
    });

    it('sends a text answer whole when the first stream fails before it opens', async () => {
      const response = { statusCode: 502, headers: { 'content-type': 'text/plain' }, body: encoder.encode('Bad gateway') };
      const provider: Provider = {
        ...streamFake([], []),
        handleRequestStream: async () => { throw new Error('connection reset'); },
        handleRequest: async ({ requestId }) => ({ requestId, ...response }),
      };
      const buyer = collectBuyerStream();
      const starts: SerializedHttpResponse[] = [];

      await runAgentLoopStream(provider, makeReq(), () => ({ definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] }), {
        ...buyer.callbacks, onResponseStart: (start) => { starts.push(start); },
      });

      // Without the streaming marker, a buyer reads nothing after the start.
      expect(starts).toEqual([expect.objectContaining(response)]);
      expect(buyer.text()).toBe('');
      expect(buyer.doneCount()).toBe(1);
    });

    it.each([
      { name: 'one piece', cut: 0 },
      { name: 'pieces cut at its blank lines', cut: 3 },
    ])('reads a JSON answer with blank lines that comes in $name', async ({ cut }) => {
      const { path, first, answer } = formats[1];
      const body = JSON.stringify(answer, null, 1).replace(/\n/g, '\n\n');

      const { text } = await runLoop(streamFake([first, body], [[], cut ? [cut, body.lastIndexOf('\n\n') + 2] : []]), { path });

      expect(readThroughAdapter(text, path)).toEqual({ answer: 'Hello buyerFinal answer', outcome: 'completed' });
    });

    it('does not take an unknown field in front of a stream for a plain body', async () => {
      const { text } = await runLoop(streamFake([ITER1_SSE, `<trace: 1\n\n${ITER2_SSE}`], [[], [11]]));

      expect(text).not.toContain('event: error');
      expect(readThroughAdapter(text, '/v1/messages')).toEqual({ answer: 'Hello buyerFinal answer', outcome: 'completed' });
    });

    it('does not answer again when a stream fails after it sent data', async () => {
      const cut = ITER2_SSE.indexOf('Final answer');
      const provider = streamFake([ITER1_SSE, ITER2_SSE.slice(0, cut)], [[], []]);
      let calls = 0;
      const failing: Provider = {
        ...provider,
        handleRequestStream: async (req, callbacks) => {
          const response = await provider.handleRequestStream!(req, callbacks);
          if (++calls === 2) throw new Error('connection reset');
          return response;
        },
      };

      await expect(runLoop(failing)).rejects.toThrow('connection reset');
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

    it.each([
      { name: 'after the round that opened the stream', bodies: [ITER1_SSE, message(internal, text), message(text)], texts: ['Hello buyer', 'Final answer', 'Final answer'] },
      { name: 'before it', bodies: [message(text, internal), ITER1_SSE, ITER2_SSE], texts: ['Final answer', 'Hello buyer', 'Final answer'] },
    ])('streams a plain round $name', async ({ bodies, texts }) => {
      const { text: streamed, doneCount } = await runLoop(plainProvider(bodies));

      const { payloads } = expectWellFormedSse(streamed);
      expect(payloads.filter(({ type }) => type === 'message_start')).toEqual([payloads[0]]);
      expect(assembleBlocks(payloads).map(block => block.text)).toEqual(texts);
      expect(streamed).not.toContain('antseed_');
      expect(doneCount).toBe(1);
    });

    it.each([
      { name: 'whole when no round streams', second: message(text), expected: JSON.stringify(message(text)), type: 'application/json' },
      { name: 'as a stream once a round streams', second: ITER2_SSE, expected: undefined, type: 'text/event-stream' },
    ])('answers $name after a round that was announced as JSON', async ({ second, expected, type }) => {
      const plain = plainProvider([message(internal), second]);
      const starts: SerializedHttpResponse[] = [];
      const announcing: Provider = {
        ...plain,
        handleRequestStream: async (req, callbacks) => {
          const response = await plain.handleRequestStream!(req, callbacks);
          if (response.headers['content-type'] === 'application/json') {
            callbacks.onResponseStart(response);
            callbacks.onResponseChunk({ requestId: req.requestId, data: response.body, done: true });
          }
          return response;
        },
      };
      const buyer = collectBuyerStream();

      await runAgentLoopStream(announcing, makeReq(), () => ({ definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] }), {
        ...buyer.callbacks, onResponseStart: (start) => { starts.push(start); },
      });

      expect(starts.map(({ headers }) => headers['content-type'])).toEqual([type]);
      if (expected) expect([decoder.decode(starts[0].body), buyer.text()]).toEqual([expected, '']);
      else expect(assembleBlocks(expectWellFormedSse(buyer.text()).payloads)).toEqual([text]);
      expect(buyer.doneCount()).toBe(1);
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
      ...ITER1_PREFIX,
      ...knowledgeCallSse(1, args),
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
      { path: '/v1/chat/completions', round: chatRound, ending: chatCompletionChunk({}, 'tool_calls'), cut: 'length', finished: 'tool_calls', withoutCalls: '"finish_reason":"stop"' },
      { path: '/v1/messages', round: anthropicRound, ending: sse({ type: 'content_block_stop', index: 1 }), cut: 'max_tokens', finished: 'tool_use', withoutCalls: '"stop_reason":"end_turn"' },
      { path: '/v1/responses', round: responsesRound, ending: 'event: response.completed', cut: 'incomplete', finished: 'completed', withoutCalls: '"status":"completed"' },
    ];

    /** Run the loop with a tool that counts its calls. */
    async function runCounted(streams: string[], path: string, maxIterations?: number, body?: Record<string, unknown>) {
      let toolCalls = 0;
      const tool: AntAgentTool = {
        name: 'load_knowledge', description: '', parameters: {}, execute: () => { toolCalls++; return 'tips'; },
      };
      const { requests, onRequest } = captureRequests();
      const result = await runLoop(streamFake(streams, streams.map(() => []), onRequest), { path, maxIterations, body, tools: [tool] });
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

    // The relay writes this event when it loses the upstream.
    const relayError = 'event: error\ndata: terminated\n\n';

    it.each(formats.flatMap(({ path, round, ending, finished }) => {
      const whole = round(JSON.stringify(KNOWLEDGE_INPUT), finished);
      const end = whole.indexOf(ending);
      return [
        { path, why: 'breaks off', stream: whole.slice(0, end) },
        { path, why: 'reports an error', stream: whole.slice(0, end) + relayError },
        { path, why: 'reports an error before its end', stream: whole.slice(0, end) + relayError + whole.slice(end) },
      ];
    }).concat({
      path: '/v1/responses', why: 'only announces the call',
      stream: responsesRound(JSON.stringify(KNOWLEDGE_INPUT), 'completed').replaceAll('output_item.done', 'output_item.added').split('event: response.completed')[0],
    }, {
      path: '/v1/responses', why: 'finishes with an empty output but leaves the call open',
      stream: responsesRound(JSON.stringify(KNOWLEDGE_INPUT), 'completed').replaceAll('output_item.done', 'output_item.added').split('event: response.completed')[0]
        + sse({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [] } }),
    }, {
      path: '/v1/responses', why: 'finishes without a buyer call that it announced',
      stream: responsesRound(JSON.stringify(KNOWLEDGE_INPUT), 'completed').replace('event: response.completed', () => sse({
        type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', call_id: 'buyer_1', name: 'get_weather', arguments: '' },
      }) + 'event: response.completed'),
    }, {
      path: '/v1/messages', why: 'finishes but leaves the call open',
      stream: anthropicRound(JSON.stringify(KNOWLEDGE_INPUT), 'tool_use').replace(sse({ type: 'content_block_stop', index: 1 }), ''),
    }))('does not run a whole call when the $path stream $why', async ({ path, stream }) => {
      const { text, returned, doneCount, toolCalls, requestCount } = await runCounted([stream, stream], path);

      expect(toolCalls).toBe(0);
      expect(requestCount).toBe(1);
      for (const seen of [text, returned]) {
        expect(seen).toContain('Hello buyer');
        expect(seen).not.toContain('antseed_');
        expect(seen).not.toContain('linkedin');
      }
      expect(text.includes(relayError)).toBe(stream.includes(relayError));
      expect(doneCount).toBe(1);
    });

    describe('with several Chat Completions choices', () => {
      const path = '/v1/chat/completions';
      const call = { index: 0, id: 'internal_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{}' } };
      const internal = chatCompletionChunk({ tool_calls: [call] }) + chatCompletionChunk({}, 'tool_calls');
      const other = internal.replaceAll('"index":0,"delta"', '"index":1,"delta"');
      const cut = other.slice(0, other.indexOf('\n\n') + 2);

      it.each([
        { when: 'before the second one starts', stream: internal + relayError },
        { when: 'before the second one finishes', stream: internal + cut + relayError },
      ])('passes on an error that comes $when', async ({ stream }) => {
        const { text, toolCalls, requestCount } = await runCounted([stream, ''], path, undefined, { n: 2 });

        expect([toolCalls, requestCount]).toEqual([0, 1]);
        expect(text).toContain(relayError);
      });

      it.each([
        { when: 'all of them finished', stream: internal + other + relayError },
        { when: 'upstream sent only one', stream: internal },
      ])('runs the call when $when', async ({ stream }) => {
        const { toolCalls, requestCount } = await runCounted([stream, ''], path, undefined, { n: 2 });

        expect([toolCalls, requestCount]).toEqual([1, 2]);
      });
    });

    it.each([
      { naming: 'IDs alone', name: (id: string) => ({ item: { id } }) },
      { naming: 'an index only once they are done', name: (id: string, index: number, isDone: boolean) => ({ item: { id }, ...(isDone && { output_index: index }) }) },
      { naming: 'neither', name: () => ({ item: {} }) },
    ])('runs the finished Responses calls that upstream names by $naming', async ({ name }) => {
      const calls = ['internal_1', 'internal_2'].map(call_id => ({ type: 'function_call', call_id, name: 'antseed_load_knowledge', arguments: '{}' }));
      const event = (type: string, item: (typeof calls)[number], index: number, isDone: boolean) => {
        const { item: identity, ...place } = name(`fc_${index}`, index, isDone);
        return sse({ type, ...place, item: { ...item, ...identity } });
      };
      const stream = [
        sse({ type: 'response.created', response: { id: 'resp_1', output: [] } }),
        ...calls.flatMap((item, index) => [
          event('response.output_item.added', item, index, false), event('response.output_item.done', item, index, true),
        ]),
        sse({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [] } }),
      ].join('');

      const { toolCalls, requestCount } = await runCounted([stream, ''], '/v1/responses');

      expect([toolCalls, requestCount]).toEqual([2, 2]);
    });

    it.each([
      { path: '/v1/chat/completions', end: '[DONE]', stream: chatRound('{}', 'tool_calls').replace(chatCompletionChunk({}, 'tool_calls'), '') },
      { path: '/v1/messages', end: 'its stop reason', stream: anthropicRound('{}', 'tool_use').replace(sse({ type: 'message_stop' }), '') },
      { path: '/v1/messages', end: 'message_stop', stream: anthropicRound('{}', 'tool_use').replace(sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }), '') },
    ])('runs the call of a $path stream that ends with only $end', async ({ path, stream }) => {
      const { toolCalls, requestCount } = await runCounted([stream, ''], path);

      expect(toolCalls).toBe(1);
      expect(requestCount).toBe(2);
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

    it.each(formats.flatMap(({ path, round, finished }) => [
      { path, stream: round('{}', finished), opening: 'whole', size: Infinity },
      { path, stream: round('{}', finished), opening: 'cut inside an event', size: 20 },
    ]))('filters $path events that open the stream like the rest when the opening is $opening', async ({ path, stream, size }) => {
      const inner = fakeStreamProvider('opens-with-events', () => '');
      inner.handleRequestStream = async ({ requestId }, callbacks) => {
        const bytes = encoder.encode(stream);
        const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' } };
        callbacks.onResponseStart({ ...start, body: bytes.slice(0, size) });
        callbacks.onResponseChunk({ requestId, data: bytes.slice(size), done: true });
        return { ...start, body: bytes };
      };

      const buyer = await runLoop(inner, { path, maxIterations: 1 });
      const inChunks = await runLoop(streamFake([stream, stream], [[], []]), { path, maxIterations: 1 });

      expect(buyer.opening).toBe('');
      expect(buyer.text).toBe(inChunks.text);
      expect(buyer.text).not.toContain('antseed_load_knowledge');
      expect(buyer.doneCount).toBe(1);
    });

    it.each(formats.flatMap(({ path, round, finished }) => {
      const functionTool = path === '/v1/chat/completions'
        ? { type: 'function', function: { name: 'get_weather', parameters: {} } } : { name: 'get_weather' };
      return [
        { path, stream: round('{}', finished), whose: 'the agent alone', tools: undefined },
        { path, stream: round('{}', finished), whose: 'the buyer too', tools: [functionTool] },
      ];
    }))('asks for the forced final $path answer without internal tools when $whose has some', async ({ path, stream, tools }) => {
      const { requests, onRequest } = captureRequests();

      await runLoop(streamFake([stream, stream], [[], []], onRequest), { path, maxIterations: 1, body: { tools } });

      expect(requests).toHaveLength(2);
      expect(requests[0].tool_choice).toBeUndefined();
      expect(JSON.stringify(requests[0].tools)).toContain('antseed_load_knowledge');
      if (tools) {
        expect(requests[1].tools).toEqual(tools);
        expect(requests[1].tool_choice).toBeUndefined();
      } else {
        expect(requests[1].tools).toEqual(requests[0].tools);
        expect(requests[1].tool_choice).toEqual(path === '/v1/messages' ? { type: 'none' } : 'none');
      }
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

  it.each([
    { place: 'before the known fields of the first event', stream: `x-trace: 1\n${ITER2_SSE}` },
    { place: 'and looks like markup, before the known fields of the first event', stream: `<trace>: 1\n${ITER2_SSE}` },
    { place: 'and looks like markup, in a first event of its own', stream: `<trace>: 1\n\n${ITER2_SSE}` },
    { place: 'in a first event of its own', stream: `x-trace: 1\n\n${ITER2_SSE}` },
    { place: 'at the start of an only event that breaks off', stream: 'x-trace: 1\nevent: message_start\ndata: {"type"' },
  ])('forwards the whole stream when an unknown field comes $place', async ({ stream }) => {
    const { text } = await runLoop(streamFake([stream], [[]]));

    expect(text).toBe(stream);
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
