/**
 * A colony pool holds a worker's slot for a buyer's request, or queues the
 * request for one: the seller hands it a signal that aborts when the buyer's
 * connection ends, so a request whose buyer left never starts, and a running
 * one frees its slot.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { WORKER_E2E_CAPABILITY } from '../src/colony-pool/worker-crypto.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { ConnectionState } from '../src/types/connection.js';
import { MessageType } from '../src/types/protocol.js';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import { VerificationMux } from '../src/verification/index.js';

const encoder = new TextEncoder();

function serve(capabilities: string[]) {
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
      path: '/v1/chat/completions',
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

  it('hands other providers no such signal', async () => {
    const { received } = serve([]);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]!.signal).toBeUndefined();
  });
});
