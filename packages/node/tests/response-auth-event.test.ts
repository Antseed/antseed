import { describe, expect, it, vi } from 'vitest';
import { AntseedNode, type ResponseAuthEvent } from '../src/node.js';

const RECEIPT = {
  version: 1 as const,
  requestId: 'req-1',
  buyerPeerId: '4'.repeat(40),
  sellerPeerId: '6'.repeat(40),
  advertisedService: 'claimed-model',
  provider: 'p',
  statusCode: 200,
  requestHash: 'a'.repeat(64),
  responseHash: 'b'.repeat(64),
  responseStartedAt: 1,
  responseCompletedAt: 2,
  signature: '00',
  receivedAt: 3,
  verified: false,
  verificationError: 'response_hash_mismatch',
};

function sinkOf(node: AntseedNode) {
  return (node as unknown as { _responseAuthSink: { insertResponseAuth: (record: typeof RECEIPT, context?: { sellerPeerId: string; requestedService: string }) => void } })._responseAuthSink;
}

describe('response-auth event', () => {
  it('names the peer and service of the request, not those the receipt claims', () => {
    const node = new AntseedNode({ role: 'buyer' });
    const events: ResponseAuthEvent[] = [];
    node.on('response-auth', (event: ResponseAuthEvent) => events.push(event));

    sinkOf(node).insertResponseAuth(RECEIPT, { sellerPeerId: '5'.repeat(40), requestedService: 'requested-model' });

    expect(events).toEqual([{
      requestId: 'req-1',
      sellerPeerId: '5'.repeat(40),
      advertisedService: 'requested-model',
      verified: false,
      verificationError: 'response_hash_mismatch',
    }]);
  });

  it('drops a stored receipt when another answer took its place', () => {
    const node = new AntseedNode({ role: 'buyer' });
    const sink = (node as unknown as { _responseAuthSink: { deleteResponseAuth(requestId: string): void } })._responseAuthSink;
    // Without storage there is none to drop.
    sink.deleteResponseAuth('req-1');
    const deleteResponseAuth = vi.fn();
    (node as unknown as { _verificationStorage: unknown })._verificationStorage = { deleteResponseAuth };
    sink.deleteResponseAuth('req-1');
    expect(deleteResponseAuth.mock.calls).toEqual([['req-1']]);
  });

  it('reports nothing for a receipt without request context', () => {
    const node = new AntseedNode({ role: 'buyer' });
    const events: ResponseAuthEvent[] = [];
    node.on('response-auth', (event: ResponseAuthEvent) => events.push(event));

    sinkOf(node).insertResponseAuth(RECEIPT);

    expect(events).toEqual([]);
  });
});
