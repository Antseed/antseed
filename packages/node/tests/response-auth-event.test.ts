import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

  it('reports nothing for a receipt without request context', () => {
    const node = new AntseedNode({ role: 'buyer' });
    const events: ResponseAuthEvent[] = [];
    node.on('response-auth', (event: ResponseAuthEvent) => events.push(event));

    sinkOf(node).insertResponseAuth(RECEIPT);

    expect(events).toEqual([]);
  });
});

describe('response receipts that cannot be kept', () => {
  const failing = (code: string) => Object.assign(new Error('database disk image is malformed'), { code });
  function nodeWith(storage: { insertResponseAuth: () => void; checkWritable: () => void }) {
    const node = new AntseedNode({ role: 'buyer' });
    Object.assign(node, { _verificationStorage: storage });
    return node;
  }

  it('are reported once with what to do, and a damaged database until the restart', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const checkWritable = vi.fn();
    const node = nodeWith({ insertResponseAuth: () => { throw failing('SQLITE_CORRUPT'); }, checkWritable });
    expect(node.receiptStoreError()).toBeNull();
    for (let index = 0; index < 3; index += 1) sinkOf(node).insertResponseAuth(RECEIPT);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/receipt database \(verification\.db\) does not work: database disk image is malformed.*stop the buyer/);
    expect(node.receiptStoreError()).toMatch(/malformed/);
    expect(checkWritable).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('are kept again once the disk has room; a busy database is no failure', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let code: string | null = 'SQLITE_BUSY';
    const write = () => { if (code) throw failing(code); };
    const node = nodeWith({ insertResponseAuth: write, checkWritable: write });
    sinkOf(node).insertResponseAuth(RECEIPT);
    expect(node.receiptStoreError()).toBeNull();
    code = 'SQLITE_FULL';
    sinkOf(node).insertResponseAuth(RECEIPT);
    expect(node.receiptStoreError()).toMatch(/disk is not full/);
    code = null;
    expect(node.receiptStoreError()).toBeNull();
    warn.mockRestore();
  });

  it('are reported when the database cannot be opened', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const directory = mkdtempSync(join(tmpdir(), 'antseed-receipts-'));
    writeFileSync(join(directory, 'verification.db'), 'not a database, but long enough to be read as the header of one. '.repeat(20));
    const node = new AntseedNode({ role: 'buyer' });
    (node as unknown as { _initializeVerificationStorage: (dataDir: string) => void })._initializeVerificationStorage(directory);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(node.receiptStoreError()).toMatch(/not a database/);
    rmSync(directory, { recursive: true, force: true });
    warn.mockRestore();
  });
});
