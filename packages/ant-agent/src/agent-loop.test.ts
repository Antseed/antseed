import { describe, it, expect } from 'vitest';
import type {
  Provider,
  SerializedHttpRequest,
  SerializedHttpResponse,
  ProviderStreamCallbacks,
} from '@antseed/node';
import { runAgentLoop, runAgentLoopStream } from './agent-loop.js';
import { knowledgeTool } from './tools.js';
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

// ─── Thinking after a hidden tool round ──────────────────────────

type Block = { type: string } & Record<string, unknown>;

const TOOL_CALL: Block = { type: 'tool_use', id: 'toolu_1', name: 'antseed_load_knowledge', input: { name: 'linkedin-posting' } };
const thinking = (signature: string): Block => ({ type: 'thinking', thinking: `thought ${signature}`, signature });
const text = (value: string): Block => ({ type: 'text', text: value });

const DELTAS: Record<string, (block: Block) => Record<string, unknown>[]> = {
  text: b => [{ type: 'text_delta', text: b.text }],
  thinking: b => [{ type: 'thinking_delta', thinking: b.thinking }, { type: 'signature_delta', signature: b.signature }],
  tool_use: b => [{ type: 'input_json_delta', partial_json: JSON.stringify(b.input) }],
  redacted_thinking: () => [],
};
const EMPTY = { text: { text: '' }, thinking: { thinking: '', signature: '' }, tool_use: { input: {} } } as Record<string, object>;

/** One upstream round as Anthropic SSE. */
function roundSse(blocks: Block[]): string {
  const stopReason = blocks.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
  return [
    sse('message_start', { type: 'message_start', message: { id: 'msg_1', model: 'claude' } }),
    ...blocks.flatMap((block, index) => [
      sse('content_block_start', { type: 'content_block_start', index, content_block: { ...block, ...EMPTY[block.type] } }),
      ...DELTAS[block.type]!(block).map(delta => sse('content_block_delta', { type: 'content_block_delta', index, delta })),
      sse('content_block_stop', { type: 'content_block_stop', index }),
    ]),
    sse('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason } }),
    sse('message_stop', { type: 'message_stop' }),
  ].join('');
}

/** Build the message the way a client does: append each started block, then apply deltas by index. */
function readMessage(stream: string): Block[] {
  const content: Block[] = [];
  for (const event of expectWellFormedSse(stream)) {
    const data = JSON.parse(event.split('data: ')[1]!) as { type: string; index: number; content_block: Block; delta: Record<string, string> };
    if (data.type === 'content_block_start') {
      expect(data.index).toBe(content.length);
      content.push({ ...data.content_block });
    } else if (data.type === 'content_block_delta') {
      const block = content[data.index]!;
      for (const key of ['text', 'thinking', 'signature']) {
        if (typeof data.delta[key] === 'string') block[key] = `${block[key]}${data.delta[key]}`;
      }
    }
  }
  return content;
}

describe('thinking after a hidden tool round', () => {
  const resolve = () => ({ definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] });
  const redacted: Block = { type: 'redacted_thinking', data: 'opaque' };

  it.each([
    {
      name: 'drops only the later thinking',
      rounds: [
        [thinking('sig_1'), text('Let me look.'), TOOL_CALL],
        [thinking('sig_2'), redacted, text('Final answer')],
      ],
      expected: [thinking('sig_1'), text('Let me look.'), text('Final answer')],
    },
    {
      name: 'numbers the answer from index 0',
      rounds: [[TOOL_CALL], [thinking('sig_2'), text('Final answer')]],
      expected: [text('Final answer')],
    },
    {
      name: 'drops it in every later round',
      rounds: [
        [thinking('sig_1'), TOOL_CALL],
        [thinking('sig_2'), text('One more.'), TOOL_CALL],
        [thinking('sig_3'), text('Final answer')],
      ],
      expected: [thinking('sig_1'), text('One more.'), text('Final answer')],
    },
    {
      name: 'keeps all without a hidden round',
      rounds: [[thinking('sig_1'), text('Hi'), thinking('sig_2'), text('Final answer')]],
      expected: [thinking('sig_1'), text('Hi'), thinking('sig_2'), text('Final answer')],
    },
  ])('streaming: $name', async ({ rounds, expected }) => {
    const { text: stream, doneCount } = await runLoop(streamFake(rounds.map(roundSse), []));

    expect(readMessage(stream)).toEqual(expected);
    expect(doneCount).toBe(1);
  });

  it('streaming: drops it in the final call after the round limit', async () => {
    const buyer = collectBuyerStream();
    await runAgentLoopStream(
      streamFake([[thinking('sig_1'), TOOL_CALL], [thinking('sig_2'), text('Final answer')]].map(roundSse), []),
      makeReq(), resolve, buyer.callbacks, { maxIterations: 1 },
    );

    expect(readMessage(buyer.text())).toEqual([thinking('sig_1'), text('Final answer')]);
  });

  it.each([{ maxIterations: 5 }, { maxIterations: 1 }])('JSON answers: drops it with maxIterations $maxIterations', async (options) => {
    const jsonProvider = (): Provider => {
      const rounds = [[thinking('sig_1'), TOOL_CALL], [thinking('sig_2'), redacted, text('Final answer')]];
      const respond = async (req: SerializedHttpRequest): Promise<SerializedHttpResponse> => ({
        requestId: req.requestId,
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: encoder.encode(JSON.stringify({ type: 'message', role: 'assistant', content: rounds.shift() })),
      });
      return { ...fakeStreamProvider('fake-json', () => ''), handleRequest: respond, handleRequestStream: respond };
    };
    const contentOf = (response: SerializedHttpResponse) => (JSON.parse(decoder.decode(response.body)) as { content: Block[] }).content;

    const buffered = await runAgentLoop(jsonProvider(), makeReq(), resolve, options);
    const streamed = await runAgentLoopStream(jsonProvider(), makeReq(), resolve, collectBuyerStream().callbacks, options);

    expect(contentOf(buffered)).toEqual([text('Final answer')]);
    expect(contentOf(streamed)).toEqual([text('Final answer')]);
  });

  it('streaming: drops it in the JSON answer that replaces a failed stream', async () => {
    const inner = streamFake([roundSse([TOOL_CALL])], []);
    const stream = inner.handleRequestStream!;
    let calls = 0;
    inner.handleRequestStream = (req, callbacks) => {
      if (calls++ > 0) throw new Error('stream failed');
      return stream(req, callbacks);
    };
    inner.handleRequest = async (req) => ({
      requestId: req.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ content: [thinking('sig_2'), text('Final answer')] })),
    });

    const { text: stream2 } = await runLoop(inner);

    expect(stream2).toContain('Final answer');
    expect(stream2).not.toContain('sig_2');
  });
});
