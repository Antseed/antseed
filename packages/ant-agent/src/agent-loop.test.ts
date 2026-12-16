import { describe, it, expect } from 'vitest';
import type {
  Provider,
  SerializedHttpRequest,
  SerializedHttpResponse,
  ProviderStreamCallbacks,
} from '@antseed/node';
import { runAgentLoop, runAgentLoopStream } from './agent-loop.js';
import { DROPPED_TOOL_CALL_NOTICE, UNFINISHED_ANSWER_NOTICE, knowledgeTool } from './tools.js';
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

// ─── Buyer tools dropped: real SSE through the streaming loop ────

const DROP_AGENT: AntAgentDefinition = { ...AGENT, buyerTools: 'drop' };

/** streamFake that also records the request bodies it received. */
function recordingStreamFake(streams: string[], splits: number[][]): { inner: Provider; bodies: () => Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  const fake = streamFake(streams, splits);
  return {
    inner: {
      ...fake,
      handleRequestStream: async (req, callbacks) => {
        bodies.push(JSON.parse(decoder.decode(req.body)) as Record<string, unknown>);
        return fake.handleRequestStream!(req, callbacks);
      },
    },
    bodies: () => bodies,
  };
}

async function runDropLoop(inner: Provider, definition: AntAgentDefinition = DROP_AGENT) {
  const buyer = collectBuyerStream();
  await runAgentLoopStream(
    inner,
    makeReq(),
    () => ({ definition, tools: [knowledgeTool(KNOWLEDGE)] }),
    buyer.callbacks,
  );
  return { text: buyer.text(), doneCount: buyer.doneCount() };
}

function eventData(events: string[]): Record<string, unknown>[] {
  return events
    .map(e => e.split('\n').find(l => l.startsWith('data: ')))
    .filter((l): l is string => l !== undefined)
    .map(l => JSON.parse(l.slice(6)) as Record<string, unknown>);
}

// One turn: text, then a call to a tool the buyer's prompt names (no definition was sent).
const BUYER_CALL_SSE = [
  sse('message_start', { type: 'message_start', message: { id: 'msg_1', model: 'claude' } }),
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Let me run that.' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
  sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_b', name: 'bash', input: {} } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command": "ls"}' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
  sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } }),
  sse('message_stop', { type: 'message_stop' }),
].join('');

// One turn: a buyer tool call first, then an agent tool call.
const MIXED_CALL_SSE = [
  sse('message_start', { type: 'message_start', message: { id: 'msg_1', model: 'claude' } }),
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking. ' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
  sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_b', name: 'web_fetch', input: {} } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"url": "https://example.com"}' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
  sse('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_a', name: 'antseed_load_knowledge', input: {} } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"name": "linkedin-posting"}' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 2 }),
  sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
  sse('message_stop', { type: 'message_stop' }),
].join('');

/** Chunk boundaries every 37 bytes: none of them lines up with an SSE event. */
function every37(text: string): number[] {
  const offsets: number[] = [];
  for (let i = 37; i < text.length; i += 37) offsets.push(i);
  return offsets;
}

describe('runAgentLoopStream — buyer tools dropped', () => {
  it.each([
    ['chunks aligned with events', (_text: string): number[] => []],
    ['chunks cut mid-event', every37],
  ])('a call to a buyer tool never reaches the buyer and the stream ends the turn (%s)', async (_label, split) => {
    const { inner, bodies } = recordingStreamFake([BUYER_CALL_SSE], [split(BUYER_CALL_SSE)]);

    const { text, doneCount } = await runDropLoop(inner);

    const data = eventData(expectWellFormedSse(text));
    expect(data.map(d => d.type)).toEqual([
      'message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop',
    ]);
    expect(text).not.toContain('bash');
    expect(text).not.toContain('tool_use');
    expect(data[4]).toEqual({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } });
    expect(bodies()).toHaveLength(1); // nothing to run, so no second upstream call
    expect(doneCount).toBe(1);
  });

  it.each([
    ['chunks aligned with events', (_text: string): number[] => []],
    ['chunks cut mid-event', every37],
  ])('a turn with a buyer call and an agent call runs the agent call and replays no buyer call (%s)', async (_label, split) => {
    const { inner, bodies } = recordingStreamFake(
      [MIXED_CALL_SSE, ITER2_SSE],
      [split(MIXED_CALL_SSE), split(ITER2_SSE)],
    );

    const { text, doneCount } = await runDropLoop(inner);

    expect(bodies()).toHaveLength(2);
    const replayed = bodies()[1]!.messages as { role: string; content: { type: string; name?: string; tool_use_id?: string; content?: string }[] }[];
    const assistantTurn = replayed[1]!;
    expect(assistantTurn.role).toBe('assistant');
    expect(assistantTurn.content.filter(b => b.type === 'tool_use').map(b => b.name)).toEqual(['antseed_load_knowledge']);
    const results = replayed[2]!.content;
    expect(results.map(r => r.tool_use_id)).toEqual(['toolu_a']);
    expect(results[0]!.content).toContain('Post daily.');

    expectWellFormedSse(text);
    expect(text).toContain('Checking. ');
    expect(text).toContain('Final answer');
    expect(text).not.toContain('web_fetch');
    expect(text).not.toContain('antseed_');
    expect(text.match(/event: message_stop/g)).toHaveLength(1);
    expect(doneCount).toBe(1);
  });

  it('with buyer tools allowed, the same buyer call reaches the buyer unchanged', async () => {
    const { inner } = recordingStreamFake([BUYER_CALL_SSE], [[]]);

    const { text } = await runDropLoop(inner, { ...AGENT, buyerTools: 'allow' });

    expect(text).toBe(BUYER_CALL_SSE);
  });

  it('removes the buyer tools and a forced tool_choice from the upstream request', async () => {
    const { inner, bodies } = recordingStreamFake([ITER2_SSE], [[]]);
    const buyer = collectBuyerStream();
    const req = makeReq();
    await runAgentLoopStream(
      inner,
      {
        ...req,
        body: encoder.encode(JSON.stringify({
          messages: [{ role: 'user', content: 'hi' }],
          tools: [{ name: 'bash', input_schema: { type: 'object' } }, { type: 'web_search_20250305', name: 'web_search' }],
          tool_choice: { type: 'tool', name: 'bash' },
        })),
      },
      () => ({ definition: DROP_AGENT, tools: [knowledgeTool(KNOWLEDGE)] }),
      buyer.callbacks,
    );

    const body = bodies()[0]!;
    expect((body.tools as { name: string }[]).map(t => t.name)).toEqual(['antseed_load_knowledge']);
    expect(body).not.toHaveProperty('tool_choice');
  });
});

// ─── Buyer tools dropped: the two OpenAI stream formats ──────────

function dataEvent(data: Record<string, unknown>): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

async function runDropLoopAt(path: string, inner: Provider, options?: { maxIterations?: number }) {
  const buyer = collectBuyerStream();
  const body = path === '/v1/responses' ? { input: [{ role: 'user', content: 'hi' }] } : { messages: [{ role: 'user', content: 'hi' }] };
  const response = await runAgentLoopStream(
    inner,
    { ...makeReq(), path, body: encoder.encode(JSON.stringify(body)) },
    () => ({ definition: DROP_AGENT, tools: [knowledgeTool(KNOWLEDGE)] }),
    buyer.callbacks,
    options,
  );
  return { text: buyer.text(), doneCount: buyer.doneCount(), response };
}

const chatChunk = (delta: Record<string, unknown>, finish: string | null = null): string =>
  dataEvent({ id: 'chatcmpl_1', model: 'gpt', choices: [{ index: 0, delta, finish_reason: finish }] });
const CHAT_USAGE = dataEvent({ id: 'chatcmpl_1', model: 'gpt', choices: [], usage: { prompt_tokens: 9, completion_tokens: 12 } });
const chatCall = (index: number, id: string, name: string, args: string): string =>
  chatChunk({ tool_calls: [{ index, id, type: 'function', function: { name, arguments: '' } }] })
  + chatChunk({ tool_calls: [{ index, function: { arguments: args } }] });

const CHAT_BUYER_CALL_SSE = chatChunk({ role: 'assistant', content: 'Let me run that.' })
  + chatCall(0, 'call_b', 'bash', '{"command":"ls"}')
  + chatChunk({}, 'tool_calls') + CHAT_USAGE + 'data: [DONE]\n\n';
const CHAT_MIXED_CALL_SSE = chatChunk({ role: 'assistant', content: 'Checking. ' })
  + chatCall(0, 'call_b', 'web_fetch', '{"url":"https://example.com"}')
  + chatCall(1, 'call_a', 'antseed_load_knowledge', '{"name":"linkedin-posting"}')
  + chatChunk({}, 'tool_calls') + 'data: [DONE]\n\n';
const CHAT_FINAL_SSE = chatChunk({ role: 'assistant', content: 'Final answer' }) + chatChunk({}, 'stop') + 'data: [DONE]\n\n';

const responsesEvent = (type: string, data: Record<string, unknown>): string => sse(type, { type, ...data });
const responsesMessage = (text: string) => ({ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text }] });
const responsesCall = (id: string, name: string, args: string) => ({ type: 'function_call', id: `fc_${id}`, call_id: id, name, arguments: args });
function responsesStream(items: Record<string, unknown>[]): string {
  const response = { id: 'resp_1', object: 'response', model: 'gpt', status: 'completed', output: items, usage: { input_tokens: 9, output_tokens: 12 } };
  return responsesEvent('response.created', { response: { ...response, status: 'in_progress', output: [] } })
    + items.map((item, i) => (item.type === 'message'
      ? responsesEvent('response.output_item.added', { output_index: i, item: { ...item, content: [] } })
        + responsesEvent('response.content_part.added', { item_id: item.id, output_index: i, content_index: 0, part: { type: 'output_text', text: '' } })
        + responsesEvent('response.output_text.delta', { item_id: item.id, output_index: i, content_index: 0, delta: (item.content as { text: string }[])[0]!.text })
      : responsesEvent('response.output_item.added', { output_index: i, item: { ...item, arguments: '' } })
        + responsesEvent('response.function_call_arguments.delta', { item_id: item.id, output_index: i, delta: item.arguments })
        + responsesEvent('response.function_call_arguments.done', { item_id: item.id, output_index: i, arguments: item.arguments }))
      + responsesEvent('response.output_item.done', { output_index: i, item })).join('')
    + responsesEvent('response.completed', { response });
}
const RESPONSES_BUYER_CALL_SSE = responsesStream([responsesMessage('Let me run that.'), responsesCall('call_b', 'bash', '{"command":"ls"}')]);
const RESPONSES_MIXED_CALL_SSE = responsesStream([
  responsesCall('call_b', 'web_fetch', '{"url":"https://example.com"}'),
  responsesCall('call_a', 'antseed_load_knowledge', '{"name":"linkedin-posting"}'),
]);
const RESPONSES_FINAL_SSE = responsesStream([responsesMessage('Final answer')]);

describe('runAgentLoopStream — buyer tools dropped, OpenAI formats', () => {
  it.each([
    ['chunks aligned with events', (_text: string): number[] => []],
    ['chunks cut mid-event', every37],
  ])('Chat Completions: a buyer tool call never reaches the buyer, usage and [DONE] do (%s)', async (_label, split) => {
    const { inner, bodies } = recordingStreamFake([CHAT_BUYER_CALL_SSE], [split(CHAT_BUYER_CALL_SSE)]);

    const { text, doneCount } = await runDropLoopAt('/v1/chat/completions', inner);

    const data = eventData(expectWellFormedSse(text.replace('data: [DONE]\n\n', '')));
    expect(text).not.toContain('bash');
    expect(text).not.toContain('tool_calls');
    expect(data.map(d => (d.choices as { finish_reason: string | null }[])[0]?.finish_reason)).toEqual([null, 'stop', undefined]);
    expect(data[2]!.usage).toEqual({ prompt_tokens: 9, completion_tokens: 12 });
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(bodies()).toHaveLength(1);
    expect(doneCount).toBe(1);
  });

  it('Chat Completions: a turn with a buyer call and an agent call runs the agent call and replays no buyer call', async () => {
    const { inner, bodies } = recordingStreamFake(
      [CHAT_MIXED_CALL_SSE, CHAT_FINAL_SSE],
      [every37(CHAT_MIXED_CALL_SSE), every37(CHAT_FINAL_SSE)],
    );

    const { text } = await runDropLoopAt('/v1/chat/completions', inner);

    expect(bodies()).toHaveLength(2);
    const replayed = JSON.stringify(bodies()[1]!.messages);
    expect(replayed).toContain('antseed_load_knowledge');
    expect(replayed).toContain('Post daily.');
    expect(replayed).not.toContain('web_fetch');
    expect(text).toContain('Checking. ');
    expect(text).toContain('Final answer');
    expect(text).not.toContain('web_fetch');
    expect(text).not.toContain('antseed_');
  });

  it.each([
    ['chunks aligned with events', (_text: string): number[] => []],
    ['chunks cut mid-event', every37],
  ])('Responses: a buyer function call never reaches the buyer, also not in the closing event (%s)', async (_label, split) => {
    const { inner, bodies } = recordingStreamFake([RESPONSES_BUYER_CALL_SSE], [split(RESPONSES_BUYER_CALL_SSE)]);

    const { text, doneCount } = await runDropLoopAt('/v1/responses', inner);

    const data = eventData(expectWellFormedSse(text));
    expect(text).not.toContain('bash');
    expect(text).not.toContain('function_call');
    expect(data.map(d => d.type)).toEqual([
      'response.created', 'response.output_item.added', 'response.content_part.added', 'response.output_text.delta',
      'response.output_item.done', 'response.completed',
    ]);
    const closing = data[5]!.response as { output: { type: string }[]; usage: unknown };
    expect(closing.output.map(o => o.type)).toEqual(['message']);
    expect(closing.usage).toEqual({ input_tokens: 9, output_tokens: 12 });
    expect(bodies()).toHaveLength(1);
    expect(doneCount).toBe(1);
  });

  it('Responses: a turn with a buyer call and an agent call runs the agent call and replays no buyer call', async () => {
    const { inner, bodies } = recordingStreamFake(
      [RESPONSES_MIXED_CALL_SSE, RESPONSES_FINAL_SSE],
      [every37(RESPONSES_MIXED_CALL_SSE), every37(RESPONSES_FINAL_SSE)],
    );

    const { text } = await runDropLoopAt('/v1/responses', inner);

    expect(bodies()).toHaveLength(2);
    const replayed = JSON.stringify(bodies()[1]!.input);
    expect(replayed).toContain('antseed_load_knowledge');
    expect(replayed).toContain('Post daily.');
    expect(replayed).not.toContain('web_fetch');
    expect(text).toContain('Final answer');
    expect(text).not.toContain('web_fetch');
    expect(text).not.toContain('antseed_');
  });
});

// ─── Buyer tools dropped: every way a response can leave the loop ─

const BUYER_CALL_JSON = {
  id: 'msg_9', type: 'message', role: 'assistant', model: 'claude',
  content: [{ type: 'text', text: 'Let me run that.' }, { type: 'tool_use', id: 'toolu_b', name: 'bash', input: { command: 'ls' } }],
  stop_reason: 'tool_use',
  usage: { input_tokens: 9, output_tokens: 12 },
};
const INTERNAL_CALL_JSON = {
  id: 'msg_8', type: 'message', role: 'assistant', model: 'claude',
  content: [{ type: 'tool_use', id: 'toolu_a', name: 'antseed_load_knowledge', input: { name: 'linkedin-posting' } }],
  stop_reason: 'tool_use',
};

function jsonResponse(req: SerializedHttpRequest, body: Record<string, unknown>): SerializedHttpResponse {
  return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) };
}

function expectNoBuyerCall(body: Uint8Array): void {
  const parsed = JSON.parse(decoder.decode(body)) as { content: { type: string }[]; stop_reason: string; usage: unknown };
  expect(parsed.content).toEqual([{ type: 'text', text: 'Let me run that.' }]);
  expect(parsed.stop_reason).toBe('end_turn');
  expect(parsed.usage).toEqual({ input_tokens: 9, output_tokens: 12 });
}

describe('agent loop — buyer tools dropped on every way out', () => {
  it.each([
    ['after the last allowed tool round', 1, [ITER1_SSE, BUYER_CALL_SSE]],
    ['with no tool round allowed', 0, [BUYER_CALL_SSE]],
  ])('streaming: the final call %s is filtered', async (_label, maxIterations, streams) => {
    const { inner } = recordingStreamFake(streams, streams.map(every37));

    const { text, doneCount } = await runDropLoopAt('/v1/messages', inner, { maxIterations });

    const data = eventData(expectWellFormedSse(text));
    expect(text).toContain('Let me run that.');
    expect(text).not.toContain('bash');
    expect(data.filter(d => d.type === 'message_delta').at(-1)!.delta).toEqual({ stop_reason: 'end_turn' });
    expect(text.match(/event: message_start/g)).toHaveLength(1);
    expect(doneCount).toBe(1);
  });

  it('streaming: a final call answered with a JSON body is returned without the buyer call', async () => {
    const stream = streamFake([ITER1_SSE], [[]]);
    let calls = 0;
    const inner: Provider = {
      ...stream,
      handleRequestStream: async (req, callbacks) => (
        calls++ === 0 ? stream.handleRequestStream!(req, callbacks) : jsonResponse(req, BUYER_CALL_JSON)
      ),
    };

    const { response } = await runDropLoopAt('/v1/messages', inner, { maxIterations: 1 });

    expect(calls).toBe(2);
    expectNoBuyerCall(response.body);
  });

  it('streaming: a first call answered with a JSON body is returned without the buyer call', async () => {
    const inner: Provider = {
      ...streamFake([], []),
      handleRequestStream: async (req) => jsonResponse(req, BUYER_CALL_JSON),
    };

    const { response } = await runDropLoopAt('/v1/messages', inner);

    expectNoBuyerCall(response.body);
  });

  it('streaming: the non-streaming fallback after a stream error is filtered', async () => {
    const inner: Provider = {
      ...streamFake([], []),
      handleRequestStream: async () => { throw new Error('stream failed'); },
      handleRequest: async (req) => jsonResponse(req, BUYER_CALL_JSON),
    };

    const { text, response, doneCount } = await runDropLoopAt('/v1/messages', inner);

    expectNoBuyerCall(response.body);
    expectNoBuyerCall(encoder.encode(text)); // what was sent to the buyer as the one chunk
    expect(doneCount).toBe(1);
  });

  it.each([
    ['the first answer', 5, [BUYER_CALL_JSON]],
    ['the final call after the last allowed tool round', 1, [INTERNAL_CALL_JSON, BUYER_CALL_JSON]],
  ])('buffered: %s is filtered', async (_label, maxIterations, answers) => {
    let calls = 0;
    const inner: Provider = {
      ...streamFake([], []),
      handleRequest: async (req) => jsonResponse(req, answers[calls++]!),
    };

    const response = await runAgentLoop(
      inner,
      makeReq(),
      () => ({ definition: DROP_AGENT, tools: [knowledgeTool(KNOWLEDGE)] }),
      { maxIterations },
    );

    expect(calls).toBe(answers.length);
    expectNoBuyerCall(response.body);
  });
});

// ─── One buyer-facing message built from several upstream calls ──

/** Put an Anthropic stream back together the way a client does: blocks keyed by index. */
function assembleByIndex(text: string): { type: string; text: string; name?: string }[] {
  const blocks = new Map<number, { type: string; text: string; name?: string }>();
  for (const d of eventData(expectWellFormedSse(text))) {
    const index = d.index as number;
    if (d.type === 'content_block_start') {
      const block = d.content_block as { type: string; name?: string };
      blocks.set(index, { type: block.type, text: '', ...(block.name ? { name: block.name } : {}) });
    } else if (d.type === 'content_block_delta') {
      const delta = d.delta as { text?: string };
      blocks.get(index)!.text += delta.text ?? '';
    }
  }
  return [...blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block);
}

describe('runAgentLoopStream — block indices across upstream calls', () => {
  it('numbers the blocks of a later call after the ones already sent', async () => {
    const { text } = await runLoop(streamFake([ITER1_SSE, ITER2_SSE], [every37(ITER1_SSE), every37(ITER2_SSE)]));

    const data = eventData(expectWellFormedSse(text));
    expect(data.filter(d => d.type === 'content_block_start').map(d => d.index)).toEqual([0, 1]);
    expect(data.filter(d => d.type === 'content_block_stop').map(d => d.index)).toEqual([0, 1]);
    expect(assembleByIndex(text)).toEqual([
      { type: 'text', text: 'Hello buyer' },
      { type: 'text', text: 'Final answer' },
    ]);
  });

  it('keeps both texts of a turn that continued after a dropped buyer call', async () => {
    const { inner } = recordingStreamFake([MIXED_CALL_SSE, ITER2_SSE], [every37(MIXED_CALL_SSE), every37(ITER2_SSE)]);

    const { text } = await runDropLoop(inner);

    expect(assembleByIndex(text)).toEqual([
      { type: 'text', text: 'Checking. ' },
      { type: 'text', text: 'Final answer' },
    ]);
  });

  it('continues the numbering into the final call after the last allowed tool round', async () => {
    const buyer = collectBuyerStream();
    await runAgentLoopStream(
      streamFake([ITER1_SSE, ITER1_SSE, ITER2_SSE], [[], [], []]),
      makeReq(),
      () => ({ definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] }),
      buyer.callbacks,
      { maxIterations: 2 },
    );

    expect(assembleByIndex(buyer.text()).map(b => b.text)).toEqual(['Hello buyer', 'Hello buyer', 'Final answer']);
  });

  it('leaves a single upstream call byte for byte', async () => {
    const { text } = await runLoop(streamFake([ITER2_SSE], [every37(ITER2_SSE)]));
    expect(text).toBe(ITER2_SSE);
  });
});

// ─── The final call: no tool runs after it ───────────────────────

describe('runAgentLoopStream — the final call after the last allowed tool round', () => {
  it.each([
    ['buyer tools allowed', { ...AGENT, buyerTools: 'allow' as const }],
    ['buyer tools dropped', DROP_AGENT],
  ])('does not send the buyer an agent tool call it cannot answer (%s)', async (_label, definition) => {
    const buyer = collectBuyerStream();
    await runAgentLoopStream(
      streamFake([ITER1_SSE, ITER1_SSE], [every37(ITER1_SSE), every37(ITER1_SSE)]),
      makeReq(),
      () => ({ definition, tools: [knowledgeTool(KNOWLEDGE)] }),
      buyer.callbacks,
      { maxIterations: 1 },
    );

    const text = buyer.text();
    const data = eventData(expectWellFormedSse(text));
    expect(text).not.toContain('antseed_');
    expect(assembleByIndex(text)).toEqual([{ type: 'text', text: 'Hello buyer' }, { type: 'text', text: 'Hello buyer' }]);
    // The stream still ends properly, as a finished turn.
    expect(data.slice(-2)).toEqual([{ type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }]);
    expect(buyer.doneCount()).toBe(1);
  });

  it('with buyer tools allowed, still sends the buyer a call to the buyer\'s own tool', async () => {
    const buyer = collectBuyerStream();
    await runAgentLoopStream(
      streamFake([ITER1_SSE, BUYER_CALL_SSE], [[], []]),
      makeReq(),
      () => ({ definition: { ...AGENT, buyerTools: 'allow' as const }, tools: [knowledgeTool(KNOWLEDGE)] }),
      buyer.callbacks,
      { maxIterations: 1 },
    );

    const blocks = assembleByIndex(buyer.text());
    expect(blocks.map(b => b.name ?? b.text)).toEqual(['Hello buyer', 'Let me run that.', 'bash']);
    expect(eventData(expectWellFormedSse(buyer.text())).at(-2)).toMatchObject({ delta: { stop_reason: 'tool_use' } });
  });

  it('a final call answered with a JSON body is returned without the agent tool call', async () => {
    const stream = streamFake([ITER1_SSE], [[]]);
    let calls = 0;
    const inner: Provider = {
      ...stream,
      handleRequestStream: async (req, callbacks) => (
        calls++ === 0 ? stream.handleRequestStream!(req, callbacks) : jsonResponse(req, INTERNAL_CALL_JSON)
      ),
    };
    const buyer = collectBuyerStream();

    const response = await runAgentLoopStream(
      inner,
      makeReq(),
      () => ({ definition: { ...AGENT, buyerTools: 'allow' as const }, tools: [knowledgeTool(KNOWLEDGE)] }),
      buyer.callbacks,
      { maxIterations: 1 },
    );

    const body = JSON.parse(decoder.decode(response.body)) as { content: unknown[]; stop_reason: string };
    expect(body.content).toEqual([{ type: 'text', text: UNFINISHED_ANSWER_NOTICE }]);
    expect(body.stop_reason).toBe('end_turn');
  });
});

// ─── A turn that was only a dropped buyer call ───────────────────

const ONLY_BUYER_CALL_SSE = [
  sse('message_start', { type: 'message_start', message: { id: 'msg_1', model: 'claude' } }),
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_b', name: 'bash', input: {} } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command": "ls"}' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
  sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } }),
  sse('message_stop', { type: 'message_stop' }),
].join('');

describe('agent loop — a turn that was only a dropped buyer call is not an empty answer', () => {
  it('streaming (Anthropic): the buyer reads the notice', async () => {
    const { inner } = recordingStreamFake([ONLY_BUYER_CALL_SSE], [every37(ONLY_BUYER_CALL_SSE)]);

    const { text, doneCount } = await runDropLoop(inner);

    expect(assembleByIndex(text)).toEqual([{ type: 'text', text: DROPPED_TOOL_CALL_NOTICE }]);
    expect(eventData(expectWellFormedSse(text)).at(-2)).toEqual({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } });
    expect(doneCount).toBe(1);
  });

  it('streaming (Chat Completions, Responses): the buyer reads the notice', async () => {
    const chat = chatCall(0, 'call_b', 'bash', '{"command":"ls"}') + chatChunk({}, 'tool_calls') + 'data: [DONE]\n\n';
    const chatOut = await runDropLoopAt('/v1/chat/completions', recordingStreamFake([chat], [every37(chat)]).inner);
    expect(chatOut.text).toContain(JSON.stringify(DROPPED_TOOL_CALL_NOTICE));
    expect(chatOut.text).not.toContain('bash');

    const responses = responsesStream([responsesCall('call_b', 'bash', '{"command":"ls"}')]);
    const responsesOut = await runDropLoopAt('/v1/responses', recordingStreamFake([responses], [every37(responses)]).inner);
    const closing = eventData(expectWellFormedSse(responsesOut.text)).at(-1)!.response as { output: { type: string }[] };
    expect(closing.output.map(o => o.type)).toEqual(['message']);
    expect(responsesOut.text).toContain(JSON.stringify(DROPPED_TOOL_CALL_NOTICE));
    expect(responsesOut.text).not.toContain('bash');
  });

  it('buffered: the buyer reads the notice', async () => {
    const onlyCall = { ...BUYER_CALL_JSON, content: [BUYER_CALL_JSON.content[1]!] };
    const inner: Provider = { ...streamFake([], []), handleRequest: async (req) => jsonResponse(req, onlyCall) };

    const response = await runAgentLoop(inner, makeReq(), () => ({ definition: DROP_AGENT, tools: [knowledgeTool(KNOWLEDGE)] }));

    const body = JSON.parse(decoder.decode(response.body)) as { content: unknown[]; stop_reason: string };
    expect(body.content).toEqual([{ type: 'text', text: DROPPED_TOOL_CALL_NOTICE }]);
    expect(body.stop_reason).toBe('end_turn');
  });
});

// ─── Responses input given as a string ───────────────────────────

describe('agent loop — a Responses request whose input is a string', () => {
  const QUESTION = 'What should I post this week?';
  const internalCall = responsesCall('call_a', 'antseed_load_knowledge', '{"name":"linkedin-posting"}');
  const expectQuestionAndResult = (input: unknown): void => {
    const items = input as Record<string, unknown>[];
    expect(items[0]).toEqual({ role: 'user', content: QUESTION });
    expect(items.map(item => item.type)).toEqual([undefined, 'function_call', 'function_call_output']);
    expect(items[2]!.call_id).toBe('call_a');
  };

  it('streaming: the call after a tool round still carries the question', async () => {
    const first = responsesStream([internalCall]);
    const { inner, bodies } = recordingStreamFake([first, RESPONSES_FINAL_SSE], [every37(first), every37(RESPONSES_FINAL_SSE)]);
    const buyer = collectBuyerStream();

    await runAgentLoopStream(
      inner,
      { ...makeReq(), path: '/v1/responses', body: encoder.encode(JSON.stringify({ model: 'gpt', input: QUESTION })) },
      () => ({ definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] }),
      buyer.callbacks,
    );

    expect(bodies()).toHaveLength(2);
    expect(bodies()[0]!.input).toBe(QUESTION);
    expectQuestionAndResult(bodies()[1]!.input);
    expect(buyer.text()).toContain('Final answer');
  });

  it('buffered: the call after a tool round still carries the question', async () => {
    const bodies: Record<string, unknown>[] = [];
    const answers = [{ object: 'response', output: [internalCall] }, { object: 'response', output: [responsesMessage('Final answer')] }];
    const inner: Provider = {
      ...streamFake([], []),
      handleRequest: async (req) => {
        bodies.push(JSON.parse(decoder.decode(req.body)) as Record<string, unknown>);
        return jsonResponse(req, answers[bodies.length - 1]!);
      },
    };

    await runAgentLoop(
      inner,
      { ...makeReq(), path: '/v1/responses', body: encoder.encode(JSON.stringify({ model: 'gpt', input: QUESTION })) },
      () => ({ definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] }),
    );

    expect(bodies).toHaveLength(2);
    expectQuestionAndResult(bodies[1]!.input);
  });
});

// ─── A Chat Completions custom tool call ─────────────────────────

describe('runAgentLoopStream — a Chat Completions custom tool call with buyer tools dropped', () => {
  it('never reaches the buyer, and the turn ends', async () => {
    const stream = chatChunk({ role: 'assistant', content: 'Let me run that.' })
      + chatChunk({ tool_calls: [{ index: 0, id: 'call_c', type: 'custom', custom: { name: 'shell', input: '' } }] })
      + chatChunk({ tool_calls: [{ index: 0, custom: { input: 'ls -la' } }] })
      + chatChunk({}, 'tool_calls') + 'data: [DONE]\n\n';

    const { text, doneCount } = await runDropLoopAt('/v1/chat/completions', recordingStreamFake([stream], [every37(stream)]).inner);

    expect(text).toContain('Let me run that.');
    expect(text).not.toContain('custom');
    expect(text).not.toContain('ls -la');
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).not.toContain('"finish_reason":"tool_calls"');
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(doneCount).toBe(1);
  });

  it('a final call answered with a JSON body is returned without it', async () => {
    const json = { choices: [{ index: 0, message: { role: 'assistant', content: 'Sure.', tool_calls: [{ id: 'call_c', type: 'custom', custom: { name: 'shell', input: 'ls' } }] }, finish_reason: 'tool_calls' }] };
    const inner: Provider = { ...streamFake([], []), handleRequestStream: async (req) => jsonResponse(req, json) };

    const { response } = await runDropLoopAt('/v1/chat/completions', inner, { maxIterations: 0 });

    const choice = (JSON.parse(decoder.decode(response.body)) as { choices: { message: Record<string, unknown>; finish_reason: string }[] }).choices[0]!;
    expect(choice.message).toEqual({ role: 'assistant', content: 'Sure.' });
    expect(choice.finish_reason).toBe('stop');
  });
});

// ─── The tool-round limit reached with nothing to read ───────────

const ONLY_INTERNAL_CALL_SSE = [
  sse('message_start', { type: 'message_start', message: { id: 'msg_1', model: 'claude' } }),
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_a', name: 'antseed_load_knowledge', input: {} } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"name": "linkedin-posting"}' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
  sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } }),
  sse('message_stop', { type: 'message_stop' }),
].join('');

describe('agent loop — the last allowed call answers with only an agent tool call', () => {
  it.each([
    ['buyer tools allowed', { ...AGENT, buyerTools: 'allow' as const }],
    ['buyer tools dropped', DROP_AGENT],
  ])('streaming: the buyer reads the unfinished-answer notice (%s)', async (_label, definition) => {
    const buyer = collectBuyerStream();
    await runAgentLoopStream(
      streamFake([ONLY_INTERNAL_CALL_SSE, ONLY_INTERNAL_CALL_SSE], [every37(ONLY_INTERNAL_CALL_SSE), every37(ONLY_INTERNAL_CALL_SSE)]),
      makeReq(),
      () => ({ definition, tools: [knowledgeTool(KNOWLEDGE)] }),
      buyer.callbacks,
      { maxIterations: 1 },
    );

    const text = buyer.text();
    expect(text).not.toContain('antseed_');
    expect(assembleByIndex(text)).toEqual([{ type: 'text', text: UNFINISHED_ANSWER_NOTICE }]);
    expect(eventData(expectWellFormedSse(text)).slice(-2)).toEqual([
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } },
      { type: 'message_stop' },
    ]);
    expect(buyer.doneCount()).toBe(1);
  });

  it('buffered: the buyer reads the unfinished-answer notice', async () => {
    const inner: Provider = { ...streamFake([], []), handleRequest: async (req) => jsonResponse(req, INTERNAL_CALL_JSON) };

    const response = await runAgentLoop(inner, makeReq(), () => ({ definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] }), { maxIterations: 1 });

    const body = JSON.parse(decoder.decode(response.body)) as { content: unknown[]; stop_reason: string };
    expect(body.content).toEqual([{ type: 'text', text: UNFINISHED_ANSWER_NOTICE }]);
    expect(body.stop_reason).toBe('end_turn');
  });
});
