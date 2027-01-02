/**
 * A colony pool holds a worker's slot for a buyer's request, or queues the
 * request for one: the seller hands it a signal that aborts when the buyer
 * cancels the request or its connection ends, so a request whose buyer left
 * never starts, and a running one frees its slot.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { WORKER_E2E_CAPABILITY } from '../src/colony-pool/worker-crypto.js';
import { decodeFrame } from '@antseed/protocol/framing';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { ConnectionState } from '../src/types/connection.js';
import { MessageType } from '../src/types/protocol.js';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import type { PeerConnection } from '../src/p2p/connection-manager.js';
import { VerificationMux } from '../src/verification/index.js';

const encoder = new TextEncoder();

function serve(capabilities: string[], path = '/v1/chat/completions') {
  const conn = Object.assign(new EventEmitter(), {
    state: ConnectionState.Open as ConnectionState,
    send: vi.fn(),
    whenFlushed: async () => true,
    hasRemoteCapability: () => false,
    remoteAddress: '203.0.113.7',
  });
  const received: ProviderStreamCallbacks[] = [];
  // Queues each request until its signal aborts, as a pool with no free worker slot does.
  const provider: Provider = {
    name: 'pool',
    services: ['test-model'],
    pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    maxConcurrency: 4,
    peerCapabilities: capabilities,
    getCapacity: () => ({ current: 0, max: 4 }),
    handleRequest: async () => { throw new Error('unused'); },
    handleRequestStream: (request, callbacks) => {
      received.push(callbacks);
      return new Promise((resolve) => {
        callbacks.signal?.addEventListener('abort', () => resolve({
          requestId: request.requestId, statusCode: 503, headers: { 'content-type': 'application/json' }, body: encoder.encode('{"error":"aborted"}'),
        }), { once: true });
      });
    },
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
  const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as never;
  const { mux } = handler.handleConnection(conn as never, '22'.repeat(20), paymentMux, new VerificationMux(conn as never));
  const done = mux.handleFrame({
    type: MessageType.HttpRequest,
    messageId: 1,
    payload: encodeHttpRequest({
      requestId: 'queued',
      method: 'POST',
      path,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
    }),
  });
  const close = (state: ConnectionState) => {
    conn.state = state;
    conn.emit('stateChange', state);
  };
  return { done, received, close };
}

describe('colony pool requests when the buyer leaves', () => {
  for (const state of [ConnectionState.Closed, ConnectionState.Failed]) {
    it(`aborts the pool's request once the buyer's connection is ${state.toLowerCase()}`, async () => {
      const { done, received, close } = serve([WORKER_E2E_CAPABILITY]);
      await vi.waitFor(() => expect(received).toHaveLength(1));
      const signal = received[0]!.signal!;
      expect(signal.aborted).toBe(false);
      close(state);
      expect(signal.aborted).toBe(true);
      await done;
    });
  }

  // A compaction is held whole before it reaches the buyer, but the pool still streams it and hears the buyer leave.
  it("aborts the pool's compaction once the buyer's connection is closed", async () => {
    const { done, received, close } = serve([WORKER_E2E_CAPABILITY], '/v1/responses/compact');
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const signal = received[0]!.signal!;
    expect(signal.aborted).toBe(false);
    close(ConnectionState.Closed);
    expect(signal.aborted).toBe(true);
    await done;
  });

  // An agent makes several model calls for one request, and stops between them.
  it('hands every other provider the same signal', async () => {
    const { done, received, close } = serve([]);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const signal = received[0]!.signal!;
    expect(signal.aborted).toBe(false);
    close(ConnectionState.Closed);
    expect(signal.aborted).toBe(true);
    await done;
  });
});

describe('colony pool requests the buyer cancels', () => {
  /** A buyer's mux talking to a seller whose one-slot pool holds each request until the buyer is done with it. */
  function connect(capabilities: string[]) {
    const errors: unknown[] = [];
    const sellerConn = Object.assign(new EventEmitter(), {
      state: ConnectionState.Open as ConnectionState,
      send: (data: Uint8Array) => { void buyer.handleFrame(decodeFrame(data)!.message).catch((error) => errors.push(error)); },
      whenFlushed: async () => true,
      hasRemoteCapability: () => false,
      remoteAddress: '203.0.113.7',
    });
    const buyer = new ProxyMux({
      send: (data: Uint8Array) => { void sellerMux.handleFrame(decodeFrame(data)!.message).catch((error) => errors.push(error)); },
    } as unknown as PeerConnection);
    const started: string[] = [];
    const waiting: Array<() => void> = [];
    let slotTaken = false;
    const provider: Provider = {
      name: 'pool',
      services: ['test-model'],
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      maxConcurrency: 4,
      peerCapabilities: capabilities,
      getCapacity: () => ({ current: slotTaken ? 1 : 0, max: 1 }),
      handleRequest: async () => { throw new Error('unused'); },
      handleRequestStream: async (request, callbacks) => {
        const aborted = { requestId: request.requestId, statusCode: 503, headers: { 'content-type': 'application/json' }, body: encoder.encode('{"error":"aborted"}') };
        while (slotTaken) await new Promise<void>((resolve) => waiting.push(resolve));
        // A request whose buyer left while it waited never starts: the slot goes to the next one.
        if (callbacks.signal?.aborted) {
          waiting.shift()?.();
          return aborted;
        }
        slotTaken = true;
        started.push(request.requestId);
        try {
          await new Promise<void>((resolve) => {
            if (callbacks.signal?.aborted) resolve();
            callbacks.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        } finally {
          slotTaken = false;
          waiting.shift()?.();
        }
        return aborted;
      },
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
    const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as never;
    const { mux: sellerMux } = handler.handleConnection(sellerConn as never, '22'.repeat(20), paymentMux, new VerificationMux(sellerConn as never));
    const send = (requestId: string, options?: { cancelRemotely?: boolean }) => buyer.sendProxyRequest({
      requestId,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
    }, () => {}, () => {}, options);
    return { buyer, send, started, errors };
  }

  it('frees the worker slot at once, so the next buyer request starts', async () => {
    const { buyer, send, started, errors } = connect([WORKER_E2E_CAPABILITY]);
    send('first', { cancelRemotely: true });
    await vi.waitFor(() => expect(started).toEqual(['first']));
    send('next', { cancelRemotely: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual(['first']);
    buyer.cancelProxyRequest('first');
    await vi.waitFor(() => expect(started).toEqual(['first', 'next']));
    buyer.cancelProxyRequest('next');
    expect(errors).toEqual([]);
  });

  it('drops a waiting request the buyer cancelled before it ever starts', async () => {
    const { buyer, send, started, errors } = connect([WORKER_E2E_CAPABILITY]);
    send('first', { cancelRemotely: true });
    await vi.waitFor(() => expect(started).toEqual(['first']));
    send('queued', { cancelRemotely: true });
    buyer.cancelProxyRequest('queued');
    await new Promise((resolve) => setTimeout(resolve, 20));
    buyer.cancelProxyRequest('first');
    send('last', { cancelRemotely: true });
    await vi.waitFor(() => expect(started).toEqual(['first', 'last']));
    buyer.cancelProxyRequest('last');
    expect(errors).toEqual([]);
  });
});
