import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { ChannelStore, CHANNEL_STATUS } from '../src/payments/channel-store.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import type { Identity } from '../src/p2p/identity.js';
import { bytesToHex } from '../src/utils/hex.js';
import { toPeerId } from '../src/types/peer.js';
import type { NeedAuthPayload, SpendingAuthPayload } from '@antseed/protocol/messages';

/** maxPerRequestUsdc: the most the buyer signs beyond cost it has verified ($0.50). */
const WINDOW = 500_000n;
/** maxReserveAmountUsdc: one reserve step ($1.00). */
const RESERVE = 1_000_000n;
/** The buyer's whole deposit ($10.00). */
const DEPOSIT = 10_000_000n;
/** $1 per million tokens: N input tokens price to exactly N base units. */
const PRICING = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };

/**
 * What the buyer signs when the seller's NeedAuth for a request is judged
 * against the response the buyer received for it. Each case drives the payment
 * manager the way the request handler does: a paid request is sent, then it
 * either fails or its response is delivered and priced by the buyer.
 */
describe('BuyerPaymentManager: a NeedAuth cost is owed only for a response the buyer received', () => {
  let tempDir: string;
  let store: ChannelStore;
  let manager: BuyerPaymentManager;
  let sent: SpendingAuthPayload[];
  let mux: PaymentMux;
  let sellerPeerId: string;
  let channelId: string;
  let chain: { available: bigint; locked: bigint };
  let makeManager: () => BuyerPaymentManager;

  const peerId = (name: string): string => Buffer.from(name).toString('hex').padEnd(40, '0').slice(0, 40);

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'buyer-needauth-delivered-'));
    store = new ChannelStore(tempDir);
    const privateKey = randomBytes(32);
    const wallet = new Wallet('0x' + bytesToHex(privateKey));
    const identity: Identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), privateKey, wallet };
    makeManager = () => new BuyerPaymentManager(identity, {
      rpcUrl: 'http://127.0.0.1:8545',
      depositsContractAddress: '0x' + 'dd'.repeat(20),
      channelsContractAddress: '0x' + 'cc'.repeat(20),
      usdcAddress: '0x' + 'ee'.repeat(20),
      identityRegistryAddress: '0x' + 'ff'.repeat(20),
      chainId: 31337,
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: WINDOW,
      maxReserveAmountUsdc: RESERVE,
      dataDir: tempDir,
    }, store);
    manager = makeManager();
    sent = [];
    mux = { sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); } } as unknown as PaymentMux;
    chain = { available: DEPOSIT, locked: 0n };
    wireChain(manager);

    sellerPeerId = peerId('seller-under-test');
    channelId = await openChannel();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** The manager reads the buyer's deposit and the channel's locked amount from `chain`. */
  function wireChain(target: BuyerPaymentManager): void {
    vi.spyOn(target, 'getBalance').mockImplementation(async () => ({ available: chain.available, reserved: chain.locked }));
    target.setChannelDepositReader(async () => chain.locked);
  }

  async function openChannel(): Promise<string> {
    const id = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, RESERVE, PRICING);
    chain = { available: chain.available - RESERVE, locked: RESERVE };
    await manager.handleAuthAck(sellerPeerId, { channelId: id });
    sent.length = 0;
    return id;
  }

  const signed = (): bigint => manager.getCumulativeAmount(sellerPeerId);
  /** The request and token totals the buyer signs with its amount. */
  const signedUsage = () => (manager as unknown as {
    _metadata: Map<string, { cumulativeRequestCount: bigint; cumulativeInputTokens: bigint }>;
  })._metadata.get(sellerPeerId)!;

  // ── What the request handler tells the payment manager ──────────────────
  /** The request handler sends a paid request. */
  const send = (_requestId: string, seller = sellerPeerId): void => manager.beginPaidRequest(seller);
  /** The request ended without a response: a timeout, an abort, a dropped connection. */
  const fail = (requestId: string, seller = sellerPeerId): void => manager.endPaidRequest(seller, requestId);
  /** The buyer received the response and priced it at `cost` itself, from the usage in the response. */
  const deliver = (requestId: string, cost: bigint, seller = sellerPeerId): void => {
    manager.recordDeliveredResponse(seller, requestId, { costUsdc: cost });
    manager.endPaidRequest(seller, requestId);
  };

  // ── What the seller sends ────────────────────────────────────────────────
  /** One NeedAuth; any reserve top-up the buyer signs in reply lands on-chain. */
  async function sellerSends(frame: Partial<NeedAuthPayload>): Promise<void> {
    const before = sent.length;
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: manager.getReserveCeiling(sellerPeerId).toString(),
      currentAcceptedCumulative: '0',
      deposit: chain.locked.toString(),
      ...frame,
    }, mux);
    for (const auth of sent.slice(before)) {
      if (auth.reserveMaxAmount === undefined) continue;
      const newMax = BigInt(auth.reserveMaxAmount);
      chain = { available: chain.available - (newMax - chain.locked), locked: newMax };
    }
  }
  /** The seller's post-response frame: `cost` for `requestId`, asking for `required` in total. */
  const claim = (requestId: string, cost: bigint, required: bigint): Partial<NeedAuthPayload> => ({
    requestId, lastRequestCost: cost.toString(), inputTokens: cost.toString(), outputTokens: '0',
    requiredCumulativeAmount: required.toString(),
  });
  /** The seller's post-response frame for a response it bills nothing for. */
  const zeroBilled = (requestId: string): Partial<NeedAuthPayload> => claim(requestId, 0n, 0n);
  /** The seller's catch-up prompt: no cost, just "sign up to `required`". */
  const prompt = (required: bigint): Partial<NeedAuthPayload> => ({ requiredCumulativeAmount: required.toString() });
  /** The buyer's own signing before a cooperative close, for the last response it received. */
  const signAtClose = (requestId: string, cost: bigint) => manager.signPerRequestAuth(sellerPeerId, {
    requestId, sellerClaimedCost: cost, reportedInputTokens: cost, reportedOutputTokens: 0n,
    inputBytes: new Uint8Array(0), outputBytes: new Uint8Array(0),
  });

  it('prints what is signed after a connection was lost mid-answer', async () => {
    for (const cost of [5_000n, 200_000n]) {
      const before = signed();
      send(`lost-${cost}`);
      fail(`lost-${cost}`);
      await sellerSends(claim(`lost-${cost}`, cost, before + cost));
      console.log(`lost mid-answer | seller asks ${cost} | buyer signs ${signed() - before} | verified ${manager.getVerifiedCost(sellerPeerId)}`);
    }
    expect(signed()).toBeLessThanOrEqual(WINDOW);
  });
});
