import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sellerLaneRefusalErrorOf } from '../../node/src/health/self-health-error.js';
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

  it('throws on a buffered 429 lane refusal during a streamed tool follow-up once headers are sent', async () => {
    let call = 0;
    const busy429 = (requestId: string): SerializedHttpResponse => ({
      requestId,
      statusCode: 429,
      headers: { 'content-type': 'application/json', 'x-antseed-lane-refusal': 'cold_full' },
      body: encoder.encode(JSON.stringify({ error: { type: 'seller_busy', code: 'seller_busy', message: 'Max concurrency reached' } })),
    });
    const inner: Provider = {
      name: 'fake',
      services: ['claude-sonnet-4-5-20250929'],
      pricing: { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } },
      maxConcurrency: 1,
      getCapacity: () => ({ current: 0, max: 1 }),
      handleRequest: async () => { throw new Error('unexpected non-streaming call'); },
      handleRequestStream: async (req, callbacks) => {
        call += 1;
        if (call === 1) {
          callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
          callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(ITER1_SSE), done: true });
          return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: encoder.encode(ITER1_SSE) };
        }
        // Buffered non-streaming lane 429: resolves without calling stream callbacks.
        return busy429(req.requestId);
      },
    };
    const resolved = { definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] };
    // Mid-loop tool follow-up refusal (maxIterations=5) throws SellerLaneRefusalError.
    await expect(runAgentLoopStream(inner, makeReq(), () => resolved, {
      onResponseStart: () => {},
      onResponseChunk: () => {},
    }, { maxIterations: 5 })).rejects.toMatchObject({ name: 'SellerLaneRefusalError', laneRefusal: 'cold_full' });

    // Final call refusal after maxIterations=1 throws SellerLaneRefusalError.
    call = 0;
    await expect(runAgentLoopStream(inner, makeReq(), () => resolved, {
      onResponseStart: () => {},
      onResponseChunk: () => {},
    }, { maxIterations: 1 })).rejects.toMatchObject({ name: 'SellerLaneRefusalError', laneRefusal: 'cold_full' });

    // First-iteration buffered 429 before headers are sent: preserved as plain 429 response.
    let started = false;
    const firstBusyInner: Provider = {
      ...inner,
      handleRequestStream: async (req) => busy429(req.requestId),
    };
    const plain = await runAgentLoopStream(firstBusyInner, makeReq(), () => resolved, {
      onResponseStart: () => { started = true; },
      onResponseChunk: () => {},
    });
    expect(started).toBe(false);
    expect(plain.statusCode).toBe(429);
    expect(plain.headers['x-antseed-lane-refusal']).toBe('cold_full');
  });

  it('returns iteration-1 error responses that call onResponseStart (held 429, 404 JSON, streamed 500) without throwing', async () => {
    const resolved = { definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] };
    for (const [statusCode, contentType] of [
      [429, 'text/event-stream'],
      [404, 'application/json'],
      [500, 'text/event-stream'],
    ] as const) {
      const inner: Provider = {
        name: 'fake',
        services: ['claude-sonnet-4-5-20250929'],
        pricing: { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } },
        maxConcurrency: 1,
        getCapacity: () => ({ current: 0, max: 1 }),
        handleRequest: async () => { throw new Error('unexpected non-streaming call'); },
        handleRequestStream: async (req, callbacks) => {
          const res: SerializedHttpResponse = {
            requestId: req.requestId,
            statusCode,
            headers: { 'content-type': contentType },
            body: encoder.encode(JSON.stringify({ error: { message: `status ${statusCode}` } })),
          };
          callbacks.onResponseStart(res);
          callbacks.onResponseChunk({ requestId: req.requestId, data: res.body, done: true });
          return res;
        },
      };
      const result = await runAgentLoopStream(inner, makeReq(), () => resolved, {
        onResponseStart: () => {},
        onResponseChunk: () => {},
      });
      expect(result.statusCode).toBe(statusCode);
    }
  });

  it('keeps @antseed/node imports type-only while producing errors recognized by sellerLaneRefusalErrorOf, and forwards signal in buffered runAgentLoop', async () => {
    const src = readFileSync(fileURLToPath(new URL('./agent-loop.ts', import.meta.url)), 'utf8');
    expect(src).not.toMatch(/import\s+(?!type\b)[^;]*from\s+['"]@antseed\/node['"]/);

    let call = 0;
    const inner: Provider = {
      name: 'fake',
      services: ['claude-sonnet-4-5-20250929'],
      pricing: { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } },
      maxConcurrency: 1,
      getCapacity: () => ({ current: 0, max: 1 }),
      handleRequest: vi.fn(async (req) => ({
        requestId: req.requestId, statusCode: 200, headers: {}, body: encoder.encode('{}'),
      })),
      handleRequestStream: async (req, callbacks) => {
        call += 1;
        if (call === 1) {
          callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
          callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(ITER1_SSE), done: true });
          return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: encoder.encode(ITER1_SSE) };
        }
        return { requestId: req.requestId, statusCode: 429, headers: { 'x-antseed-lane-refusal': 'warm_full' }, body: new Uint8Array(0) };
      },
    };
    const resolved = { definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] };
    const err = await runAgentLoopStream(inner, makeReq(), () => resolved, {
      onResponseStart: () => {},
      onResponseChunk: () => {},
    }).catch((e: unknown) => e);
    expect(sellerLaneRefusalErrorOf(err)).toBe('warm_full');

    const ac = new AbortController();
    await runAgentLoop(inner, makeReq(), () => resolved, undefined, ac.signal);
    expect(inner.handleRequest).toHaveBeenCalledWith(expect.anything(), ac.signal);
  });

  it('finishes the answer of a buyer that leaves after the first call, so it is still billed', async () => {
    const ac = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    const answers = [ITER1_SSE, ITER2_SSE];
    const inner: Provider = {
      name: 'fake',
      services: ['claude-sonnet-4-5-20250929'],
      pricing: { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } },
      maxConcurrency: 1,
      getCapacity: () => ({ current: 0, max: 1 }),
      handleRequest: async () => { throw new Error('unexpected non-streaming call'); },
      handleRequestStream: async (req, callbacks) => {
        // As the relay does: a request whose buyer is gone never starts.
        if (callbacks.signal?.aborted) throw Object.assign(new Error('Request cancelled: buyer disconnected'), { name: 'AbortError' });
        signals.push(callbacks.signal);
        const body = encoder.encode(answers.shift()!);
        const res = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body };
        callbacks.onResponseStart({ ...res, body: new Uint8Array(0) });
        callbacks.onResponseChunk({ requestId: req.requestId, data: body, done: true });
        ac.abort();
        return res;
      },
    };
    const resolved = { definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] };
    const response = await runAgentLoopStream(inner, makeReq(), () => resolved, {
      signal: ac.signal, onResponseStart: () => {}, onResponseChunk: () => {},
    });
    expect(response.statusCode).toBe(200);
    expect(signals).toEqual([ac.signal, undefined]);
  });

  it('passes the signal to the only call when maxIterations is 0, and not to the last call after others', async () => {
    const ac = new AbortController();
    const resolved = { definition: AGENT, tools: [knowledgeTool(KNOWLEDGE)] };
    const run = async (maxIterations: number) => {
      const signals: { buffered: unknown[]; streamed: unknown[] } = { buffered: [], streamed: [] };
      const answer = (requestId: string, body: string) => ({ requestId, statusCode: 200, headers: {}, body: encoder.encode(body) });
      const toolCall = { content: [{ type: 'tool_use', id: 't1', name: 'antseed_load_knowledge', input: { name: 'intro' } }], stop_reason: 'tool_use' };
      const inner: Provider = {
        name: 'fake',
        services: ['claude-sonnet-4-5-20250929'],
        pricing: { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } },
        maxConcurrency: 1,
        getCapacity: () => ({ current: 0, max: 1 }),
        handleRequest: async (req, signal) => {
          signals.buffered.push(signal);
          return answer(req.requestId, JSON.stringify(toolCall));
        },
        handleRequestStream: async (req, callbacks) => {
          signals.streamed.push(callbacks.signal);
          return answer(req.requestId, ITER1_SSE);
        },
      };
      await runAgentLoop(inner, makeReq(), () => resolved, { maxIterations }, ac.signal);
      await runAgentLoopStream(inner, makeReq(), () => resolved, {
        signal: ac.signal, onResponseStart: () => {}, onResponseChunk: () => {},
      }, { maxIterations });
      return signals;
    };
    expect(await run(0)).toEqual({ buffered: [ac.signal], streamed: [ac.signal] });
    expect(await run(1)).toEqual({ buffered: [ac.signal, undefined], streamed: [ac.signal, undefined] });
  });
});
