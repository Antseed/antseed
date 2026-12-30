/**
 * Inference receipts end to end: the real buyer stack (request handler,
 * negotiator, payment manager, sqlite store) against the real seller stack;
 * only the chain is faked. The seller signs a receipt for each paid response,
 * the buyer checks it against the request and response it saw and signs the
 * channel's receipt root with its payment, and the seller can then prove any
 * one inference with what AntseedWorkers.inferenceSigned takes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Signature, ZeroHash, keccak256, verifyTypedData } from 'ethers';
import {
  hashInferenceReceipt,
  makeWorkersDomain,
  receiptRootFromProof,
  recoverInferenceReceiptSigner,
} from '@antseed/protocol/inference-receipt';
import { CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1 } from '@antseed/protocol/messages';
import {
  SPENDING_AUTH_TYPES,
  decodeSpendingAuthMetadata,
  encodeMetadata,
  makeChannelsDomain,
  readReceiptRoot,
} from '@antseed/protocol/signatures';
import { CHAIN_CONFIGS } from '../src/payments/chain-config.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { DepositsClient } from '../src/payments/evm/deposits-client.js';
import type { ReceiptRequest } from '../src/payments/seller-receipt-ledger.js';
import { setupBuyerSellerStack, type BuyerSellerStack, type BuyerSellerStackOptions } from './helpers/buyer-seller-stack.js';

const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
const WORKERS = '0x' + 'ab'.repeat(20);
const LOCAL_CHAIN = CHAIN_CONFIGS['base-local'];
const CHAIN_ID = LOCAL_CHAIN.evmChainId;
const CHANNELS = LOCAL_CHAIN.channelsContractAddress;
/** 1,000 input and 100 output tokens at PRICE. */
const REQUEST_COST = 1_200n;

const stacks: BuyerSellerStack[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
});

function setup(options: Partial<BuyerSellerStackOptions> = {}): BuyerSellerStack {
  const stack = setupBuyerSellerStack({
    sellerPricing: { defaults: PRICE },
    announced: { providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } } },
    usage: { promptTokens: 1_000, cachedTokens: 0, completionTokens: 100 },
    maxPerRequestUsdc: 300_000n,
    maxReserveAmountUsdc: 1_000_000n,
    workersContractAddress: WORKERS,
    buyerCapabilities: [CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1],
    ...options,
  });
  stacks.push(stack);
  return stack;
}

/** Send `count` requests one after the other, letting each payment finish. */
async function serve(stack: BuyerSellerStack, count: number, prefix = 'request'): Promise<void> {
  for (let n = 1; n <= count; n += 1) {
    const response = await stack.send(stack.chat(`${prefix}-${n}`));
    expect(response.statusCode).toBe(200);
    await stack.settle();
  }
}

/** The receipt root in the buyer's latest SpendingAuth. */
const signedRoot = (stack: BuyerSellerStack): string | undefined => readReceiptRoot(stack.sentAuths.at(-1)!.metadata);

describe('inference receipts between a real buyer and seller', () => {
  it('every paid response gets a receipt the buyer signs in, and each is provable', async () => {
    const stack = setup();
    await serve(stack, 5);

    const channelId = stack.channelId();
    expect(stack.sellerBilled()).toBe(REQUEST_COST * 5n);
    expect(stack.totalSigned()).toBe(REQUEST_COST * 5n);
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(5);
    expect(stack.getLatestBlockTimestamp).toHaveBeenCalled();

    const workersDomain = makeWorkersDomain(CHAIN_ID, WORKERS);
    const seen = new Set<string>();
    for (let index = 1; index <= 5; index += 1) {
      const proof = stack.seller.getInferenceProof(channelId, index)!;
      const { receipt } = proof;
      expect(receipt).toMatchObject({
        channelId,
        index: BigInt(index),
        worker: stack.sellerAddress,
        cost: REQUEST_COST,
        servedAt: stack.chainTimestampSecs,
      });
      expect(receipt.cumulativeAmount).toBe(REQUEST_COST * BigInt(index));
      seen.add(receipt.requestHash);

      // What AntseedWorkers.inferenceSigned checks, in the same order:
      // the worker signed the receipt,
      expect(recoverInferenceReceiptSigner(workersDomain, receipt, proof.workerSignature)).toBe(stack.sellerAddress);
      // the receipt is a leaf of the root in the metadata,
      expect(receiptRootFromProof(hashInferenceReceipt(receipt), receipt.index, proof.siblings)).toBe(readReceiptRoot(proof.metadata));
      // the buyer signed that metadata with an amount that covers the receipt,
      expect(verifyTypedData(
        makeChannelsDomain(CHAIN_ID, CHANNELS),
        SPENDING_AUTH_TYPES,
        { channelId, cumulativeAmount: proof.cumulativeAmount, metadataHash: keccak256(proof.metadata) },
        proof.buyerSignature,
      )).toBe(stack.buyerAddress);
      expect(receipt.cumulativeAmount <= proof.cumulativeAmount).toBe(true);
    }
    // Five different requests.
    expect(seen.size).toBe(5);
    expect(stack.seller.getInferenceProof(channelId, 6)).toBeNull();
    // The proof is against the SpendingAuth the seller would settle with: the buyer's latest.
    expect(stack.seller.getInferenceProof(channelId, 1)!.metadata).toBe(stack.sentAuths.at(-1)!.metadata);
  }, 60_000);

  it('a restarted buyer still holds the root it signed, and the next receipt extends it over the wire', async () => {
    const stack = setup();
    await serve(stack, 2);
    const channelId = stack.channelId();
    const root = signedRoot(stack)!;
    expect(root).toBeDefined();

    const restarted = stack.restartBuyer();
    expect(stack.buyer).toBe(restarted);
    const sellerPeerId = stack.sellerAddress.slice(2).toLowerCase();
    // Read back from the stored SpendingAuth: the buyer keeps no receipts of its own.
    const metadata = (restarted as unknown as { _metadata: Map<string, { receiptRoot?: string }> })._metadata.get(sellerPeerId);
    expect(metadata?.receiptRoot).toBe(root);

    // Send the next paid request through the restarted buyer manager over the wire.
    await serve(stack, 1, 'later');
    expect(stack.channelId()).toBe(channelId);
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(3);
    expect(signedRoot(stack)).not.toBe(root);
    const proof = stack.seller.getInferenceProof(channelId, 3)!;
    expect(receiptRootFromProof(hashInferenceReceipt(proof.receipt), 3n, proof.siblings)).toBe(readReceiptRoot(proof.metadata));
  }, 60_000);

  it('a restarted seller keeps anchored proofs and continues numbering receipts on the same channel', async () => {
    const stack = setup();
    await serve(stack, 2);
    const channelId = stack.channelId();
    const rootBefore = signedRoot(stack)!;

    stack.restartSeller();
    // Anchored proofs remain provable immediately after seller restart from SQLite.
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(2);
    expect(stack.seller.getInferenceProof(channelId, 1)).not.toBeNull();
    expect(stack.seller.getInferenceProof(channelId, 2)).not.toBeNull();

    await serve(stack, 1, 'after-seller-restart');
    expect(stack.channelId()).toBe(channelId);
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(3);
    expect(signedRoot(stack)).not.toBe(rootBefore);
    const proof3 = stack.seller.getInferenceProof(channelId, 3)!;
    expect(proof3.receipt.index).toBe(3n);
    expect(receiptRootFromProof(hashInferenceReceipt(proof3.receipt), 3n, proof3.siblings)).toBe(readReceiptRoot(proof3.metadata));
  }, 60_000);

  it('works with TCP-coalesced HttpResponse + NeedAuth frames', async () => {
    const stack = setup({ coalesceFrames: true });
    await serve(stack, 3, 'coalesced');
    const channelId = stack.channelId();
    expect(stack.totalSigned()).toBe(REQUEST_COST * 3n);
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(3);
    for (let i = 1; i <= 3; i += 1) {
      const proof = stack.seller.getInferenceProof(channelId, i)!;
      expect(receiptRootFromProof(hashInferenceReceipt(proof.receipt), BigInt(i), proof.siblings)).toBe(readReceiptRoot(proof.metadata));
    }
  }, 60_000);

  it('drops unacknowledged pending rows when a channel closes while preserving anchored proofs', async () => {
    const stack = setup();
    await serve(stack, 1);
    const channelId = stack.channelId();
    // Seed an unacknowledged pending receipt (index 2) directly in the seller ledger.
    const pending = stack.seller.issueInferenceReceipt(channelId, {
      requestId: 'unacked-pending',
      requestHash: keccak256('0x11'),
      responseHash: keccak256('0x22'),
      cost: REQUEST_COST,
      cumulativeAmount: REQUEST_COST * 2n,
      servedAt: Math.floor(Date.now() / 1000),
    });
    expect(pending).not.toBeNull();
    expect(stack.sellerStore.getInferenceReceipts(channelId, 1, 10).map((r) => r.index)).toEqual([1, 2]);

    const lastAuth = stack.sentAuths.at(-1)!;
    const expectedRoot = readReceiptRoot(lastAuth.metadata);
    expect(expectedRoot).toBeDefined();
    expect(expectedRoot).not.toBe(ZeroHash);

    const closeRes = await stack.close();
    expect(closeRes.status).toBe('closed');
    expect(stack.chainClose).toHaveBeenCalledTimes(1);
    expect(stack.closeCalls).toEqual([{
      channelId,
      finalAmount: REQUEST_COST,
      metadata: lastAuth.metadata,
      buyerSig: lastAuth.spendingAuthSig,
    }]);
    expect(readReceiptRoot(stack.closeCalls[0]!.metadata)).toBe(expectedRoot);
    // Pending row #2 is dropped on close; anchored row #1 remains provable.
    expect(stack.sellerStore.getInferenceReceipts(channelId, 1, 10).map((r) => r.index)).toEqual([1]);
    expect(stack.seller.getInferenceProof(channelId, 1)).not.toBeNull();
  }, 60_000);

  it('reconciles persisted SpendingAuth before pruning on startup eviction, and skips pruning when reconciliation fails', async () => {
    const stack = setup();
    await serve(stack, 1);
    const channelId = stack.channelId();
    const anchor1 = stack.sellerStore.getInferenceReceiptAnchor(channelId)!;
    expect(anchor1.receiptCount).toBe(1);

    await serve(stack, 1, 'second');
    expect(stack.sellerStore.getInferenceReceiptAnchor(channelId)?.receiptCount).toBe(2);

    // Seed an unacknowledged pending receipt #3.
    const unacked = stack.seller.issueInferenceReceipt(channelId, {
      requestId: 'unacked-pending-3',
      requestHash: keccak256('0x33'),
      responseHash: keccak256('0x44'),
      cost: REQUEST_COST,
      cumulativeAmount: REQUEST_COST * 3n,
      servedAt: stack.chainTimestampSecs,
    });
    expect(unacked).not.toBeNull();
    expect(stack.sellerStore.getInferenceReceipts(channelId, 1, 10).map((r) => r.index)).toEqual([1, 2, 3]);

    // Roll back inference_receipt_anchors to anchor #1 to simulate a crash between
    // payment_channels upsert (which already holds v6 auth for #2) and ledger.observe().
    stack.sellerStore.setInferenceReceiptAnchor(anchor1);
    expect(stack.sellerStore.getInferenceReceiptAnchor(channelId)?.receiptCount).toBe(1);

    // Mark the channel as already ended/settled on-chain before restart.
    stack.chain.get(channelId)!.status = 2;

    stack.restartSeller();
    await stack.seller.validateHydratedChannels();

    // Startup eviction reconciled persisted SpendingAuth BEFORE calling forget():
    // receipt #2 is now anchored and provable, while unacked #3 was pruned.
    expect(stack.sellerStore.getInferenceReceiptAnchor(channelId)?.receiptCount).toBe(2);
    expect(stack.sellerStore.getInferenceReceipts(channelId, 1, 10).map((r) => r.index)).toEqual([1, 2]);
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(2);
    const proof2 = stack.seller.getInferenceProof(channelId, 2)!;
    expect(proof2).not.toBeNull();
    expect(proof2.receipt.index).toBe(2n);
    expect(receiptRootFromProof(hashInferenceReceipt(proof2.receipt), 2n, proof2.siblings)).toBe(readReceiptRoot(proof2.metadata));

    // If reconciliation throws during startup eviction, forget() must be skipped so rows survive for retry.
    const stackFail = setup();
    await serve(stackFail, 1);
    const chFail = stackFail.channelId();
    const failAnchor1 = stackFail.sellerStore.getInferenceReceiptAnchor(chFail)!;
    await serve(stackFail, 1, 'second-fail');
    stackFail.seller.issueInferenceReceipt(chFail, {
      requestId: 'unacked-fail-3',
      requestHash: keccak256('0x55'),
      responseHash: keccak256('0x66'),
      cost: REQUEST_COST,
      cumulativeAmount: REQUEST_COST * 3n,
      servedAt: stackFail.chainTimestampSecs,
    });
    stackFail.sellerStore.setInferenceReceiptAnchor(failAnchor1);
    stackFail.chain.get(chFail)!.status = 2;

    stackFail.restartSeller();
    const anchorWriteSpy = vi.spyOn(stackFail.sellerStore, 'setInferenceReceiptAnchor').mockImplementationOnce(() => {
      throw new Error('sqlite busy');
    });
    await stackFail.seller.validateHydratedChannels();
    expect(anchorWriteSpy).toHaveBeenCalledTimes(1);
    // Because reconciliation threw, forget() was skipped and all rows [1, 2, 3] remain intact.
    expect(stackFail.sellerStore.getInferenceReceipts(chFail, 1, 10).map((r) => r.index)).toEqual([1, 2, 3]);

    // Once the transient DB error clears, read APIs reconcile the persisted SpendingAuth and prove receipt #2.
    anchorWriteSpy.mockRestore();
    expect(stackFail.seller.getInferenceReceiptCount(chFail)).toBe(2);
    const recoveredProof = stackFail.seller.getInferenceProof(chFail, 2)!;
    expect(recoveredProof).not.toBeNull();
    expect(recoveredProof.receipt.index).toBe(2n);
    expect(receiptRootFromProof(hashInferenceReceipt(recoveredProof.receipt), 2n, recoveredProof.siblings)).toBe(
      readReceiptRoot(recoveredProof.metadata),
    );
    expect(stackFail.sellerStore.getInferenceReceiptAnchor(chFail)?.receiptCount).toBe(2);
  }, 60_000);

  it('keeps one shared fake chain, call spies, and deposit balance across restartSeller() when opening a replacement channel', async () => {
    const initialDeposit = 5_000_000n;
    const stack = setup({ depositUsdc: initialDeposit });
    await serve(stack, 1, 'before-restart');
    const firstChannelId = stack.channelId();
    expect(stack.reserve).toHaveBeenCalledTimes(1);
    expect(stack.chain.has(firstChannelId)).toBe(true);

    stack.restartSeller();

    // Close the first channel and open a replacement channel on the restarted seller.
    const closeRes = await stack.close();
    expect(closeRes.status).toBe('closed');
    expect(stack.chainClose).toHaveBeenCalledTimes(1);
    expect(stack.chain.get(firstChannelId)?.status).toBe(2);

    await serve(stack, 1, 'after-restart-replacement');
    const secondChannelId = stack.channelId();
    expect(secondChannelId).not.toBe(firstChannelId);
    expect(stack.chain.has(secondChannelId)).toBe(true);
    expect(stack.reserve).toHaveBeenCalledTimes(2);

    const depositsClient = new DepositsClient({
      rpcUrl: 'http://127.0.0.1:1',
      contractAddress: '0x' + 'dd'.repeat(20),
      usdcAddress: '0x' + 'ee'.repeat(20),
      evmChainId: CHAIN_ID,
    });
    const balance = await depositsClient.getBuyerBalance(stack.buyerAddress);
    const secondDeposit = stack.chain.get(secondChannelId)!.deposit;
    expect(balance.reserved).toBe(secondDeposit);
    expect(balance.available).toBe(initialDeposit - REQUEST_COST - secondDeposit);
  }, 60_000);

  it('rejects non-canonical high-s SpendingAuth during on-chain session recovery without anchoring receipts', async () => {
    const stack = setup();
    await serve(stack, 1);
    const channelId = stack.channelId();
    const signedIn = stack.sentAuths.at(-1)!;
    // Simulate a seller whose payment_channels row was cleared (forcing _recoverOnChainSession),
    // while the channel remains active on-chain and receipt #1 is pending in inference_receipts.
    const db = (stack.sellerStore as unknown as { _db: { prepare(sql: string): { run(...args: unknown[]): void } } })._db;
    db.prepare('DELETE FROM payment_channels WHERE session_id = ?').run(channelId);
    db.prepare('DELETE FROM inference_receipt_anchors WHERE session_id = ?').run(channelId);
    stack.restartSeller();
    expect(stack.seller.getChannelByPeer(stack.buyerAddress.slice(2).toLowerCase())).toBeNull();

    const secpOrder = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const toHighS = (sigHex: string): string => {
      const parsed = Signature.from(sigHex);
      const highS = (secpOrder - BigInt(parsed.s)).toString(16).padStart(64, '0');
      const flippedV = (parsed.v === 27 ? 28 : 27).toString(16).padStart(2, '0');
      return `${parsed.r}${highS}${flippedV}`;
    };

    // High-s malleable signature must NOT recover the session or anchor receipt #1.
    await stack.signAndSend(REQUEST_COST, signedIn.metadata, toHighS);
    await stack.settle();
    expect(stack.seller.getChannelByPeer(stack.buyerAddress.slice(2).toLowerCase())).toBeNull();
    expect(stack.sellerStore.getInferenceReceiptAnchor(channelId)).toBeNull();

    // Canonical low-s signature recovers the session and anchors receipt #1.
    await stack.signAndSend(REQUEST_COST, signedIn.metadata);
    await stack.settle();
    expect(stack.seller.getChannelByPeer(stack.buyerAddress.slice(2).toLowerCase())?.sessionId).toBe(channelId);
    expect(stack.sellerStore.getInferenceReceiptAnchor(channelId)?.receiptCount).toBe(1);
    expect(stack.seller.getInferenceProof(channelId, 1)).not.toBeNull();
  }, 60_000);

  it('sends no receipt to a buyer that did not ask for them, and the buyer signs what it always did', async () => {
    const withReceipts = setup();
    const without = setup({ buyerCapabilities: [] });
    await serve(withReceipts, 3);
    await serve(without, 3);

    expect(without.seller.getInferenceReceiptCount(without.channelId())).toBe(0);
    expect(without.sentAuths.every((auth) => readReceiptRoot(auth.metadata) === undefined)).toBe(true);
    // Verify wire-level NeedAuth frames: opted-in receives receipts, opted-out receives none.
    const withReceiptsPostResponse = withReceipts.sentNeedAuths.filter((n) => n.lastRequestCost !== undefined);
    expect(withReceiptsPostResponse).toHaveLength(3);
    expect(withReceiptsPostResponse.every((n) => n.receipt !== undefined)).toBe(true);
    const withoutPostResponse = without.sentNeedAuths.filter((n) => n.lastRequestCost !== undefined);
    expect(withoutPostResponse).toHaveLength(3);
    expect(without.sentNeedAuths.every((n) => n.receipt === undefined)).toBe(true);
    // Receipts change the metadata the buyer signs, never an amount.
    expect(withReceipts.sentAuths.map((auth) => auth.cumulativeAmount)).toEqual(without.sentAuths.map((auth) => auth.cumulativeAmount));
    expect(withReceipts.totalSigned()).toBe(without.totalSigned());
  }, 60_000);

  it('a buyer that takes no receipts ignores the ones it is sent', async () => {
    const stack = setup({ buyerIgnoresReceipts: true });
    await serve(stack, 3);

    expect(stack.totalSigned()).toBe(REQUEST_COST * 3n);
    expect(stack.sentAuths.every((auth) => readReceiptRoot(auth.metadata) === undefined)).toBe(true);
    expect(stack.seller.getInferenceReceiptCount(stack.channelId())).toBe(0);
  }, 60_000);

  it('a receipt for a response the buyer did not receive is left out; the request is still paid and later receipts go in', async () => {
    const stack = setup();
    await serve(stack, 1);
    const rootBefore = signedRoot(stack)!;

    // The seller signs the second receipt over another response than the one it sent.
    const issue = SellerPaymentManager.prototype.issueInferenceReceipt;
    const spy = vi.spyOn(stack.seller, 'issueInferenceReceipt').mockImplementationOnce(function (this: SellerPaymentManager, sessionId: string, request: ReceiptRequest) {
      return issue.call(this, sessionId, { ...request, responseHash: keccak256('0x1234') });
    });
    await serve(stack, 1, 'forged');
    expect(spy).toHaveBeenCalledTimes(1);

    const channelId = stack.channelId();
    // Paid in full, with the root unchanged.
    expect(stack.totalSigned()).toBe(REQUEST_COST * 2n);
    expect(signedRoot(stack)).toBe(rootBefore);
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(1);

    // The next response's receipt takes the forged one's number and is signed in.
    await serve(stack, 1, 'honest');
    expect(stack.totalSigned()).toBe(REQUEST_COST * 3n);
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(2);
    expect(stack.seller.getInferenceProof(channelId, 2)!.receipt.cumulativeAmount).toBe(REQUEST_COST * 3n);
    expect(signedRoot(stack)).not.toBe(rootBefore);
  }, 60_000);

  it('a later SpendingAuth without the root does not un-prove the receipts already signed in', async () => {
    const stack = setup();
    await serve(stack, 2);
    const channelId = stack.channelId();
    const signedIn = stack.sentAuths.at(-1)!;

    // The buyer signs one base unit more over the same counts with no receipt root, as a build without receipts would.
    const { receiptRoot: _root, version: _version, ...counts } = decodeSpendingAuthMetadata(signedIn.metadata);
    const rootless = encodeMetadata(counts);
    expect(readReceiptRoot(rootless)).toBeUndefined();
    await stack.signAndSend(REQUEST_COST * 2n + 1n, rootless);
    await stack.settle();
    expect(stack.seller.getAcceptedCumulative(channelId)).toBe(REQUEST_COST * 2n + 1n);

    // Both receipts are still provable, with the SpendingAuth that signed them in.
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(2);
    for (const index of [1, 2]) {
      const proof = stack.seller.getInferenceProof(channelId, index)!;
      expect(proof).toMatchObject({ metadata: signedIn.metadata, cumulativeAmount: REQUEST_COST * 2n, buyerSignature: signedIn.spendingAuthSig });
      expect(receiptRootFromProof(hashInferenceReceipt(proof.receipt), proof.receipt.index, proof.siblings)).toBe(readReceiptRoot(proof.metadata));
    }
  }, 60_000);

  it('requests in parallel each get a receipt, signed in in order', async () => {
    const stack = setup();
    await serve(stack, 1, 'opening');
    const responses = await Promise.all([1, 2, 3, 4].map((n) => stack.send(stack.chat(`parallel-${n}`))));
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200, 200]);
    await stack.settle();

    const channelId = stack.channelId();
    expect(stack.totalSigned()).toBe(REQUEST_COST * 5n);
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(5);
    const totals = [1, 2, 3, 4, 5].map((index) => stack.seller.getInferenceProof(channelId, index)!.receipt.cumulativeAmount);
    expect(totals).toEqual([1, 2, 3, 4, 5].map((n) => REQUEST_COST * BigInt(n)));
  }, 60_000);
});
