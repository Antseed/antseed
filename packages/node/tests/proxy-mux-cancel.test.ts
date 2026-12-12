/**
 * A buyer cancelling a colony pool request tells the seller (HttpRequestCancel),
 * whose request signal then aborts; an ordinary request's cancel stays local.
 */
import { describe, expect, it, vi } from 'vitest';
import { decodeFrame } from '@antseed/protocol/framing';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { MessageType } from '../src/types/protocol.js';
import type { PeerConnection } from '../src/p2p/connection-manager.js';

function pair() {
  const errors: unknown[] = [];
  const toSeller: number[] = [];
  const buyer = new ProxyMux({
    send(data: Uint8Array) {
      const frame = decodeFrame(data)!.message;
      toSeller.push(frame.type);
      void seller.handleFrame(frame).catch((error) => errors.push(error));
    },
  } as unknown as PeerConnection);
  const seller = new ProxyMux({ send(data: Uint8Array) { void buyer.handleFrame(decodeFrame(data)!.message).catch((error) => errors.push(error)); } } as unknown as PeerConnection);
  return { buyer, seller, errors, toSeller };
}

const request = (requestId: string, bytes = 16) => ({
  requestId,
  method: 'POST',
  path: '/v1/chat/completions',
  headers: { 'content-type': 'application/json' },
  body: new Uint8Array(bytes),
});

/** A seller handler that holds each request until its signal aborts. */
function holdUntilCancelled(seller: ProxyMux) {
  const signals = new Map<string, AbortSignal | undefined>();
  seller.onProxyRequest(async (incoming) => {
    const signal = seller.requestSignal(incoming.requestId);
    signals.set(incoming.requestId, signal);
    if (!signal) return;
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  });
  return signals;
}

describe('cancelling a request at the seller', () => {
  it('aborts the seller\'s signal for a request sent to be cancelled remotely, chunked or not', async () => {
    const { buyer, seller, errors, toSeller } = pair();
    const signals = holdUntilCancelled(seller);
    for (const [id, bytes] of [['small', 16], ['large', 300 * 1024]] as const) {
      buyer.sendProxyRequest(request(id, bytes), () => {}, () => {}, { cancelRemotely: true });
      await vi.waitFor(() => expect(signals.get(id)).toBeDefined());
      expect(signals.get(id)!.aborted).toBe(false);
      buyer.cancelProxyRequest(id);
      await vi.waitFor(() => expect(signals.get(id)!.aborted).toBe(true));
      // Released once its handler returned.
      await vi.waitFor(() => expect(seller.requestSignal(id)).toBeUndefined());
    }
    expect(toSeller.filter((type) => type === MessageType.HttpRequestCancel)).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  it('keeps an ordinary request\'s cancel on the buyer: the seller is sent nothing', async () => {
    const { buyer, seller, errors, toSeller } = pair();
    const signals = holdUntilCancelled(seller);
    buyer.sendProxyRequest(request('plain'), () => {}, () => {});
    await vi.waitFor(() => expect(signals.get('plain')).toBeDefined());
    buyer.cancelProxyRequest('plain');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(signals.get('plain')!.aborted).toBe(false);
    expect(toSeller).not.toContain(MessageType.HttpRequestCancel);
    seller.abortRequests();
    expect(errors).toEqual([]);
  });

  it('sends no cancel for a request whose answer already arrived', async () => {
    const { buyer, seller, errors, toSeller } = pair();
    seller.onProxyRequest(async (incoming) => {
      seller.sendProxyResponse({ requestId: incoming.requestId, statusCode: 200, headers: {}, body: new Uint8Array() });
    });
    const answered = vi.fn();
    buyer.sendProxyRequest(request('done'), answered, () => {}, { cancelRemotely: true });
    await vi.waitFor(() => expect(answered).toHaveBeenCalledOnce());
    buyer.cancelProxyRequest('done');
    expect(toSeller).not.toContain(MessageType.HttpRequestCancel);
    expect(errors).toEqual([]);
  });

  it('aborts every running request\'s signal on connection cleanup', async () => {
    const { buyer, seller, errors } = pair();
    const signals = holdUntilCancelled(seller);
    buyer.sendProxyRequest(request('a'), () => {}, () => {});
    buyer.sendProxyRequest(request('b'), () => {}, () => {});
    await vi.waitFor(() => expect(signals.size).toBe(2));
    seller.abortPendingUploads();
    expect([...signals.values()].map((signal) => signal!.aborted)).toEqual([true, true]);
    expect(errors).toEqual([]);
  });

  it('ignores a cancel for a request it does not know, and a frame type it does not know', async () => {
    const seller = new ProxyMux({ send: vi.fn() } as unknown as PeerConnection);
    const cancel = buyerCancelFrame('unknown');
    await expect(seller.handleFrame(cancel)).resolves.toBeUndefined();
    await expect(seller.handleFrame({ type: 0x2f as MessageType, messageId: 2, payload: new Uint8Array(4) })).resolves.toBeUndefined();
  });
});

function buyerCancelFrame(requestId: string) {
  const sent: Uint8Array[] = [];
  const buyer = new ProxyMux({ send: (data: Uint8Array) => sent.push(data) } as unknown as PeerConnection);
  buyer.sendProxyRequest(request(requestId), () => {}, () => {}, { cancelRemotely: true });
  buyer.cancelProxyRequest(requestId);
  const frame = decodeFrame(sent.at(-1)!)!.message;
  expect(frame.type).toBe(MessageType.HttpRequestCancel);
  return frame;
}
