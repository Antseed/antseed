import { describe, it, expect } from 'vitest';
import type {
  Provider,
  SerializedHttpRequest,
  SerializedHttpResponse,
  ProviderStreamCallbacks,
} from '@antseed/node';
import { runAgentLoopStream } from './agent-loop.js';
import { knowledgeTool, stripInternalToolCalls, type AntAgentTool, type RequestFormat } from './tools.js';
import { parseSSEResponse } from './sse-parser.js';
import type { AntAgentDefinition, KnowledgeModule } from './loader.js';

// ─── Helpers ─────────────────────────────────────────────────────

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function sse(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function makeReq(): SerializedHttpRequest {
  return {
    requestId: 'req-1',
    method: 'POST',
    path: '/v1/messages',
    headers: {},
    body: encoder.encode(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })),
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
function streamFake(streams: string[], splits: number[][]): Provider {
  let callIndex = 0;
  return fakeStreamProvider('fake', (req, callbacks) => {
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

// Iteration 1: buyer text block, then an internal antseed_* tool call block.
const ITER1_SSE = [
  sse('message_start', { type: 'message_start', message: { id: 'msg_1', model: 'claude' } }),
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello buyer' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
  sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'antseed_load_knowledge' } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"name": "linkedin-posting"}' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
  sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
  sse('message_stop', { type: 'message_stop' }),
].join('');

// Iteration 2 (final): plain text answer.
const ITER2_SSE = [
  sse('message_start', { type: 'message_start', message: { id: 'msg_2', model: 'claude' } }),
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Final answer' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
  sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
  sse('message_stop', { type: 'message_stop' }),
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

/** Every non-empty line of a forwarded SSE stream must be a complete SSE line. */
function expectWellFormedSse(text: string): string[] {
  const lines = text.split('\n').filter(l => l.length > 0);
  for (const line of lines) {
    expect(line.startsWith('event: ') || line.startsWith('data: ') || line.startsWith(':'),
      `malformed SSE line: ${JSON.stringify(line)}`).toBe(true);
  }
  const events = text.split('\n\n').filter(e => e.length > 0);
  for (const event of events) {
    const dataLine = event.split('\n').find(l => l.startsWith('data: '));
    if (!dataLine) continue;
    expect(() => JSON.parse(dataLine.slice(6)),
      `unparseable SSE event data: ${JSON.stringify(event)}`).not.toThrow();
  }
  return events;
}

async function runLoop(inner: Provider): Promise<{ text: string; payloads: string[]; doneCount: number }> {
  const buyer = collectBuyerStream();
  await runAgentLoopStream(
    inner,
    makeReq(),
    () => ({ definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] }),
    buyer.callbacks,
  );
  return { text: buyer.text(), payloads: buyer.payloads(), doneCount: buyer.doneCount() };
}

// ─── Tests ───────────────────────────────────────────────────────

describe('runAgentLoopStream — chunk-boundary handling', () => {
  it('forwards well-formed events when chunks align with events (no splits)', async () => {
    const { text, doneCount } = await runLoop(streamFake([ITER1_SSE, ITER2_SSE], [[], []]));

    const events = expectWellFormedSse(text);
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

    const events = expectWellFormedSse(text);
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
    const events = expectWellFormedSse(text.replace(/\r/g, '\n'));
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
    const events = expectWellFormedSse(text.replace(/\r\n/g, '\n'));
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

    const events = expectWellFormedSse(text);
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

    const events = expectWellFormedSse(text);
    expect(events.filter(e => e.includes('message_start'))).toHaveLength(1);
    expect(events.filter(e => e.includes('event: message_stop'))).toHaveLength(1);
    expect(text).toContain('Final answer');
  });
});

// ─── Rounds that mix internal and buyer tool calls ───────────────

/** One `data:` line per event, as OpenAI Chat Completions streams. */
function dataLine(data: Record<string, unknown> | string): string {
  return `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
}

/** The JSON payload of one SSE event, whether or not `data:` has a space after it. */
function eventData(event: string): Record<string, unknown> {
  const line = event.split('\n').find(l => l.startsWith('data:'))!;
  return JSON.parse(line.slice(5)) as Record<string, unknown>;
}

/** The JSON payloads of a forwarded stream, without `[DONE]`. */
function streamData(text: string): Record<string, unknown>[] {
  return text.split('\n\n')
    .filter(e => e.split('\n').some(l => l.startsWith('data:') && l.slice(5).trim() !== '[DONE]'))
    .map(eventData);
}

type ChatChoiceDelta = {
  index: number;
  delta: { content?: string; tool_calls?: Record<string, unknown>[] };
  finish_reason: string | null;
};

/** Every Chat Completions choice delta the buyer received for one choice. */
function choiceDeltas(text: string, choice: number): ChatChoiceDelta[] {
  return streamData(text)
    .flatMap(data => (data.choices as ChatChoiceDelta[] | undefined) ?? [])
    .filter(c => c.index === choice);
}

// Anthropic, in named pieces: text, the agent's internal call at index 1, the
// buyer's own tool call at index 2, and the end of the message.
const ANTHROPIC_OPENING = [
  sse('message_start', { type: 'message_start', message: { id: 'msg_m', model: 'claude' } }),
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Let me check. ' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
];
const ANTHROPIC_AGENT_CALL = [
  sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_agent', name: 'antseed_get_tx', input: {} } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"hash":"0xabc"}' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
];
const ANTHROPIC_BUYER_CALL = [
  sse('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_buyer', name: 'web_fetch', input: {} } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"url":"https://example.com"}' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 2 }),
];
const ANTHROPIC_CLOSING = [
  sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 42 } }),
  sse('message_stop', { type: 'message_stop' }),
];
const MIXED_ANTHROPIC_SSE = [...ANTHROPIC_OPENING, ...ANTHROPIC_AGENT_CALL, ...ANTHROPIC_BUYER_CALL, ...ANTHROPIC_CLOSING].join('');
const AGENT_ONLY_ANTHROPIC_SSE = [...ANTHROPIC_OPENING, ...ANTHROPIC_AGENT_CALL, ...ANTHROPIC_CLOSING].join('');

// Anthropic: the buyer's call comes before the internal one.
const MIXED_ANTHROPIC_BUYER_FIRST_SSE = [
  sse('message_start', { type: 'message_start', message: { id: 'msg_b', model: 'claude' } }),
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_buyer', name: 'web_fetch', input: {} } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"url":"https://example.com"}' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
  sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_agent', name: 'antseed_get_tx', input: {} } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"hash":"0xabc"}' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
  sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
  sse('message_stop', { type: 'message_stop' }),
].join('');

function openAIToolDelta(index: number, extra: Record<string, unknown>): Record<string, unknown> {
  return { id: 'chatcmpl-m', model: 'gpt', choices: [{ index: 0, delta: { tool_calls: [{ index, ...extra }] }, finish_reason: null }] };
}

/**
 * OpenAI Chat Completions: text, the internal call at tool index 0 with
 * `agentArguments`, then (unless left out) the buyer's call at 1.
 */
function openAIRound({ agentArguments = '{"hash":"0xabc"}', includeBuyer = true } = {}): string {
  return [
    dataLine({ id: 'chatcmpl-m', model: 'gpt', choices: [{ index: 0, delta: { role: 'assistant', content: 'Let me check. ' }, finish_reason: null }] }),
    dataLine(openAIToolDelta(0, { id: 'call_agent', type: 'function', function: { name: 'antseed_get_tx', arguments: '' } })),
    dataLine(openAIToolDelta(0, { function: { arguments: agentArguments } })),
    ...(includeBuyer ? [
      dataLine(openAIToolDelta(1, { id: 'call_buyer', type: 'function', function: { name: 'web_fetch', arguments: '' } })),
      dataLine(openAIToolDelta(1, { function: { arguments: '{"url":"https://example.com"}' } })),
    ] : []),
    dataLine({ id: 'chatcmpl-m', model: 'gpt', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    dataLine('[DONE]'),
  ].join('');
}
const MIXED_OPENAI_SSE = openAIRound();

/** The buyer's Chat Completions call as it arrives once the internal one is hidden. */
const BUYER_CALL_DELTAS = [
  { index: 0, id: 'call_buyer', type: 'function', function: { name: 'web_fetch', arguments: '' } },
  { index: 0, function: { arguments: '{"url":"https://example.com"}' } },
];

// OpenAI Responses: a message at output 0, the internal call at 1, the buyer's at 2.
const AGENT_CALL_ITEM = { type: 'function_call', id: 'fc_agent', call_id: 'call_agent', name: 'antseed_get_tx', arguments: '{"hash":"0xabc"}' };
const BUYER_CALL_ITEM = { type: 'function_call', id: 'fc_buyer', call_id: 'call_buyer', name: 'web_fetch', arguments: '{"url":"https://example.com"}' };
const MESSAGE_ITEM = { type: 'message', id: 'msg_r', role: 'assistant', content: [{ type: 'output_text', text: 'Let me check. ' }] };
const MIXED_RESPONSES_SSE = [
  sse('response.created', { type: 'response.created', response: { id: 'resp_m', model: 'gpt', output: [] } }),
  sse('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...MESSAGE_ITEM, content: [] } }),
  sse('response.content_part.added', { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } }),
  sse('response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Let me check. ' }),
  sse('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: MESSAGE_ITEM }),
  sse('response.output_item.added', { type: 'response.output_item.added', output_index: 1, item: { ...AGENT_CALL_ITEM, arguments: '' } }),
  sse('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_agent', delta: '{"hash":"0xabc"}' }),
  sse('response.output_item.done', { type: 'response.output_item.done', output_index: 1, item: AGENT_CALL_ITEM }),
  sse('response.output_item.added', { type: 'response.output_item.added', output_index: 2, item: { ...BUYER_CALL_ITEM, arguments: '' } }),
  sse('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_buyer', delta: '{"url":"https://example.com"}' }),
  sse('response.output_item.done', { type: 'response.output_item.done', output_index: 2, item: BUYER_CALL_ITEM }),
  sse('response.completed', { type: 'response.completed', response: { id: 'resp_m', model: 'gpt', status: 'completed', output: [MESSAGE_ITEM, AGENT_CALL_ITEM, BUYER_CALL_ITEM] } }),
].join('');

const PATHS: Record<RequestFormat, string> = {
  'anthropic': '/v1/messages',
  'openai': '/v1/chat/completions',
  'openai-responses': '/v1/responses',
};

/** Run one streamed request through the loop, counting upstream calls and agent tool runs. */
async function runMixed(format: RequestFormat, streams: string[], splits: number[][] = []) {
  let upstreamCalls = 0;
  const fake = streamFake(streams, splits);
  const inner: Provider = {
    ...fake,
    handleRequestStream: (req, callbacks) => {
      upstreamCalls++;
      return fake.handleRequestStream!(req, callbacks);
    },
  };
  let toolRuns = 0;
  const getTx: AntAgentTool = {
    name: 'get_tx',
    description: 'Look up a transaction.',
    parameters: { type: 'object', properties: { hash: { type: 'string' } } },
    execute: () => { toolRuns++; return 'tx details'; },
  };
  const buyer = collectBuyerStream();
  await runAgentLoopStream(
    inner,
    { ...makeReq(), path: PATHS[format] },
    () => ({ definition: AGENT, tools: [getTx] }),
    buyer.callbacks,
  );
  return { text: buyer.text(), doneCount: buyer.doneCount(), upstreamCalls, toolRuns };
}

/** The response the buffered loop returns for the same upstream answer. */
function bufferedEquivalent(upstream: string, format: RequestFormat): Record<string, unknown> {
  return stripInternalToolCalls(parseSSEResponse(encoder.encode(upstream), format), format);
}

/** Offsets every `step` bytes, so events are cut at many different places. */
function everyOffset(text: string, step: number): number[] {
  const offsets: number[] = [];
  for (let i = step; i < text.length; i += step) offsets.push(i);
  return offsets;
}

describe('runAgentLoopStream — a round mixing internal and buyer tool calls', () => {
  it('sends the buyer its own tool call and the closing events (/v1/messages)', async () => {
    const { text, doneCount, upstreamCalls, toolRuns } = await runMixed('anthropic', [MIXED_ANTHROPIC_SSE]);

    expect(upstreamCalls).toBe(1);
    expect(toolRuns).toBe(0);
    expect(doneCount).toBe(1);
    const events = expectWellFormedSse(text);
    expect(events.map(e => e.split('\n')[0])).toEqual([
      'event: message_start',
      'event: content_block_start',
      'event: content_block_delta',
      'event: content_block_stop',
      'event: content_block_start',
      'event: content_block_delta',
      'event: content_block_stop',
      'event: message_delta',
      'event: message_stop',
    ]);
    expect(text).not.toContain('antseed');
    expect(text).not.toContain('toolu_agent');
    // The buyer's block moves from index 2 to 1: no gap where the internal block was.
    expect(eventData(events[4]!)).toMatchObject({ index: 1, content_block: { type: 'tool_use', id: 'toolu_buyer' } });
    expect(events.map(eventData).map(d => d.index)).toEqual([undefined, 0, 0, 0, 1, 1, 1, undefined, undefined]);
    expect(eventData(events[7]!)).toMatchObject({ usage: { output_tokens: 42 } });
  });

  it('forwards an event it does not change byte for byte', async () => {
    // Spaced JSON: a payload the filter leaves alone is not serialized again.
    const spaced = 'event: content_block_delta\ndata: {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Let me check. "}}\n\n';
    const upstream = [ANTHROPIC_OPENING[0], ANTHROPIC_OPENING[1], spaced, ANTHROPIC_OPENING[3], ...ANTHROPIC_AGENT_CALL, ...ANTHROPIC_BUYER_CALL, ...ANTHROPIC_CLOSING].join('');
    const { text } = await runMixed('anthropic', [upstream]);

    expect(text).toContain(spaced);
  });

  it.each([
    { name: '/v1/messages', format: 'anthropic' as const, upstream: MIXED_ANTHROPIC_SSE },
    { name: '/v1/messages, buyer call first', format: 'anthropic' as const, upstream: MIXED_ANTHROPIC_BUYER_FIRST_SSE },
    { name: '/v1/chat/completions', format: 'openai' as const, upstream: MIXED_OPENAI_SSE },
    { name: '/v1/responses', format: 'openai-responses' as const, upstream: MIXED_RESPONSES_SSE },
  ])('streams the response the buffered loop returns ($name)', async ({ format, upstream }) => {
    const { text, doneCount, upstreamCalls, toolRuns } = await runMixed(format, [upstream]);

    expect(upstreamCalls).toBe(1);
    expect(toolRuns).toBe(0);
    expect(doneCount).toBe(1);
    expectWellFormedSse(text.replace('data: [DONE]\n\n', ''));
    expect(text).not.toContain('antseed');
    expect(text).not.toContain('call_agent');
    expect(text).toContain('web_fetch');
    expect(parseSSEResponse(encoder.encode(text), format)).toEqual(bufferedEquivalent(upstream, format));
  });

  it('keeps the Chat Completions finish chunk and [DONE]', async () => {
    const { text } = await runMixed('openai', [MIXED_OPENAI_SSE]);

    expectWellFormedSse(text.replace('data: [DONE]\n\n', ''));
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(choiceDeltas(text, 0).map(c => c.finish_reason).filter(Boolean)).toEqual(['tool_calls']);
    // Only the buyer's call is left, at tool index 0.
    expect(choiceDeltas(text, 0).flatMap(c => c.delta.tool_calls ?? [])).toEqual(BUYER_CALL_DELTAS);
  });

  it('lists no internal call in the Responses output', async () => {
    const { text } = await runMixed('openai-responses', [MIXED_RESPONSES_SSE]);

    expectWellFormedSse(text);
    const payloads = streamData(text);
    const completed = payloads.find(d => d.type === 'response.completed')!;
    expect((completed.response as { output: { id: string }[] }).output.map(item => item.id)).toEqual(['msg_r', 'fc_buyer']);
    // The buyer's item moves from output 2 to 1.
    const buyerEvents = payloads.filter(d => (d.item as { id?: string } | undefined)?.id === 'fc_buyer' || d.item_id === 'fc_buyer');
    expect(buyerEvents.map(d => d.output_index)).toEqual([1, 1, 1]);
    expect(payloads.map(d => d.output_index).filter(i => i !== undefined)).toEqual([0, 0, 0, 0, 1, 1, 1]);
  });

  it.each([1, 7, 64])('streams the same answer when cut every %i bytes', async (step) => {
    const { text, doneCount } = await runMixed('anthropic', [MIXED_ANTHROPIC_SSE], [everyOffset(MIXED_ANTHROPIC_SSE, step)]);

    expect(doneCount).toBe(1);
    expectWellFormedSse(text);
    expect(text).not.toContain('antseed');
    expect(parseSSEResponse(encoder.encode(text), 'anthropic')).toEqual(bufferedEquivalent(MIXED_ANTHROPIC_SSE, 'anthropic'));
  });

  it('keeps hiding the rest of a round whose internal call the loop runs', async () => {
    // Only an internal call: the loop runs it and the next round answers.
    const { text, doneCount, upstreamCalls, toolRuns } = await runMixed('anthropic', [AGENT_ONLY_ANTHROPIC_SSE, ITER2_SSE]);

    expect(upstreamCalls).toBe(2);
    expect(toolRuns).toBe(1);
    expect(doneCount).toBe(1);
    expectWellFormedSse(text);
    const payloads = streamData(text);
    expect(payloads.filter(d => d.type === 'message_delta').map(d => (d.delta as { stop_reason: string }).stop_reason)).toEqual(['end_turn']);
    expect(payloads.filter(d => d.type === 'message_stop')).toHaveLength(1);
    expect(text).not.toContain('antseed');
    expect(text).toContain('Final answer');
  });

  it('ends the turn when a hidden internal call leaves no tool call to run', async () => {
    // An internal call whose arguments are not JSON is not run, so the round is
    // final with no tool call left, as the buffered loop's finish_reason says.
    const badArgs = openAIRound({ agentArguments: '{not json', includeBuyer: false });
    const { text, doneCount, upstreamCalls, toolRuns } = await runMixed('openai', [badArgs]);

    expect(upstreamCalls).toBe(1);
    expect(toolRuns).toBe(0);
    expect(doneCount).toBe(1);
    expect(text).not.toContain('antseed');
    expect(choiceDeltas(text, 0).map(c => c.finish_reason).filter(Boolean)).toEqual(['stop']);
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(parseSSEResponse(encoder.encode(text), 'openai')).toEqual(bufferedEquivalent(badArgs, 'openai'));
  });
});

// ─── Where the filter and the loop could disagree ────────────────

function chatChunk(choice: number, delta: ChatChoiceDelta['delta'], finish: string | null = null): Record<string, unknown> {
  return { id: 'chatcmpl-n', model: 'gpt', choices: [{ index: choice, delta, finish_reason: finish }] };
}

describe('runAgentLoopStream — Chat Completions with several choices', () => {
  // n: 2. Choice 0 calls the buyer's tool and choice 1 the agent's, both at
  // tool index 0, with the buyer's call opening first.
  const TWO_CHOICES_SSE = [
    dataLine(chatChunk(0, { content: 'Fetching. ' })),
    dataLine(chatChunk(1, { content: 'Checking. ' })),
    dataLine(chatChunk(0, { tool_calls: [{ index: 0, id: 'call_buyer', type: 'function', function: { name: 'web_fetch', arguments: '' } }] })),
    dataLine(chatChunk(1, { tool_calls: [{ index: 0, id: 'call_agent', type: 'function', function: { name: 'antseed_get_tx', arguments: '' } }] })),
    dataLine(chatChunk(0, { tool_calls: [{ index: 0, function: { arguments: '{"url":"https://example.com"}' } }] })),
    dataLine(chatChunk(1, { tool_calls: [{ index: 0, function: { arguments: '{"hash":"0xabc"}' } }] })),
    dataLine(chatChunk(0, {}, 'tool_calls')),
    dataLine(chatChunk(1, {}, 'tool_calls')),
    dataLine('[DONE]'),
  ].join('');

  it("keeps one choice's tool call when another choice hides the same tool index", async () => {
    const { text, doneCount, upstreamCalls, toolRuns } = await runMixed('openai', [TWO_CHOICES_SSE]);

    expect(upstreamCalls).toBe(1);
    expect(toolRuns).toBe(0);
    expect(doneCount).toBe(1);
    expect(text).not.toContain('antseed');
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);

    const buyerCall = choiceDeltas(text, 0).flatMap(c => c.delta.tool_calls ?? []);
    expect(buyerCall).toEqual([
      { index: 0, id: 'call_buyer', type: 'function', function: { name: 'web_fetch', arguments: '' } },
      { index: 0, function: { arguments: '{"url":"https://example.com"}' } },
    ]);
    // Choice 0 still asks for its tool; choice 1 has none left, so it stops.
    expect(choiceDeltas(text, 0).map(c => c.finish_reason).filter(Boolean)).toEqual(['tool_calls']);
    expect(choiceDeltas(text, 1).map(c => c.finish_reason).filter(Boolean)).toEqual(['stop']);
    expect(choiceDeltas(text, 1).flatMap(c => c.delta.tool_calls ?? [])).toEqual([]);
  });

  it.each([1, 7, 64])('keeps both choices the same when cut every %i bytes', async (step) => {
    const whole = await runMixed('openai', [TWO_CHOICES_SSE]);
    const { text, doneCount, toolRuns } = await runMixed('openai', [TWO_CHOICES_SSE], [everyOffset(TWO_CHOICES_SSE, step)]);

    expect(toolRuns).toBe(0);
    expect(doneCount).toBe(1);
    expect(text).toBe(whole.text);
  });

  it('assembles each choice separately', () => {
    const parsed = parseSSEResponse(encoder.encode(TWO_CHOICES_SSE), 'openai');
    const choices = parsed.choices as { index: number; message: { content: string; tool_calls: { id: string }[] } }[];

    expect(choices.map(c => c.index)).toEqual([0, 1]);
    expect(choices.map(c => c.message.content)).toEqual(['Fetching. ', 'Checking. ']);
    expect(choices.map(c => c.message.tool_calls.map(tc => tc.id))).toEqual([['call_buyer'], ['call_agent']]);
  });
});

describe('runAgentLoopStream — a buyer call the filter saw ends the loop', () => {
  it('reads `data:` without a space the way the filter does', async () => {
    // The agent's call uses `data: `, the buyer's the equally valid `data:`.
    const noSpace = (data: Record<string, unknown>): string => `data:${JSON.stringify(data)}\n\n`;
    const upstream = [
      dataLine({ id: 'chatcmpl-s', model: 'gpt', choices: [{ index: 0, delta: { role: 'assistant', content: 'Let me check. ' }, finish_reason: null }] }),
      dataLine(openAIToolDelta(0, { id: 'call_agent', type: 'function', function: { name: 'antseed_get_tx', arguments: '{"hash":"0xabc"}' } })),
      noSpace(openAIToolDelta(1, { id: 'call_buyer', type: 'function', function: { name: 'web_fetch', arguments: '' } })),
      noSpace(openAIToolDelta(1, { function: { arguments: '{"url":"https://example.com"}' } })),
      noSpace({ id: 'chatcmpl-s', model: 'gpt', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
      'data:[DONE]\n\n',
    ].join('');
    const { text, doneCount, upstreamCalls, toolRuns } = await runMixed('openai', [upstream]);

    expect(upstreamCalls).toBe(1);
    expect(toolRuns).toBe(0);
    expect(doneCount).toBe(1);
    expect(text).not.toContain('antseed');
    expect(choiceDeltas(text, 0).flatMap(c => c.delta.tool_calls ?? [])).toEqual(BUYER_CALL_DELTAS);
    expect(choiceDeltas(text, 0).map(c => c.finish_reason).filter(Boolean)).toEqual(['tool_calls']);
    expect(text.endsWith('data:[DONE]\n\n')).toBe(true);
  });

  it("keeps a buyer call whose arguments the length limit cut off", async () => {
    const upstream = [
      dataLine(openAIToolDelta(0, { id: 'call_agent', type: 'function', function: { name: 'antseed_get_tx', arguments: '{"hash":"0xabc"}' } })),
      dataLine(openAIToolDelta(1, { id: 'call_buyer', type: 'function', function: { name: 'web_fetch', arguments: '{"url":"https://exa' } })),
      dataLine({ id: 'chatcmpl-m', model: 'gpt', choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }),
      dataLine('[DONE]'),
    ].join('');
    const { text, doneCount, upstreamCalls, toolRuns } = await runMixed('openai', [upstream]);

    expect(upstreamCalls).toBe(1);
    expect(toolRuns).toBe(0);
    expect(doneCount).toBe(1);
    expect(text).not.toContain('antseed');
    expect(choiceDeltas(text, 0).flatMap(c => c.delta.tool_calls ?? [])).toEqual([
      { index: 0, id: 'call_buyer', type: 'function', function: { name: 'web_fetch', arguments: '{"url":"https://exa' } },
    ]);
    expect(choiceDeltas(text, 0).map(c => c.finish_reason).filter(Boolean)).toEqual(['length']);
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
  });
});

describe('runAgentLoopStream — Responses terminal output', () => {
  it('keeps a buyer call that only the terminal output lists', async () => {
    // The agent's call streams item by item; the buyer's appears only in
    // response.completed, which the buyer adapter accepts.
    const upstream = [
      sse('response.created', { type: 'response.created', response: { id: 'resp_t', model: 'gpt', output: [] } }),
      sse('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...MESSAGE_ITEM, content: [] } }),
      sse('response.content_part.added', { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } }),
      sse('response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Let me check. ' }),
      sse('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: MESSAGE_ITEM }),
      sse('response.output_item.added', { type: 'response.output_item.added', output_index: 1, item: { ...AGENT_CALL_ITEM, arguments: '' } }),
      sse('response.output_item.done', { type: 'response.output_item.done', output_index: 1, item: AGENT_CALL_ITEM }),
      sse('response.completed', { type: 'response.completed', response: { id: 'resp_t', model: 'gpt', status: 'completed', output: [MESSAGE_ITEM, AGENT_CALL_ITEM, BUYER_CALL_ITEM] } }),
    ].join('');
    const { text, doneCount, upstreamCalls, toolRuns } = await runMixed('openai-responses', [upstream]);

    expect(upstreamCalls).toBe(1);
    expect(toolRuns).toBe(0);
    expect(doneCount).toBe(1);
    expect(text).not.toContain('antseed');
    const completed = streamData(text).find(d => d.type === 'response.completed')!;
    expect((completed.response as { output: { id: string }[] }).output.map(item => item.id)).toEqual(['msg_r', 'fc_buyer']);
  });

  it('reads the output nested in response.completed', () => {
    const upstream = sse('response.completed', { type: 'response.completed', response: { id: 'resp_n', model: 'gpt', status: 'completed', output: [MESSAGE_ITEM, BUYER_CALL_ITEM] } });
    const parsed = parseSSEResponse(encoder.encode(upstream), 'openai-responses');

    expect(parsed.id).toBe('resp_n');
    expect((parsed.output as { id: string }[]).map(item => item.id)).toEqual(['msg_r', 'fc_buyer']);
  });
});

describe('runAgentLoopStream — Anthropic block indexes across rounds', () => {
  // Round 1 sends text at index 0, then calls the agent's tool. Round 2 calls
  // the agent's tool at 0 and the buyer's at 1, so the loop ends there.
  const ROUND_ONE = [
    sse('message_start', { type: 'message_start', message: { id: 'msg_1', model: 'claude' } }),
    sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Let me check. ' } }),
    sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
    sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_agent_1', name: 'antseed_get_tx', input: {} } }),
    sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"hash":"0xabc"}' } }),
    sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
    sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
    sse('message_stop', { type: 'message_stop' }),
  ].join('');
  const ROUND_TWO = [
    sse('message_start', { type: 'message_start', message: { id: 'msg_2', model: 'claude' } }),
    sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_agent_2', name: 'antseed_get_tx', input: {} } }),
    sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"hash":"0xdef"}' } }),
    sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
    sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_buyer', name: 'web_fetch', input: {} } }),
    sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"url":"https://example.com"}' } }),
    sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
    sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
    sse('message_stop', { type: 'message_stop' }),
  ].join('');

  it("keeps the first round's text when a later round releases a buyer call", async () => {
    const { text, doneCount, upstreamCalls, toolRuns } = await runMixed('anthropic', [ROUND_ONE, ROUND_TWO]);

    expect(upstreamCalls).toBe(2);
    expect(toolRuns).toBe(1);
    expect(doneCount).toBe(1);
    expectWellFormedSse(text);
    expect(text).not.toContain('antseed');
    const starts = streamData(text).filter(d => d.type === 'content_block_start');
    expect(starts.map(d => [d.index, (d.content_block as { type: string }).type])).toEqual([[0, 'text'], [1, 'tool_use']]);
    const assembled = parseSSEResponse(encoder.encode(text), 'anthropic');
    expect(assembled.content).toEqual([
      { type: 'text', text: 'Let me check. ' },
      { type: 'tool_use', id: 'toolu_buyer', name: 'web_fetch', input: { url: 'https://example.com' } },
    ]);
  });

  it.each([1, 7, 64])('numbers the blocks the same when cut every %i bytes', async (step) => {
    const { text, doneCount } = await runMixed('anthropic', [ROUND_ONE, ROUND_TWO],
      [everyOffset(ROUND_ONE, step), everyOffset(ROUND_TWO, step)]);

    expect(doneCount).toBe(1);
    expectWellFormedSse(text);
    expect(text).not.toContain('antseed');
    expect(parseSSEResponse(encoder.encode(text), 'anthropic').content).toEqual([
      { type: 'text', text: 'Let me check. ' },
      { type: 'tool_use', id: 'toolu_buyer', name: 'web_fetch', input: { url: 'https://example.com' } },
    ]);
  });

  it('numbers a later text-only round after the blocks already sent', async () => {
    const { text, toolRuns } = await runMixed('anthropic', [ROUND_ONE, ITER2_SSE]);

    expect(toolRuns).toBe(1);
    const assembled = parseSSEResponse(encoder.encode(text), 'anthropic');
    expect(assembled.content).toEqual([
      { type: 'text', text: 'Let me check. ' },
      { type: 'text', text: 'Final answer' },
    ]);
  });

  it('numbers the final call after max iterations after the blocks already sent', async () => {
    let toolRuns = 0;
    const getTx: AntAgentTool = {
      name: 'get_tx',
      description: 'Look up a transaction.',
      parameters: { type: 'object', properties: { hash: { type: 'string' } } },
      execute: () => { toolRuns++; return 'tx details'; },
    };
    const buyer = collectBuyerStream();
    await runAgentLoopStream(
      streamFake([ROUND_ONE, ITER2_SSE], []),
      makeReq(),
      () => ({ definition: AGENT, tools: [getTx] }),
      buyer.callbacks,
      { maxIterations: 1 },
    );

    expect(toolRuns).toBe(1);
    const assembled = parseSSEResponse(encoder.encode(buyer.text()), 'anthropic');
    expect(assembled.content).toEqual([
      { type: 'text', text: 'Let me check. ' },
      { type: 'text', text: 'Final answer' },
    ]);
  });
});
