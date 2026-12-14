/**
 * What a seller tells a provider about an answer's delivery
 * (Provider.onResponseDelivered): only an end that went out on the buyer's
 * connection, and then left this machine, reached the buyer. A colony pool
 * tells its worker the answer is owed on this word alone.
 */
import { describe, expect, it, vi } from 'vitest';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { decodeHttpResponse, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { ConnectionState } from '../src/types/connection.js';
import { MessageType } from '../src/types/protocol.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import { VerificationMux } from '../src/verification/index.js';

const encoder = new TextEncoder();
const USAGE = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

type Kind = 'buffered' | 'streamed';

/**
 * A provider that answers in full, as a colony pool does once the worker's
 * answer, end included, is in; `beforeReturn` runs between that and handing
 * the answer to the seller.
 */
function makeProvider(kind: Kind, beforeReturn: () => void = () => {}) {
  const delivered: Array<{ request: SerializedHttpRequest; delivered: boolean }> = [];
  const provider: Provider = {
    name: 'pool',
    services: ['test-model'],
    pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    maxConcurrency: 4,
    getCapacity: () => ({ current: 0, max: 4 }),
    handleRequest: async () => { throw new Error('unused'); },
    handleRequestStream: async (request, callbacks) => {
      if (kind === 'buffered') {
        beforeReturn();
        return {
          requestId: request.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: encoder.encode(JSON.stringify({ choices: [{ message: { content: 'answer' } }], usage: USAGE })),
        };
      }
      const headers = { 'content-type': 'text/event-stream' };
      const events = `data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: {"choices":[],"usage":${JSON.stringify(USAGE)}}\n\ndata: [DONE]\n\n`;
      callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array(0) });
      await callbacks.onResponseChunk({ requestId: request.requestId, data: encoder.encode(events), done: false });
      await callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
      beforeReturn();
      return { requestId: request.requestId, statusCode: 200, headers, body: encoder.encode(events) };
    },
    onResponseDelivered: (request, wasDelivered) => { delivered.push({ request, delivered: wasDelivered }); },
  };
  return { provider, delivered };
}

/** `holdFlush`: the flush the seller waits on stays pending until the test calls `releaseFlush`. */
function serve(kind: Kind, opts: { dropBeforeEnd?: boolean; flushed?: boolean; holdFlush?: boolean } = {}) {
  let state = ConnectionState.Open;
  const frames: Uint8Array[] = [];
  // How many ends were queued when the seller asked for the flush: the flush covers only those.
  let endsAtFlush: number | null = null;
  let releaseFlush: (flushed: boolean) => void = () => {};
  const flush = new Promise<boolean>((resolve) => { releaseFlush = resolve; });
  const conn = {
    get state() { return state; },
    send(frame: Uint8Array) {
      if (state !== ConnectionState.Open) throw new Error('connection closed');
      frames.push(frame);
    },
    whenFlushed: vi.fn(() => {
      endsAtFlush = endsSent();
      if (!opts.holdFlush) releaseFlush(opts.flushed ?? true);
      return flush;
    }),
    on() {},
    off() {},
    hasRemoteCapability: () => false,
    remoteAddress: '203.0.113.7',
  };
  // The buyer leaves after the provider has the whole answer, before the seller writes its end.
  const { provider, delivered } = makeProvider(kind, () => { if (opts.dropBeforeEnd) state = ConnectionState.Closed; });
  const handler = new SellerRequestHandler({
    identity: identityFromPrivateKeyHex('11'.repeat(32)),
    providers: [provider],
    sellerPaymentManager: null,
    sessionTracker: null,
    channelsClient: null,
    announcer: null,
    emit: () => true,
  });
  const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as never;
  const { mux } = handler.handleConnection(conn as never, '22'.repeat(20), paymentMux, new VerificationMux(conn as never));
  const done = mux.handleFrame({
    type: MessageType.HttpRequest,
    messageId: 1,
    payload: encodeHttpRequest({
      requestId: `req-${kind}`,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ model: 'test-model', stream: kind === 'streamed', messages: [{ role: 'user', content: 'hi' }] })),
    }),
  });
  function endsSent(): number {
    return frames
    .map((frame) => decodeFrame(frame)!.message!.type)
      .filter((type) => type === (kind === 'buffered' ? MessageType.HttpResponse : MessageType.HttpResponseEnd)).length;
  }
  return { done, delivered, endsSent, conn, endsAtFlush: () => endsAtFlush, releaseFlush: (flushed: boolean) => releaseFlush(flushed) };
}

describe('seller answer delivery', () => {
  for (const kind of ['buffered', 'streamed'] as const) {
    it(`tells the provider a ${kind} answer reached the buyer once its end left this machine`, async () => {
      const { done, delivered, endsSent, conn, endsAtFlush, releaseFlush } = serve(kind, { holdFlush: true });
      await vi.waitFor(() => expect(conn.whenFlushed).toHaveBeenCalledOnce());
      // The seller asked for the flush only once the end was queued, so the flush covers it.
      expect(endsAtFlush()).toBe(1);
      // Not delivered while the end may still be queued here.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(delivered).toHaveLength(0);
      releaseFlush(true);
      await done;
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect(delivered[0]!.delivered).toBe(true);
      expect(delivered[0]!.request.requestId).toBe(`req-${kind}`);
      expect(endsSent()).toBe(1);
      expect(conn.whenFlushed).toHaveBeenCalledOnce();
    });

    it(`tells the provider a ${kind} answer did not reach a buyer that left before the seller wrote its end`, async () => {
      const { done, delivered, endsSent, conn } = serve(kind, { dropBeforeEnd: true });
      await done;
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect(delivered[0]!.delivered).toBe(false);
      expect(endsSent()).toBe(0);
      expect(conn.whenFlushed).not.toHaveBeenCalled();
    });

    it(`tells the provider a ${kind} answer did not reach the buyer when its connection ended before the end left this machine`, async () => {
      const { done, delivered, endsSent, endsAtFlush } = serve(kind, { flushed: false });
      await done;
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect(delivered[0]!.delivered).toBe(false);
      expect(endsSent()).toBe(1);
      expect(endsAtFlush()).toBe(1);
    });
  }
});

describe('seller data answer delivery', () => {
  /** A data call whose provider answers with `body` under `headers`; the node relays it or refuses it. */
  async function serveData(headers: Record<string, string>, body: Uint8Array, statusCode = 200, path = '/v1/data/flights/export') {
    const delivered: boolean[] = [];
    const provider: Provider = {
      name: 'api402',
      services: ['flights'],
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      serviceApiProtocols: { flights: ['http-402'] },
      serviceUnitBillingModels: { flights: { 'http-402': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.005 }] } } },
      maxConcurrency: 4,
      getCapacity: () => ({ current: 0, max: 4 }),
      handleRequest: async (request) => ({ requestId: request.requestId, statusCode, headers, body }),
      onResponseDelivered: (_request, wasDelivered) => { delivered.push(wasDelivered); },
    };
    const frames: Uint8Array[] = [];
    const conn = {
      state: ConnectionState.Open,
      send(frame: Uint8Array) { frames.push(frame); },
      whenFlushed: vi.fn(async () => true),
      on() {},
      off() {},
      hasRemoteCapability: () => false,
      remoteAddress: '203.0.113.7',
    };
    const handler = new SellerRequestHandler({
      identity: identityFromPrivateKeyHex('11'.repeat(32)),
      providers: [provider],
      sellerPaymentManager: null,
      sessionTracker: null,
      channelsClient: null,
      announcer: null,
      emit: () => true,
    });
    const { mux } = handler.handleConnection(conn as never, '22'.repeat(20), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as never, new VerificationMux(conn as never));
    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: 1,
      payload: encodeHttpRequest({ requestId: 'req-data', method: 'GET', path, headers: {}, body: new Uint8Array() }),
    });
    const statuses = frames
      .map((frame) => decodeFrame(frame)!.message!)
      .filter((message) => message.type === MessageType.HttpResponse)
      .map((message) => decodeHttpResponse(message.payload).statusCode);
    return { delivered, statuses };
  }

  it('tells the provider its answer did not reach the buyer when the node sent its own refusal instead', async () => {
    // Labelled gzip but not gzip: the node answers 502 itself, and none of the provider's answer goes out.
    const refused = await serveData({ 'content-type': 'application/json', 'content-encoding': 'gzip' }, encoder.encode('not gzip'));
    expect(refused.statuses).toEqual([502]);
    await vi.waitFor(() => expect(refused.delivered).toEqual([false]));

    const relayed = await serveData({ 'content-type': 'application/json' }, encoder.encode('{"rows":[]}'));
    expect(relayed.statuses).toEqual([200]);
    await vi.waitFor(() => expect(relayed.delivered).toEqual([true]));
  });

  it("logs a data call's method, status and sizes, never its path, query or the API's error text", async () => {
    // Whatever the runner inherited: debug on, content-free mode off, no log filter.
    vi.stubEnv('ANTSEED_DEBUG', '1');
    vi.stubEnv('ANTSEED_CONTENT_FREE_LOGS', '');
    vi.stubEnv('ANTSEED_LOG_FILTER', '');
    vi.stubEnv('ANTSEED_DEBUG_FILTER', '');
    const lines: string[] = [];
    const capture = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    const log = vi.spyOn(console, 'log').mockImplementation(capture);
    const warn = vi.spyOn(console, 'warn').mockImplementation(capture);
    try {
      const answer = await serveData(
        { 'content-type': 'application/json' },
        encoder.encode('{"error":{"message":"no booking SENTINEL_ERROR"}}'),
        404,
        '/v1/data/flights/bookings/SENTINEL_PATH?passport=SENTINEL_QUERY',
      );
      expect(answer.statuses).toEqual([404]);
      // Logging was on: the request and the error answer are both there, by size.
      expect(lines.some((line) => line.includes('Received request: GET /v1/data/flights/'))).toBe(true);
      expect(lines.some((line) => line.includes('Provider error response: status=404'))).toBe(true);
      expect(lines.filter((line) => line.includes('SENTINEL'))).toEqual([]);
    } finally {
      log.mockRestore();
      warn.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
