import { describe, expect, it, vi } from 'vitest';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { AntseedNode } from '../src/node.js';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import { encodeHttpRequest, decodeHttpResponse } from '../src/proxy/request-codec.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { MessageType } from '../src/types/protocol.js';
import { PeerConnection } from '../src/p2p/connection-manager.js';
import { MeteringStorage } from '../src/metering/storage.js';
import { METERING_RETENTION_STARTUP_DELAY_MS, MeteringRetention } from '../src/metering/retention.js';

function harness(paymentOverrides: Record<string, unknown> = {}, sessionTracker: unknown = null, connection: Record<string, unknown> = {}) {
  let finish!: () => void;
  let callbacks!: ProviderStreamCallbacks;
  const body = new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: 2, completion_tokens: 3 } }));
  const provider: Provider = {
    name: 'openai', services: ['model'], maxConcurrency: 10,
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
    getCapacity: () => ({ current: 0, max: 10 }),
    handleRequest: vi.fn(),
    onResponseDelivered: vi.fn(),
    handleRequestStream: vi.fn(async (request, streamCallbacks) => {
      callbacks = streamCallbacks;
      callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() });
      await new Promise<void>((resolve) => { finish = resolve; });
      callbacks.onResponseChunk({ requestId: request.requestId, data: body, done: true });
      return { requestId: request.requestId, statusCode: 200, headers: {}, body };
    }),
  };
  const frames: Uint8Array[] = [];
  const recordSpend = vi.fn();
  const sendNeedAuth = vi.fn();
  const payments = {
    hasSession: () => true, getChannelByPeer: () => ({ sessionId: 'channel', authMax: '1000000' }),
    getAcceptedCumulative: () => 0n, getCumulativeSpend: () => 0n, getEffectiveReserveMax: () => 1_000_000n, getReserveMax: () => 1_000_000n,
    waitForPendingAuths: async () => {}, isChannelBlocked: () => false, hasClosingChannel: () => false,
    beginBillableRequest: vi.fn(), endBillableRequest: vi.fn(), recordSpend, getOneOffChannelForRequest: () => null, closeUnacceptedOneOffs: () => {},
    ...paymentOverrides,
  };
  const handler = new SellerRequestHandler({
    identity: { peerId: 'a'.repeat(40) } as any, providers: [provider],
    sellerPaymentManager: payments as any, channelsClient: {} as any, sessionTracker: sessionTracker as any, announcer: null, emit: () => false,
  });
  const { mux } = handler.handleConnection({ send: (frame: Uint8Array) => frames.push(frame), hasRemoteCapability: () => false, ...connection } as any,
    'b'.repeat(40), { sendNeedAuth } as any, {} as any);
  const send = (requestId: string, path = '/v1/chat/completions') => mux.handleFrame({
    type: MessageType.HttpRequest, messageId: 1,
    payload: encodeHttpRequest({ requestId, method: 'POST', path, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'model', stream: true })) }),
  });
  return { provider, payments: payments as Record<string, any>, handler, send, frames, recordSpend, sendNeedAuth, finish: () => finish(), started: () => Boolean(finish) };
}

describe('seller graceful shutdown', () => {
  it('finishes an active stream while rejecting new requests during drain', async () => {
    const state = harness();
    state.send('running');
    await vi.waitFor(() => expect(state.started()).toBe(true));
    let drained = false;
    const draining = state.handler.drain(1000).then((completed) => { drained = completed; });
    state.send('rejected');
    await vi.waitFor(() => expect(state.frames.length).toBe(2));
    const rejected = decodeHttpResponse(decodeFrame(state.frames[1]!)!.message.payload);
    expect(rejected.statusCode).toBe(503);
    expect(JSON.parse(new TextDecoder().decode(rejected.body)).error.code).toBe('seller_shutting_down');
    expect(drained).toBe(false);
    state.finish();
    await draining;
    expect(drained).toBe(true);
    expect(state.recordSpend).toHaveBeenCalledWith('channel', 8n, { inputTokens: 2, outputTokens: 3 });
    expect(state.sendNeedAuth).toHaveBeenCalledOnce();
    expect(state.provider.handleRequestStream).toHaveBeenCalledOnce();
    expect(state.frames).toHaveLength(3);
  });

  it('refuses at once a request still waiting for its payment, which the provider never saw', async () => {
    const state = harness({
      getAcceptedCumulative: () => 100n, getCumulativeSpend: () => 100n, getEffectiveReserveMax: () => 100n,
      isTopUpRunning: () => true, waitForTopUp: vi.fn(() => new Promise(() => {})), refreshReserveMaxFromChain: vi.fn(),
    });
    state.send('parked');
    await vi.waitFor(() => expect(state.payments.waitForTopUp).toHaveBeenCalled());

    expect(await state.handler.drain(1000)).toBe(true);
    expect(state.frames).toHaveLength(1);
    const refused = decodeHttpResponse(decodeFrame(state.frames[0]!)!.message.payload);
    expect(refused.statusCode).toBe(503);
    expect(JSON.parse(new TextDecoder().decode(refused.body)).error.code).toBe('seller_shutting_down');
    expect(state.payments.refreshReserveMaxFromChain).not.toHaveBeenCalled();
    expect(state.provider.handleRequestStream).not.toHaveBeenCalled();
  });

  it('times out a stuck provider without allowing late frames or billing', async () => {
    const state = harness();
    state.send('stuck');
    await vi.waitFor(() => expect(state.started()).toBe(true));
    expect(await state.handler.drain(5)).toBe(false);
    const count = state.frames.length;
    state.finish();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(state.frames).toHaveLength(count);
    expect(state.recordSpend).not.toHaveBeenCalled();
    expect(state.provider.onResponseDelivered).toHaveBeenCalledOnce();
    expect(state.provider.onResponseDelivered).toHaveBeenCalledWith(expect.anything(), false);
  });

  it('sends no more of a compaction and bills nothing once the deadline passed between two of its chunks', async () => {
    let writable!: () => void;
    const whenWritable = vi.fn(() => new Promise<void>((resolve) => { writable = resolve; }));
    const state = harness({}, null, { whenWritable });
    const body = new TextEncoder().encode(JSON.stringify({ output: 'a'.repeat(200 * 1024), usage: { input_tokens: 2, output_tokens: 3 } }));
    Object.assign(state.provider, {
      serviceApiProtocols: { model: ['openai-responses'] },
      handleRequestStream: undefined,
      handleRequest: async (request: { requestId: string }) => ({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body }),
    });
    const served = state.send('compaction', '/v1/responses/compact');
    await vi.waitFor(() => expect(whenWritable).toHaveBeenCalledOnce());
    expect(await state.handler.drain(5)).toBe(false);
    const count = state.frames.length;
    writable();
    await served;
    expect(state.frames).toHaveLength(count);
    expect(state.recordSpend).not.toHaveBeenCalled();
    expect(state.provider.onResponseDelivered).toHaveBeenCalledOnce();
    expect(state.provider.onResponseDelivered).toHaveBeenCalledWith(expect.anything(), false);
  });

  it('bills an answer the buyer received in full, also when the deadline passes while it is metered', async () => {
    let metered!: () => void;
    const recordMetering = vi.fn(() => new Promise<void>((resolve) => { metered = resolve; }));
    const state = harness({}, { getOrCreateSession: () => {}, recordMetering });
    state.send('delivered');
    await vi.waitFor(() => expect(state.started()).toBe(true));
    state.finish();
    await vi.waitFor(() => expect(recordMetering).toHaveBeenCalledOnce());
    expect(state.provider.onResponseDelivered).toHaveBeenCalledWith(expect.anything(), true);

    expect(await state.handler.drain(5)).toBe(false);
    metered();
    await vi.waitFor(() => expect(state.recordSpend).toHaveBeenCalledWith('channel', 8n, { inputTokens: 2, outputTokens: 3 }));
  });

  it('rejects invalid shutdown deadlines', () => {
    for (const timeout of [-1, NaN, Infinity, 1.5]) {
      expect(() => new AntseedNode({ role: 'seller', shutdownDrainTimeoutMs: timeout })).toThrow();
    }
  });

  it('orders node shutdown after requests, transport drain, and payment authorizations', async () => {
    const node = new AntseedNode({ role: 'seller', shutdownDrainTimeoutMs: 1000 });
    const events: string[] = [];
    let finishRequest!: () => void;
    Object.assign(node, {
      _started: true,
      _sellerHandler: {
        drain: async () => {
          events.push('requests');
          await new Promise<void>((resolve) => { finishRequest = resolve; });
          return true;
        },
        clearMetadataRefreshTimer: () => {},
      },
      _sellerPaymentManager: {
        beginDrain: () => events.push('reject-reserves'),
        drainPendingPayments: async () => { events.push('payments'); },
        markConnectionsClosed: () => events.push('connections-closed'),
        waitForRunningTopUps: async () => { events.push('top-ups'); return true; },
        waitForUnusedOneOffCloses: async () => { events.push('unused-closes'); return true; },
        stopChannelEndedCalls: async () => {}, stopWaiting: () => {},
      },
      _announcer: { stopPeriodicAnnounce: () => events.push('stop-advertising'), refreshMetadata: async () => {} },
      _sessionTracker: { finalizeAllSessions: async () => { events.push('finalize'); }, clearTimers: () => {} },
      _connectionManager: {
        connections: new Map([['buyer', { drainOutgoing: async () => { events.push('transport'); return true; } }]]),
        closeAll: () => events.push('close'),
      },
    });
    const stopping = node.stop();
    expect(node.stop()).toBe(stopping);
    await vi.waitFor(() => expect(events).toContain('requests'));
    expect(events).toContain('stop-advertising');
    expect(events).toContain('reject-reserves');
    expect(events).not.toContain('close');
    finishRequest();
    await stopping;
    expect(events.indexOf('transport')).toBeLessThan(events.indexOf('payments'));
    expect(events.indexOf('payments')).toBeLessThan(events.indexOf('finalize'));
    expect(events.indexOf('finalize')).toBeLessThan(events.indexOf('close'));
    // A top-up being mined still gets its wait once connections are closed.
    expect(events.indexOf('close')).toBeLessThan(events.indexOf('connections-closed'));
    expect(events.indexOf('connections-closed')).toBeLessThan(events.indexOf('top-ups'));
    expect(events).toContain('unused-closes');
  });

  it('stops a metering prune in progress, and still finishes and bills the request being served', async () => {
    const metering = new MeteringStorage(':memory:');
    // More than two batches of finished sessions, all old enough to delete.
    for (let i = 0; i < 250; i++) {
      metering.upsertSession({
        sessionId: `old-${i}`, sellerPeerId: 'seller', buyerPeerId: 'buyer', provider: 'openai', startedAt: 1, endedAt: 2,
        totalRequests: 1, totalTokens: 10, totalCostCents: 1, avgLatencyMs: 100, peerSwitches: 0, disputedReceipts: 0,
      });
    }
    const sessionsLeft = () => metering.countSessions(0, 10);
    const retention = new MeteringRetention({
      metering, retentionDays: 30, openChannelBuyers: () => [], liveSessionIds: () => [], channelHistoryStart: () => 0, onWarning: () => {},
    });
    const state = harness({
      beginDrain: () => {}, drainPendingPayments: async () => {}, markConnectionsClosed: () => {},
      waitForRunningTopUps: async () => true, waitForUnusedOneOffCloses: async () => true, stopChannelEndedCalls: async () => {}, stopWaiting: () => {},
    });
    state.send('running');
    await vi.waitFor(() => expect(state.started()).toBe(true));
    const node = new AntseedNode({ role: 'seller', shutdownDrainTimeoutMs: 5_000 });
    Object.assign(node, {
      _started: true, _sellerHandler: state.handler, _sellerPaymentManager: state.payments, _metering: metering, _meteringRetention: retention,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      retention.start();
      vi.advanceTimersByTime(METERING_RETENTION_STARTUP_DELAY_MS);
    } finally {
      vi.useRealTimers();
    }
    // The first batch is gone and the pass is still running.
    expect(sessionsLeft()).toBe(150);
    let leftAtClose: number | undefined;
    const close = metering.close.bind(metering);
    vi.spyOn(metering, 'close').mockImplementation(() => { leftAtClose = sessionsLeft(); close(); });

    const drain = vi.spyOn(state.handler, 'drain');
    let stopped = false;
    const stopping = node.stop().then(() => { stopped = true; });
    await vi.waitFor(() => expect(drain).toHaveBeenCalledOnce());
    expect(stopped).toBe(false);
    expect(state.recordSpend).not.toHaveBeenCalled();
    state.finish();
    await stopping;
    expect(state.recordSpend).toHaveBeenCalledOnce();
    expect(state.recordSpend).toHaveBeenCalledWith('channel', 8n, { inputTokens: 2, outputTokens: 3 });
    expect(state.provider.onResponseDelivered).toHaveBeenCalledWith(expect.anything(), true);
    expect(leftAtClose).toBe(150);
  });

  it('waits for a running top-up and unused closes only as long as the payment drain has not already', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (const [drainMs, waitMs] of [[0, 5_000], [2_000, 3_000], [5_000, 0]]) {
        const node = new AntseedNode({ role: 'seller', shutdownDrainTimeoutMs: 60_000 });
        const waitForRunningTopUps = vi.fn(async () => true);
        const waitForUnusedOneOffCloses = vi.fn(async () => true);
        Object.assign(node, {
          _started: true,
          _sellerHandler: { drain: async () => true, clearMetadataRefreshTimer: () => {} },
          _sellerPaymentManager: {
            beginDrain: () => {}, markConnectionsClosed: () => {}, waitForRunningTopUps, waitForUnusedOneOffCloses, stopChannelEndedCalls: async () => {}, stopWaiting: () => {},
            drainPendingPayments: async () => { vi.setSystemTime(Date.now() + drainMs!); },
          },
        });
        await node.stop();
        expect(waitForRunningTopUps).toHaveBeenCalledWith(waitMs);
        expect(waitForUnusedOneOffCloses).toHaveBeenCalledWith(waitMs);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('leaves the transport alone when the request drain is turned off (nothing running: %s)', async (completed) => {
    const node = new AntseedNode({ role: 'seller', shutdownDrainTimeoutMs: 0 });
    const drainOutgoing = vi.fn(async () => true);
    Object.assign(node, {
      _started: true,
      _sellerHandler: { drain: async () => completed, clearMetadataRefreshTimer: () => {} },
      _connectionManager: { connections: new Map([['buyer', { drainOutgoing }]]), closeAll: () => {} },
    });
    await node.stop();
    expect(drainOutgoing).not.toHaveBeenCalled();
  });

  it('sends a large answer in full before the time for its signature starts', async () => {
    const node = new AntseedNode({ role: 'seller', shutdownDrainTimeoutMs: 60_000 });
    let connected = true;
    let signed = false;
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    Object.assign(node, {
      _started: true,
      _sellerHandler: { drain: async () => true, clearMetadataRefreshTimer: () => {} },
      _sellerPaymentManager: {
        beginDrain: () => {}, markConnectionsClosed: () => {}, waitForRunningTopUps: async () => true, waitForUnusedOneOffCloses: async () => true, stopChannelEndedCalls: async () => {}, stopWaiting: () => {},
        // As the real one: at most 5 s, and no longer than it takes.
        drainPendingPayments: async (timeoutMs: number) => {
          const until = Date.now() + Math.min(5_000, timeoutMs);
          while (!signed && Date.now() < until) await wait(10);
        },
      },
      _connectionManager: {
        // The answer needs 7 s to leave, and its buyer 1 s more to sign for it.
        connections: new Map([['buyer', { drainOutgoing: async () => {
          await wait(7_000);
          setTimeout(() => { signed = connected; }, 1_000);
          return true;
        } }]]),
        closeAll: () => { connected = false; },
      },
    });
    vi.useFakeTimers();
    try {
      const stopping = node.stop();
      await vi.advanceTimersByTimeAsync(20_000);
      await stopping;
    } finally {
      vi.useRealTimers();
    }
    expect(signed).toBe(true);
  });

  it('closes connections first and waits for nothing but the last free usage when the drain is turned off', async () => {
    const node = new AntseedNode({ role: 'seller', shutdownDrainTimeoutMs: 0 });
    const events: unknown[] = [];
    const waited = (name: string) => async (ms: number) => { events.push([name, ms]); return true; };
    Object.assign(node, {
      _started: true,
      _sellerHandler: { drain: async () => false, clearMetadataRefreshTimer: () => {} },
      _sellerPaymentManager: {
        beginDrain: () => {}, markConnectionsClosed: () => {},
        waitForRunningTopUps: waited('top-ups'), waitForUnusedOneOffCloses: waited('unused closes'), stopChannelEndedCalls: waited('ended calls'), stopWaiting: () => {},
      },
      _sellerFreeUsageManager: { stop: waited('free usage') },
      _connectionManager: { connections: new Map(), closeAll: () => events.push('close') },
    });
    await node.stop();
    expect(events).toEqual(['close', ['free usage', 10_000], ['top-ups', 0], ['unused closes', 0], ['ended calls', 0]]);
  });

  it('waits for outgoing bytes rather than just provider completion', async () => {
    const connection = new PeerConnection({ remotePeerId: 'b'.repeat(40) as any, isInitiator: false });
    let buffered = 100;
    connection.attachDataChannel({ isOpen: () => true, bufferedAmount: () => buffered, onOpen: () => {}, onClosed: () => {}, onError: () => {}, onMessage: () => {} } as any);
    expect(await connection.drainOutgoing(0)).toBe(false);
    const draining = connection.drainOutgoing(1000);
    buffered = 0;
    expect(await draining).toBe(true);
  });

});
