/**
 * The buyer's payment manager and inference receipts: what a NeedAuth's receipt
 * changes in the SpendingAuth the buyer signs, and what it never changes.
 */
import { describe, expect, it } from 'vitest';
import { Wallet, ZeroAddress, keccak256, toUtf8Bytes } from 'ethers';
import { toPeerId } from '@antseed/protocol';
import {
  appendReceiptLeaf,
  emptyReceiptTree,
  hashInferenceReceipt,
  makeWorkersDomain,
  nextReceiptProof,
  receiptTreeRoot,
  signInferenceReceipt,
  toInferenceReceiptPayload,
  type InferenceReceipt,
  type InferenceReceiptPayload,
  type ReceiptTreeState,
} from '@antseed/protocol/inference-receipt';
import type { SpendingAuthPayload } from '@antseed/protocol/messages';
import { ZERO_METADATA, decodeSpendingAuthMetadata, readReceiptRoot, type SpendingAuthMetadata } from '@antseed/protocol/signatures';
import { BuyerPaymentManager, type BuyerPaymentConfig } from './buyer-payment-manager.js';
import { CHANNEL_STATUS, type BuyerChannelStore, type StoredChannel } from './channel-store-types.js';
import type { PaymentMux } from './payment-mux.js';

const CHAIN_ID = 31337;
const WORKERS = `0x${'ab'.repeat(20)}`;
const domain = makeWorkersDomain(CHAIN_ID, WORKERS);
const sellerWallet = new Wallet(keccak256(toUtf8Bytes('buyer-receipts-test-seller')));
const buyerWallet = new Wallet(keccak256(toUtf8Bytes('buyer-receipts-test-buyer')));
const SELLER = toPeerId(sellerWallet.address.slice(2).toLowerCase());
const COST = 1_000n;

const hashOf = (text: string): string => keccak256(toUtf8Bytes(text));

/** A store that keeps channels for as long as the test holds it: a restarted manager reads them back. */
function memoryChannelStore(): BuyerChannelStore {
  const channels = new Map<string, StoredChannel>();
  const active = (role: string, buyer: string) =>
    [...channels.values()].filter((c) => c.role === role && c.buyerEvmAddr === buyer && c.status === CHANNEL_STATUS.ACTIVE);
  return {
    upsertChannel: (channel: StoredChannel) => { channels.set(channel.sessionId, { ...channel }); },
    getChannel: (id: string) => channels.get(id) ?? null,
    getActiveChannelByPeerAndBuyer: (peerId: string, role: string, buyer: string) => active(role, buyer).find((c) => c.peerId === peerId) ?? null,
    getActiveChannelsByBuyer: (role: string, buyer: string) => active(role, buyer),
    // As the sqlite store answers: the counters it keeps in columns, not the receipt root,
    // which only the signed bytes hold.
    getChannelMetadata: (channel: StoredChannel): SpendingAuthMetadata => channel.latestMetadata
      ? { ...decodeSpendingAuthMetadata(channel.latestMetadata), workers: undefined, receiptRoot: undefined }
      : { ...ZERO_METADATA },
    replaceMetadataServiceTotals: () => {},
  } as unknown as BuyerChannelStore;
}

function newManager(store: BuyerChannelStore, config: Partial<BuyerPaymentConfig> = { workersContractAddress: WORKERS }): BuyerPaymentManager {
  return new BuyerPaymentManager(
    { peerId: toPeerId(buyerWallet.address.slice(2).toLowerCase()), wallet: buyerWallet },
    {
      rpcUrl: 'http://127.0.0.1:8545',
      depositsContractAddress: `0x${'dd'.repeat(20)}`,
      channelsContractAddress: `0x${'cc'.repeat(20)}`,
      usdcAddress: `0x${'ee'.repeat(20)}`,
      identityRegistryAddress: `0x${'ff'.repeat(20)}`,
      chainId: CHAIN_ID,
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: 1_000_000n,
      maxReserveAmountUsdc: 10_000_000n,
      dataDir: '/nonexistent',
      ...config,
    },
    store,
  );
}

/** The seller's side of the test: it numbers and signs receipts on the tree it believes the buyer holds. */
class TestSeller {
  tree: ReceiptTreeState = emptyReceiptTree();
  total = 0n;

  /** Charge request `n` and sign its receipt, built on `this.tree`. `over` changes what the receipt says. */
  receipt(channelId: string, n: number, over: Partial<InferenceReceipt> = {}): InferenceReceiptPayload {
    this.total += COST;
    const receipt: InferenceReceipt = {
      channelId,
      index: this.tree.count + 1n,
      worker: sellerWallet.address,
      requestHash: hashOf(`request ${n}`),
      responseHash: hashOf(`response ${n}`),
      cost: COST,
      cumulativeAmount: this.total,
      servedAt: Math.floor(Date.now() / 1000),
      ...over,
    };
    const payload = toInferenceReceiptPayload(receipt, signInferenceReceipt(sellerWallet, domain, receipt), nextReceiptProof(this.tree));
    this.next = appendReceiptLeaf(this.tree, hashInferenceReceipt(receipt));
    return payload;
  }

  /** The tree with the latest receipt in it; the seller moves to it once the buyer signs its root. */
  next: ReceiptTreeState = this.tree;
}

async function openChannel(manager: BuyerPaymentManager) {
  const sent: SpendingAuthPayload[] = [];
  const mux = {
    sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); },
    sendReserveAuth: () => {},
  } as unknown as PaymentMux;
  const channelId = await manager.authorizeSpending(SELLER, mux, 10_000n);
  await manager.handleAuthAck(SELLER, { channelId });
  return { sent, mux, channelId };
}

/**
 * The buyer received response `n`, and the seller's NeedAuth for it arrives.
 * `hashes: false` is a response the buyer kept no hashes of; `claimed` is the
 * cost the seller's frame states.
 */
async function pay(
  manager: BuyerPaymentManager,
  mux: PaymentMux,
  channelId: string,
  n: number,
  required: bigint,
  receipt: InferenceReceiptPayload | undefined,
  options: { hashes?: boolean; claimed?: bigint } = {},
): Promise<void> {
  const requestId = `request-${n}`;
  manager.recordDeliveredResponse(SELLER, requestId, { costUsdc: COST });
  if (options.hashes !== false) manager.recordResponseHashes(SELLER, requestId, hashOf(`request ${n}`), hashOf(`response ${n}`));
  await manager.handleNeedAuth(SELLER, {
    channelId,
    requiredCumulativeAmount: required.toString(),
    currentAcceptedCumulative: (required - COST).toString(),
    deposit: '10000000',
    requestId,
    lastRequestCost: (options.claimed ?? COST).toString(),
    ...(receipt ? { receipt } : {}),
  }, mux);
}

const signedRoot = (sent: SpendingAuthPayload[]): string | undefined => readReceiptRoot(sent.at(-1)!.metadata);

describe('BuyerPaymentManager inference receipts', () => {
  it('signs the root with a checked receipt in it, for the amount it would sign anyway', async () => {
    const manager = newManager(memoryChannelStore());
    const { sent, mux, channelId } = await openChannel(manager);
    const seller = new TestSeller();

    await pay(manager, mux, channelId, 1, COST, seller.receipt(channelId, 1));
    expect(signedRoot(sent)).toBe(receiptTreeRoot(seller.next));
    expect(sent.at(-1)!.cumulativeAmount).toBe(COST.toString());

    // The second receipt extends the tree the first is in.
    seller.tree = seller.next;
    await pay(manager, mux, channelId, 2, 2n * COST, seller.receipt(channelId, 2));
    expect(signedRoot(sent)).toBe(receiptTreeRoot(seller.next));
    expect(sent.at(-1)!.cumulativeAmount).toBe((2n * COST).toString());
  });

  it('signs the same amount with or without the receipt, and with a bad one', async () => {
    const amounts: string[][] = [];
    for (const kind of ['none', 'good', 'forged'] as const) {
      const manager = newManager(memoryChannelStore());
      const { sent, mux, channelId } = await openChannel(manager);
      const seller = new TestSeller();
      const receipt = kind === 'none' ? undefined
        : seller.receipt(channelId, 1, kind === 'forged' ? { responseHash: hashOf('another response') } : {});
      await pay(manager, mux, channelId, 1, COST, receipt);
      expect(signedRoot(sent) !== undefined, kind).toBe(kind === 'good');
      amounts.push(sent.map((auth) => auth.cumulativeAmount));
    }
    expect(amounts[1]).toEqual(amounts[0]);
    expect(amounts[2]).toEqual(amounts[0]);
  });

  it('leaves a receipt out when it kept no hashes of the response', async () => {
    const manager = newManager(memoryChannelStore());
    const { sent, mux, channelId } = await openChannel(manager);
    await pay(manager, mux, channelId, 1, COST, new TestSeller().receipt(channelId, 1), { hashes: false });
    expect(signedRoot(sent)).toBeUndefined();
    expect(sent.at(-1)!.cumulativeAmount).toBe(COST.toString());
  });

  it('leaves a receipt out when the seller claims more for the request than the buyer priced it at', async () => {
    const signed: string[] = [];
    for (const withReceipt of [true, false]) {
      const manager = newManager(memoryChannelStore());
      const { sent, mux, channelId } = await openChannel(manager);
      // The frame and the receipt both say 1,500; the buyer priced the response at 1,000.
      const receipt = new TestSeller().receipt(channelId, 1, { cost: 1_500n, cumulativeAmount: 1_500n });
      await pay(manager, mux, channelId, 1, 1_500n, withReceipt ? receipt : undefined, { claimed: 1_500n });
      // A receipt would state a cost the buyer did not verify: it vouches for none.
      expect(signedRoot(sent)).toBeUndefined();
      signed.push(sent.at(-1)!.cumulativeAmount);
    }
    // What it signs for such a frame is what it signed before receipts existed.
    expect(signed[0]).toBe(signed[1]);
  });

  it('ignores receipts without a workers contract address', async () => {
    const manager = newManager(memoryChannelStore(), {});
    expect(manager.checksInferenceReceipts).toBe(false);
    const { sent, mux, channelId } = await openChannel(manager);
    await pay(manager, mux, channelId, 1, COST, new TestSeller().receipt(channelId, 1));
    expect(signedRoot(sent)).toBeUndefined();
    expect(sent.at(-1)!.cumulativeAmount).toBe(COST.toString());
  });

  it('after a restart, extends the root it signed before', async () => {
    const store = memoryChannelStore();
    const before = newManager(store);
    const { sent, mux, channelId } = await openChannel(before);
    const seller = new TestSeller();
    await pay(before, mux, channelId, 1, COST, seller.receipt(channelId, 1));
    const rootOfOne = signedRoot(sent);
    expect(rootOfOne).toBe(receiptTreeRoot(seller.next));
    seller.tree = seller.next;

    // A new manager over the same store: it holds no receipts, only the SpendingAuth it signed.
    const after = newManager(store);
    await pay(after, mux, channelId, 2, 2n * COST, seller.receipt(channelId, 2));
    expect(signedRoot(sent)).toBe(receiptTreeRoot(seller.next));
    expect(signedRoot(sent)).not.toBe(rootOfOne);

    // A receipt built on a tree it never signed (the empty one) does not get in, and the root stays.
    const stale = new TestSeller();
    stale.total = 2n * COST;
    await pay(after, mux, channelId, 3, 3n * COST, stale.receipt(channelId, 3));
    expect(signedRoot(sent)).toBe(receiptTreeRoot(seller.next));
    expect(sent.at(-1)!.cumulativeAmount).toBe((3n * COST).toString());
  });

  it('preserves the signed receipt root across disableMetadataV2Services, resend, extend, close, and worker tails', async () => {
    const store = memoryChannelStore();
    const manager = newManager(store, { workersContractAddress: WORKERS, disableMetadataV2Services: true });
    const { sent, mux, channelId } = await openChannel(manager);
    const seller = new TestSeller();

    await pay(manager, mux, channelId, 1, COST, seller.receipt(channelId, 1));
    const expectedRoot = receiptTreeRoot(seller.next);
    expect(signedRoot(sent)).toBe(expectedRoot);

    await manager.resendCurrentSpendingAuth(SELLER, mux);
    expect(signedRoot(sent)).toBe(expectedRoot);

    await manager.extendCurrentSpendingAuth(SELLER, COST, mux, 2n * COST);
    expect(signedRoot(sent)).toBe(expectedRoot);

    const closeReq = await manager.buildCloseChannelRequest(SELLER, { includeAuth: true, channelId });
    expect(closeReq.metadata && readReceiptRoot(closeReq.metadata)).toBe(expectedRoot);

    // Worker attribution tail survives alongside v6 receiptRoot.
    const poolStore = memoryChannelStore();
    const poolManager = newManager(poolStore, { workersContractAddress: WORKERS });
    const pool = await openChannel(poolManager);
    const poolSeller = new TestSeller();
    const workerAddr = new Wallet(keccak256(toUtf8Bytes('pool-worker-1'))).address;
    poolManager.recordWorkerAttribution(SELLER, 'request-1', [workerAddr]);
    poolManager.recordWorkerDelivery(SELLER, 'request-1', { inputTokens: 100n, cachedInputTokens: 0n, outputTokens: 50n }, workerAddr);
    await pay(poolManager, pool.mux, pool.channelId, 1, COST, poolSeller.receipt(pool.channelId, 1));
    const latestMeta = decodeSpendingAuthMetadata(pool.sent.at(-1)!.metadata);
    expect(latestMeta.receiptRoot).toBe(receiptTreeRoot(poolSeller.next));
    expect(latestMeta.workers?.map((w) => ({ worker: w.worker.toLowerCase(), cumulativeAmount: w.cumulativeAmount })))
      .toEqual([{ worker: workerAddr.toLowerCase(), cumulativeAmount: COST }]);
  });

  it('refuses a workers contract address that is not a non-zero address', () => {
    expect(() => newManager(memoryChannelStore(), { workersContractAddress: '0x1234' })).toThrow('Invalid workers contract address');
    expect(() => newManager(memoryChannelStore(), { workersContractAddress: ZeroAddress })).toThrow('Invalid workers contract address');
  });
});
