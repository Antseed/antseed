import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Wallet, ZeroHash, keccak256, toUtf8Bytes } from 'ethers';
import {
  EMPTY_RECEIPT_ROOT,
  appendReceiptToRoot,
  hashInferenceReceipt,
  makeWorkersDomain,
  parseInferenceReceiptPayload,
  receiptRootFromProof,
  recoverInferenceReceiptSigner,
  type InferenceReceiptPayload,
} from '@antseed/protocol/inference-receipt';
import { ZERO_METADATA, encodeMetadata, readReceiptRoot } from '@antseed/protocol/signatures';
import {
  MAX_PENDING_RECEIPTS,
  SellerReceiptLedger,
  type AcceptedAuth,
  type InferenceReceiptStore,
  type ReceiptAnchor,
  type ReceiptRequest,
  type StoredInferenceReceipt,
} from '../src/payments/seller-receipt-ledger.js';
import { ChannelStore } from '../src/payments/channel-store.js';

const worker = new Wallet(keccak256(toUtf8Bytes('receipt-ledger-test-worker')));
const domain = makeWorkersDomain(31337, '0x' + 'ab'.repeat(20));
const CHANNEL = keccak256(toUtf8Bytes('receipt-ledger-test-channel'));
const NOTHING_SIGNED: AcceptedAuth = null;
/** Stands in for the buyer's signature: the ledger keeps it and never checks it. */
const BUYER_SIGNATURE = '0x' + '5b'.repeat(65);

/** The request numbered `n`, costing 10: the channel's running total is 10 per request. */
const request = (n: number, cumulativeAmount = BigInt(n) * 10n): ReceiptRequest => ({
  requestId: `request-${n}`,
  requestHash: keccak256(toUtf8Bytes(`request ${n}`)),
  responseHash: keccak256(toUtf8Bytes(`response ${n}`)),
  cost: 10n,
  cumulativeAmount,
  servedAt: 1_800_000_000 + n,
});

/** What the buyer does with a receipt: check it extends `root`, and return the root with it in. */
function signIn(root: string | undefined, payload: InferenceReceiptPayload): string {
  const parsed = parseInferenceReceiptPayload(payload)!;
  const next = appendReceiptToRoot(root, hashInferenceReceipt(parsed.receipt), parsed.receipt.index, parsed.siblings);
  expect(next, `receipt ${payload.index} extends the signed root`).not.toBeNull();
  return next!;
}

/** The buyer's SpendingAuth as the seller holds it: its metadata carries the receipt root it signed. */
const accepted = (root: string | undefined, cumulativeAmount: bigint): NonNullable<AcceptedAuth> => ({
  metadata: encodeMetadata({ ...ZERO_METADATA, cumulativeRequestCount: cumulativeAmount, ...(root ? { receiptRoot: root } : {}) }),
  cumulativeAmount,
  signature: BUYER_SIGNATURE,
});

function memoryReceiptStore(): InferenceReceiptStore & { rows: StoredInferenceReceipt[]; anchors: Map<string, ReceiptAnchor> } {
  const rows: StoredInferenceReceipt[] = [];
  const anchors = new Map<string, ReceiptAnchor>();
  return {
    rows,
    anchors,
    getInferenceReceipts: (sessionId, fromIndex, toIndex) => rows
      .filter((r) => r.sessionId === sessionId && r.index >= fromIndex && r.index <= toIndex)
      .sort((a, b) => a.index - b.index)
      .map((r) => ({ ...r })),
    getInferenceReceiptAnchor: (sessionId) => {
      const anchor = anchors.get(sessionId);
      return anchor ? { ...anchor } : null;
    },
    addInferenceReceipt: (receipt) => {
      const idx = rows.findIndex((r) => r.sessionId === receipt.sessionId && r.index === receipt.index);
      if (idx >= 0) throw new Error(`UNIQUE constraint failed: ${receipt.sessionId}#${receipt.index}`);
      rows.push({ ...receipt });
    },
    setInferenceReceiptAnchor: (anchor) => {
      anchors.set(anchor.sessionId, { ...anchor });
    },
    dropInferenceReceipts: (sessionId, fromIndex) => {
      const keepThrough = anchors.get(sessionId)?.receiptCount ?? 0;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const row = rows[i]!;
        if (row.sessionId === sessionId && row.index >= fromIndex && row.index > keepThrough) rows.splice(i, 1);
      }
    },
  };
}

describe('SellerReceiptLedger', () => {
  it('numbers and signs receipts, each built on the one before', () => {
    const ledger = new SellerReceiptLedger(worker, domain, memoryReceiptStore());
    const first = ledger.issue(CHANNEL, NOTHING_SIGNED, request(1))!;
    const second = ledger.issue(CHANNEL, NOTHING_SIGNED, request(2))!;
    expect([first.index, second.index]).toEqual(['1', '2']);

    const parsed = parseInferenceReceiptPayload(first)!;
    expect(parsed.receipt).toMatchObject({ channelId: CHANNEL, worker: worker.address, cost: 10n, cumulativeAmount: 10n });
    expect(recoverInferenceReceiptSigner(domain, parsed.receipt, parsed.signature)).toBe(worker.address);

    // The buyer can sign them in one after the other, from an empty tree.
    const rootWithFirst = signIn(undefined, first);
    const rootWithBoth = signIn(rootWithFirst, second);
    expect(rootWithBoth).not.toBe(rootWithFirst);
    // The second does not fit a tree without the first.
    expect(appendReceiptToRoot(undefined, hashInferenceReceipt(parseInferenceReceiptPayload(second)!.receipt), 2n, parseInferenceReceiptPayload(second)!.siblings)).toBeNull();
  });

  it('acknowledges the receipts whose root the buyer signed, and proves each against it', () => {
    const ledger = new SellerReceiptLedger(worker, domain, memoryReceiptStore());
    const first = ledger.issue(CHANNEL, NOTHING_SIGNED, request(1))!;
    const second = ledger.issue(CHANNEL, NOTHING_SIGNED, request(2))!;
    ledger.issue(CHANNEL, NOTHING_SIGNED, request(3));
    expect(ledger.acknowledgedCount(CHANNEL, NOTHING_SIGNED)).toBe(0);
    expect(ledger.proof(CHANNEL, NOTHING_SIGNED, 1)).toBeNull();

    // The buyer signed the first two with a payment of 20; the third is still on its way.
    const root = signIn(signIn(undefined, first), second);
    const auth = accepted(root, 20n);
    expect(ledger.acknowledgedCount(CHANNEL, auth)).toBe(2);
    for (const index of [1, 2]) {
      const proof = ledger.proof(CHANNEL, auth, index)!;
      expect(proof.receipt.index).toBe(BigInt(index));
      expect(recoverInferenceReceiptSigner(domain, proof.receipt, proof.workerSignature)).toBe(worker.address);
      expect(receiptRootFromProof(hashInferenceReceipt(proof.receipt), proof.receipt.index, proof.siblings)).toBe(readReceiptRoot(proof.metadata));
      // With the SpendingAuth that signed it in.
      expect(proof).toMatchObject({ metadata: auth.metadata, cumulativeAmount: 20n, buyerSignature: BUYER_SIGNATURE });
    }
    expect(ledger.proof(CHANNEL, auth, 3)).toBeNull();
    expect(ledger.proof(CHANNEL, auth, 0)).toBeNull();

    // The fourth is built on the third, which is still pending.
    expect(ledger.issue(CHANNEL, auth, request(4))!.index).toBe('4');
  });

  it('drops a receipt the buyer paid past without signing it in, and everything built on it', () => {
    const ledger = new SellerReceiptLedger(worker, domain, memoryReceiptStore());
    const first = ledger.issue(CHANNEL, NOTHING_SIGNED, request(1))!;
    ledger.issue(CHANNEL, NOTHING_SIGNED, request(2));
    ledger.issue(CHANNEL, NOTHING_SIGNED, request(3));
    const root = signIn(undefined, first);

    // The buyer paid for the second request (20) and signed only the first receipt's root.
    const auth = accepted(root, 20n);
    expect(ledger.acknowledgedCount(CHANNEL, auth)).toBe(1);
    // The next receipt takes the second's number and extends the root the buyer holds.
    const next = ledger.issue(CHANNEL, auth, request(4))!;
    expect(next.index).toBe('2');
    const rootWithNext = signIn(root, next);
    expect(ledger.acknowledgedCount(CHANNEL, accepted(rootWithNext, 40n))).toBe(2);
    expect(ledger.proof(CHANNEL, accepted(rootWithNext, 40n), 2)!.receipt.requestHash).toBe(request(4).requestHash);
  });

  it('starts again from the empty tree when the buyer left the first receipt out', () => {
    const ledger = new SellerReceiptLedger(worker, domain, memoryReceiptStore());
    ledger.issue(CHANNEL, NOTHING_SIGNED, request(1));
    // Paid in full, in metadata without a receipt root (what a buyer that takes no receipts signs).
    const auth = accepted(undefined, 10n);
    expect(readReceiptRoot(auth.metadata)).toBeUndefined();
    const again = ledger.issue(CHANNEL, auth, request(2))!;
    expect(again.index).toBe('1');
    signIn(undefined, again);
  });

  it('issues no receipt for an amount the buyer has already signed', () => {
    const ledger = new SellerReceiptLedger(worker, domain, memoryReceiptStore());
    expect(ledger.issue(CHANNEL, accepted(undefined, 50n), request(1))).toBeNull();
    expect(ledger.issue(CHANNEL, accepted(undefined, 50n), request(5))).toBeNull();
    expect(ledger.issue(CHANNEL, accepted(undefined, 50n), request(6))!.index).toBe('1');
  });

  it('refuses a receipt whose cost is zero, negative, or above its running total', () => {
    const ledger = new SellerReceiptLedger(worker, domain, memoryReceiptStore());
    expect(ledger.issue(CHANNEL, NOTHING_SIGNED, { ...request(1), cost: 11n })).toBeNull();
    expect(ledger.issue(CHANNEL, NOTHING_SIGNED, { ...request(1), cost: 0n })).toBeNull();
    expect(ledger.issue(CHANNEL, NOTHING_SIGNED, { ...request(1), cost: -1n })).toBeNull();
  });

  it('keeps proving receipts with the SpendingAuth that signed them in, whatever the buyer signs later', () => {
    const ledger = new SellerReceiptLedger(worker, domain, memoryReceiptStore());
    const first = ledger.issue(CHANNEL, NOTHING_SIGNED, request(1))!;
    const signedIn = accepted(signIn(undefined, first), 10n);
    ledger.observe(CHANNEL, signedIn);

    // The buyer's next SpendingAuth carries no receipt root at all.
    const rootless = accepted(undefined, 20n);
    expect(ledger.acknowledgedCount(CHANNEL, rootless)).toBe(1);
    const proof = ledger.proof(CHANNEL, rootless, 1)!;
    expect(proof).toMatchObject({ metadata: signedIn.metadata, cumulativeAmount: 10n, buyerSignature: BUYER_SIGNATURE });
    expect(receiptRootFromProof(hashInferenceReceipt(proof.receipt), 1n, proof.siblings)).toBe(readReceiptRoot(proof.metadata));
    // No receipts while the buyer's root is not the ledger's.
    expect(ledger.issue(CHANNEL, rootless, request(3))).toBeNull();
    // They resume when the buyer signs the ledger's root again.
    const back = accepted(readReceiptRoot(signedIn.metadata), 30n);
    expect(ledger.issue(CHANNEL, back, request(4))!.index).toBe('2');
  });

  it('acknowledges a signed root only once the buyer has signed its receipt\'s running total', () => {
    const ledger = new SellerReceiptLedger(worker, domain, memoryReceiptStore());
    const first = ledger.issue(CHANNEL, NOTHING_SIGNED, request(1))!;
    const root = signIn(undefined, first);
    // Signed in for 9, one short of the receipt's running total of 10: AntseedWorkers would not take it.
    expect(ledger.acknowledgedCount(CHANNEL, accepted(root, 9n))).toBe(0);
    expect(ledger.proof(CHANNEL, accepted(root, 9n), 1)).toBeNull();
    expect(ledger.acknowledgedCount(CHANNEL, accepted(root, 10n))).toBe(1);
    expect(ledger.proof(CHANNEL, accepted(root, 10n), 1)!.cumulativeAmount).toBe(10n);
  });

  it('hands out no proof when its stored receipts no longer give the signed root', () => {
    const store = memoryReceiptStore();
    const ledger = new SellerReceiptLedger(worker, domain, store);
    const first = ledger.issue(CHANNEL, NOTHING_SIGNED, request(1))!;
    const auth = accepted(signIn(undefined, first), 10n);
    expect(ledger.proof(CHANNEL, auth, 1)).not.toBeNull();
    store.rows[0]!.cost = '9';
    expect(ledger.proof(CHANNEL, auth, 1)).toBeNull();
  });

  it('refuses to issue or overwrite anchor #1 when stored anchor frontier is corrupted on receiptCount === 1', () => {
    const store = memoryReceiptStore();
    const before = new SellerReceiptLedger(worker, domain, store);
    const first = before.issue(CHANNEL, NOTHING_SIGNED, request(1))!;
    const signedIn = accepted(signIn(undefined, first), 10n);
    before.observe(CHANNEL, signedIn);

    const originalFrontier = store.anchors.get(CHANNEL)!.frontier;
    // Corrupt stored frontier (malformed hex -> previously fell back to ZeroHash frontier whose count=1 root === EMPTY_RECEIPT_ROOT).
    store.anchors.get(CHANNEL)!.frontier = '0xbad';
    const after = new SellerReceiptLedger(worker, domain, store);
    // Rootless / null auth must NEVER flip lost=false or issue receipt #2.
    expect(after.issue(CHANNEL, NOTHING_SIGNED, request(2))).toBeNull();
    expect(after.issue(CHANNEL, accepted(undefined, 20n), request(2))).toBeNull();
    expect(store.anchors.get(CHANNEL)!.receiptCount).toBe(1);
    // Intact receipt #1 row still proves against intact anchor metadata + buyerSignature.
    const proof = after.proof(CHANNEL, accepted(undefined, 20n), 1);
    expect(proof).not.toBeNull();
    expect(proof!.receipt.index).toBe(1n);

    // Same fail-closed behavior when frontier has valid width but mismatches anchored metadata root.
    store.anchors.get(CHANNEL)!.frontier = `0x${'11'.repeat(32 * 32)}`;
    const afterWrongFrontier = new SellerReceiptLedger(worker, domain, store);
    expect(afterWrongFrontier.issue(CHANNEL, signedIn, request(2))).toBeNull();
    expect(afterWrongFrontier.proof(CHANNEL, signedIn, 1)).not.toBeNull();

    // Corrupted receiptCount >= 2^32 also fails closed even with an otherwise valid frontier.
    store.anchors.get(CHANNEL)!.frontier = originalFrontier;
    store.anchors.get(CHANNEL)!.receiptCount = 2 ** 32;
    const afterOverflowCount = new SellerReceiptLedger(worker, domain, store);
    expect(afterOverflowCount.issue(CHANNEL, signedIn, request(2))).toBeNull();
    expect(afterOverflowCount.acknowledgedCount(CHANNEL, signedIn)).toBe(0);
  });

  it('drops a corrupted unacknowledged pending row on load without losing anchored proofs or wedging issuance', () => {
    const store = memoryReceiptStore();
    const before = new SellerReceiptLedger(worker, domain, store);
    const first = before.issue(CHANNEL, NOTHING_SIGNED, request(1))!;
    const signedIn = accepted(signIn(undefined, first), 10n);
    before.observe(CHANNEL, signedIn);
    before.issue(CHANNEL, signedIn, request(2));

    // Corrupt the unacknowledged pending row #2 in SQLite.
    const row2 = store.rows.find((r) => r.index === 2)!;
    row2.cost = 'not-a-bigint';

    const after = new SellerReceiptLedger(worker, domain, store);
    // Intact anchored receipt #1 stays provable and counted, corrupt pending row #2 is dropped,
    // and receipt #2 can be freshly issued cleanly.
    expect(after.acknowledgedCount(CHANNEL, signedIn)).toBe(1);
    expect(after.proof(CHANNEL, signedIn, 1)).not.toBeNull();
    expect(store.rows.map((r) => r.index)).toEqual([1]);
    const reissued = after.issue(CHANNEL, signedIn, request(2));
    expect(reissued).not.toBeNull();
    expect(reissued!.index).toBe('2');

    // Proof extraction also returns null (never throws) if an anchored row or anchor cumulativeAmount is corrupted
    // or violates cost <= cumulativeAmount.
    const row1 = store.rows.find((r) => r.index === 1)!;
    const origCost = row1.cost;
    row1.cost = '999999';
    expect(after.proof(CHANNEL, signedIn, 1)).toBeNull();
    row1.cost = 'not-a-bigint';
    expect(after.proof(CHANNEL, signedIn, 1)).toBeNull();
    row1.cost = origCost;
    const anchor = store.anchors.get(CHANNEL)!;
    const origAnchorAmount = anchor.cumulativeAmount;
    anchor.cumulativeAmount = 'corrupt-amount';
    expect(new SellerReceiptLedger(worker, domain, store).proof(CHANNEL, signedIn, 1)).toBeNull();
    anchor.cumulativeAmount = origAnchorAmount;
    expect(new SellerReceiptLedger(worker, domain, store).proof(CHANNEL, signedIn, 1)).not.toBeNull();
  });

  it('forgets unacknowledged rows on channel close while keeping anchored proofs intact', () => {
    const store = memoryReceiptStore();
    const ledger = new SellerReceiptLedger(worker, domain, store);
    const first = ledger.issue(CHANNEL, NOTHING_SIGNED, request(1))!;
    ledger.issue(CHANNEL, NOTHING_SIGNED, request(2));
    const auth = accepted(signIn(undefined, first), 10n);
    ledger.observe(CHANNEL, auth);
    expect(store.rows.map((r) => r.index)).toEqual([1, 2]);

    ledger.forget(CHANNEL);
    expect(store.rows.map((r) => r.index)).toEqual([1]);
    expect(ledger.proof(CHANNEL, auth, 1)).not.toBeNull();
  });

  it('stops issuing on a channel whose buyer signed a root it never produced', () => {
    const ledger = new SellerReceiptLedger(worker, domain, memoryReceiptStore());
    ledger.issue(CHANNEL, NOTHING_SIGNED, request(1));
    const foreign = accepted(keccak256(toUtf8Bytes('not a root of this channel')), 10n);
    expect(ledger.issue(CHANNEL, foreign, request(2))).toBeNull();
    expect(ledger.proof(CHANNEL, foreign, 1)).toBeNull();
    // Another channel is not affected.
    expect(ledger.issue(ZeroHash.replace(/0$/, '1'), NOTHING_SIGNED, request(1))!.index).toBe('1');
  });

  it('holds at most MAX_PENDING_RECEIPTS receipts the buyer has not answered', () => {
    const ledger = new SellerReceiptLedger(worker, domain, memoryReceiptStore());
    for (let n = 1; n <= MAX_PENDING_RECEIPTS; n += 1) expect(ledger.issue(CHANNEL, NOTHING_SIGNED, request(n))).not.toBeNull();
    expect(ledger.issue(CHANNEL, NOTHING_SIGNED, request(MAX_PENDING_RECEIPTS + 1))).toBeNull();
  });

  it('an empty tree has the root of 32 levels of empty leaves', () => {
    expect(receiptRootFromProof(ZeroHash, 1n, parseInferenceReceiptPayload(
      new SellerReceiptLedger(worker, domain, memoryReceiptStore()).issue(CHANNEL, NOTHING_SIGNED, request(1)),
    )!.siblings)).toBe(EMPTY_RECEIPT_ROOT);
  });

  describe('with the sqlite channel store', () => {
    let directory: string;
    let store: ChannelStore;

    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), 'antseed-receipt-ledger-'));
      store = new ChannelStore(directory);
    });
    afterEach(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });

    it('keeps receipts across a restart: acknowledged ones still prove, pending ones still extend', () => {
      const before = new SellerReceiptLedger(worker, domain, store);
      const first = before.issue(CHANNEL, NOTHING_SIGNED, request(1))!;
      const second = before.issue(CHANNEL, NOTHING_SIGNED, request(2))!;
      const third = before.issue(CHANNEL, NOTHING_SIGNED, request(3))!;
      const rootOfTwo = signIn(signIn(undefined, first), second);
      expect(before.acknowledgedCount(CHANNEL, accepted(rootOfTwo, 20n))).toBe(2);
      expect(store.getInferenceReceipts(CHANNEL, 1, 10).map((r) => r.index)).toEqual([1, 2, 3]);
      expect(store.getInferenceReceiptAnchor(CHANNEL)?.receiptCount).toBe(2);

      store.close();
      store = new ChannelStore(directory);
      const after = new SellerReceiptLedger(worker, domain, store);
      const auth = accepted(rootOfTwo, 20n);
      expect(after.acknowledgedCount(CHANNEL, auth)).toBe(2);
      const proof = after.proof(CHANNEL, auth, 2)!;
      expect(receiptRootFromProof(hashInferenceReceipt(proof.receipt), 2n, proof.siblings)).toBe(rootOfTwo);
      expect(proof.workerSignature).toBe(second.signature);

      // The anchor is stored too: a root-less SpendingAuth after the restart un-proves nothing.
      expect(after.proof(CHANNEL, accepted(undefined, 25n), 1)!.metadata).toBe(auth.metadata);
      expect(store.getInferenceReceiptAnchor(CHANNEL)).toMatchObject({ receiptCount: 2, cumulativeAmount: '20', buyerSignature: BUYER_SIGNATURE });

      // The third was sent before the restart: the buyer signing it in is still recognized.
      const rootOfThree = signIn(rootOfTwo, third);
      expect(after.acknowledgedCount(CHANNEL, accepted(rootOfThree, 30n))).toBe(3);
      expect(after.issue(CHANNEL, accepted(rootOfThree, 30n), request(4))!.index).toBe('4');
    });

    it('deletes the receipts it drops', () => {
      const ledger = new SellerReceiptLedger(worker, domain, store);
      ledger.issue(CHANNEL, NOTHING_SIGNED, request(1));
      ledger.issue(CHANNEL, NOTHING_SIGNED, request(2));
      ledger.issue(CHANNEL, accepted(undefined, 10n), request(3));
      // The first two were built on a receipt the buyer left out; the third starts the tree again.
      expect(store.getInferenceReceipts(CHANNEL, 1, 10).map((r) => [r.index, r.requestId])).toEqual([[1, 'request-3']]);
    });
  });
});
