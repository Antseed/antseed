import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { ChannelStore, CHANNEL_STATUS } from '../src/payments/channel-store.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import type { Identity } from '../src/p2p/identity.js';
import { bytesToHex } from '../src/utils/hex.js';
import { toPeerId } from '../src/types/peer.js';
import { ANTSEED_STREAMING_RESPONSE_HEADER } from '../src/types/http.js';
import type { NeedAuthPayload, SpendingAuthPayload } from '@antseed/protocol/messages';
import { SellerSessionTracker } from '../src/metering/seller-session-tracker.js';
import { ReceiptGenerator } from '../src/metering/receipt-generator.js';
import type { MeteringStorage } from '../src/metering/storage.js';
import { setupBuyerSellerStack } from './helpers/buyer-seller-stack.js';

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
  let buyerIdentity: Identity;

  const peerId = (name: string): string => Buffer.from(name).toString('hex').padEnd(40, '0').slice(0, 40);

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'buyer-needauth-delivered-'));
    store = new ChannelStore(tempDir);
    const privateKey = randomBytes(32);
    const wallet = new Wallet('0x' + bytesToHex(privateKey));
    const identity: Identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), privateKey, wallet };
    buyerIdentity = identity;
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
  /** The seller's catch-up prompt: no cost, just "sign up to `required`". */
  const prompt = (required: bigint): Partial<NeedAuthPayload> => ({ requiredCumulativeAmount: required.toString() });
  /** The buyer's own signing before a cooperative close, for the last response it received. */
  const signAtClose = (requestId: string, cost: bigint) => manager.signPerRequestAuth(sellerPeerId, {
    requestId, sellerClaimedCost: cost, reportedInputTokens: cost, reportedOutputTokens: 0n,
    inputBytes: new Uint8Array(0), outputBytes: new Uint8Array(0),
  });

  it('gap 1: a request that got no response is never verified, on this channel or a later one', async () => {
    send('timed-out');
    fail('timed-out');
    // The buyer cut it off after sending it: the seller may have served it, so
    // its claim is answered like a prompt, inside the window, with nothing verified.
    await sellerSends(claim('timed-out', 900_000n, 900_000n));
    expect(manager.getVerifiedCost(sellerPeerId), 'verified a cost for a request that got no response').toBe(0n);
    expect(signed()).toBe(WINDOW);

    // The channel ends and the buyer opens another with the same seller.
    manager.retireSession(sellerPeerId, CHANNEL_STATUS.SETTLED);
    channelId = await openChannel();
    await sellerSends(claim('timed-out', 400_000n, 400_000n));
    expect(signed(), 'signed on a later channel for a request that got no response').toBe(0n);
  });

  /** Holds the next reserve top-up at its balance read, so NeedAuths can arrive while it is pending. */
  function holdNextTopUp(): { asked: ReturnType<typeof vi.spyOn>; release: () => void } {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(manager.getBalance).mockImplementationOnce(async () => {
      await held;
      return { available: chain.available, reserved: chain.locked };
    });
    return { asked: vi.spyOn(manager, 'topUpReserve'), release };
  }

  it('gap 2: a cost partly signed at the reserve ceiling is not paid again at close after a prompt signed the rest', async () => {
    const topUp = holdNextTopUp();
    send('r1');
    deliver('r1', 700_000n);
    const first = sellerSends(claim('r1', 700_000n, 700_000n));
    await vi.waitFor(() => expect(topUp.asked).toHaveBeenCalledTimes(1));
    expect(signed()).toBe(700_000n);

    // r2 costs 500k: 300k fits under the ceiling while the top-up is pending.
    send('r2');
    deliver('r2', 500_000n);
    const second = sellerSends(claim('r2', 500_000n, 1_200_000n));
    await vi.waitFor(() => expect(topUp.asked).toHaveBeenCalledTimes(2));
    expect(signed()).toBe(RESERVE);
    topUp.release();
    await Promise.all([first, second]);
    expect(manager.getReserveCeiling(sellerPeerId)).toBe(2n * RESERVE);

    // The top-up landed; the seller prompts for what it served, then the buyer closes.
    await sellerSends(prompt(1_200_000n));
    expect(signed()).toBe(1_200_000n);
    await signAtClose('r2', 500_000n);
    expect(signed(), 'the remainder of r2 was paid twice').toBe(1_200_000n);
  });

  it('gap 3: a cost counted while a top-up was pending is signed by the buyer at close, without a seller prompt', async () => {
    const topUp = holdNextTopUp();
    // r1 uses the whole reserve; the buyer signs it and starts a top-up.
    send('r1');
    deliver('r1', RESERVE);
    const first = sellerSends(claim('r1', RESERVE, RESERVE));
    await vi.waitFor(() => expect(topUp.asked).toHaveBeenCalledTimes(1));
    // r2's cost arrives before the top-up is signed: nothing more fits under the ceiling.
    send('r2');
    deliver('r2', 300_000n);
    const second = sellerSends(claim('r2', 300_000n, 1_300_000n));
    await vi.waitFor(() => expect(topUp.asked).toHaveBeenCalledTimes(2));
    expect(signed()).toBe(RESERVE);
    topUp.release();
    await Promise.all([first, second]);
    expect(manager.getReserveCeiling(sellerPeerId)).toBe(2n * RESERVE);

    await signAtClose('r2', 300_000n);
    expect(signed(), 'the close would be refused as pending').toBe(1_300_000n);
    // r2 is in the usage the close signs, though its cost was counted before.
    const meta = (manager as unknown as { _metadata: Map<string, { cumulativeRequestCount: bigint; cumulativeInputTokens: bigint }> })._metadata.get(sellerPeerId)!;
    expect(meta.cumulativeRequestCount, 'r2 is missing from the signed usage').toBe(2n);
    expect(meta.cumulativeInputTokens).toBe(RESERVE + 300_000n);
  });

  it('gap 4: a long-running request stays chargeable however many other requests the buyer sends meanwhile', async () => {
    send('long-running');
    for (let i = 0; i < 3_000; i += 1) {
      const other = peerId(`other-seller-${i % 7}`);
      send(`other-${i}`, other);
      deliver(`other-${i}`, 1_000n, other);
    }
    deliver('long-running', 200_000n);
    await sellerSends(claim('long-running', 200_000n, 200_000n));
    expect(signed(), 'the honest seller was refused').toBe(200_000n);
  });

  it('gap 5: a claim above what the buyer priced the delivered response at counts only up to that price', async () => {
    send('served');
    deliver('served', 10_000n);
    // The token counts are the seller's own, so they always price to the claimed cost.
    await sellerSends(claim('served', 900_000n, 900_000n));
    // What the response shows, within the 1.4x cost tolerance, is verified ...
    expect(manager.getVerifiedCost(sellerPeerId), 'verified a cost the response does not show').toBe(14_000n);
    // ... and the rest is signed only as far as the overdraft window reaches.
    expect(signed()).toBe(14_000n + WINDOW);

    // Nothing more: the response is counted, and no NeedAuth reopens the window.
    await sellerSends(claim('served', 900_000n, 900_000n));
    await sellerSends(prompt(900_000n));
    expect(signed()).toBe(14_000n + WINDOW);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(14_000n);
    expect(manager.getReserveCeiling(sellerPeerId), 'a top-up was signed').toBe(RESERVE);
  });

  it('pays a charge for a response it could not price inside the overdraft window, and its 402 retry does not reopen the window for it', async () => {
    send('no-usage-1');
    deliver('no-usage-1', 0n);
    await sellerSends(claim('no-usage-1', 100_000n, 100_000n));
    expect(signed(), 'an honest seller went unpaid').toBe(100_000n);
    expect(manager.getVerifiedCost(sellerPeerId), 'verified a cost the response does not show').toBe(0n);

    send('no-usage-2');
    deliver('no-usage-2', 0n);
    await sellerSends(claim('no-usage-2', WINDOW, 100_000n + WINDOW));
    expect(signed(), 'signed past the overdraft window').toBe(WINDOW);

    // The seller's next 402 asks for all it has served. The buyer priced both responses at nothing,
    // so nothing is owed for them past the window: the retry signs nothing more.
    await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 100_000n + WINDOW);
    expect(signed()).toBe(WINDOW);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
  });

  it('signs an honest claim for exactly what it asks', async () => {
    send('served');
    deliver('served', 10_000n);
    await sellerSends(claim('served', 10_000n, 10_000n));
    expect(signed()).toBe(10_000n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(10_000n);
  });

  it('a response a catch-up prompt already signed for is not paid again at close', async () => {
    send('r1');
    deliver('r1', 100_000n);
    // The seller's cost frame is lost; its prompt before the next request is signed inside the window.
    await sellerSends(prompt(100_000n));
    expect(signed()).toBe(100_000n);
    await signAtClose('r1', 100_000n);
    expect(signed(), 'r1 was paid twice').toBe(100_000n);
  });

  it('charges one delivered response once, and the same request again only if it is delivered again', async () => {
    send('r1');
    deliver('r1', 100_000n);
    await sellerSends(claim('r1', 100_000n, 100_000n));
    expect(signed()).toBe(100_000n);
    await sellerSends(claim('r1', 100_000n, 200_000n));
    expect(signed(), 'signed twice for one response').toBe(100_000n);

    // The buyer retries the request and the retry gets no response: nothing more is verified.
    send('r1');
    fail('r1');
    await sellerSends(claim('r1', 100_000n, 200_000n));
    expect(manager.getVerifiedCost(sellerPeerId), 'verified a retry that got no response').toBe(100_000n);
    expect(signed()).toBeLessThanOrEqual(100_000n + WINDOW);
  });

  it('refuses a claim that arrives before the response it is for, without waiting, and pays that response once at close', async () => {
    // The request path records a response before the seller's frame for it can be judged
    // (see the real-stack probe that delivers both in one chunk). A claim ahead of its
    // response is therefore not an honest seller's: it is refused at once.
    send('early');
    await sellerSends(claim('early', 50_000n, 50_000n));
    expect(signed()).toBe(0n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

    // The response then arrives. The buyer's own signing before a close pays it, once.
    deliver('early', 50_000n);
    await signAtClose('early', 50_000n);
    expect(signed()).toBe(50_000n);
    await sellerSends(claim('early', 50_000n, 100_000n));
    expect(signed()).toBe(50_000n);

    // A claim for a request that then fails verifies nothing.
    send('aborted');
    await sellerSends(claim('aborted', 50_000n, 100_000n));
    fail('aborted');
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(50_000n);
  });
  // ── Further cases: what else must hold for the rule above ────────────────

  it('a response is chargeable only on the channel it arrived on', async () => {
    send('r1');
    deliver('r1', 100_000n);
    manager.retireSession(sellerPeerId, CHANNEL_STATUS.SETTLED);
    channelId = await openChannel();
    await sellerSends(claim('r1', 100_000n, 100_000n));
    expect(signed(), 'charged on a later channel for a response from an earlier one').toBe(0n);

    // The buyer's own signing on the new channel does not count it either.
    send('r2');
    deliver('r2', 50_000n);
    await signAtClose('r2', 50_000n);
    expect(signed(), 'the earlier channel\'s response was paid on this one').toBe(50_000n);
  });

  it('a seller cannot charge for a response another seller delivered under the same request ID', async () => {
    const other = peerId('other-seller');
    send('shared-id', other);
    deliver('shared-id', 100_000n, other);
    await sellerSends(claim('shared-id', 100_000n, 100_000n));
    expect(signed()).toBe(0n);
  });

  it('signs a claim below what the buyer priced, and nothing more for that response at close', async () => {
    send('r1');
    deliver('r1', 100_000n);
    await sellerSends(claim('r1', 60_000n, 60_000n));
    expect(signed()).toBe(60_000n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(60_000n);
    await signAtClose('r1', 100_000n);
    expect(signed(), 'paid more than the seller asked for').toBe(60_000n);
  });

  it('counts a claim in full up to the cost tolerance, and no further', async () => {
    send('at-limit');
    deliver('at-limit', 10_000n);
    await sellerSends(claim('at-limit', 14_000n, 14_000n));
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(14_000n);

    send('over-limit');
    deliver('over-limit', 10_000n);
    await sellerSends(claim('over-limit', 14_001n, 28_001n));
    expect(manager.getVerifiedCost(sellerPeerId), 'verified past the tolerance').toBe(28_000n);
    // Signed as asked: it is inside the overdraft window.
    expect(signed()).toBe(28_001n);
  });

  it('after a buyer restart, refuses a claim for a response from before it, and still signs the seller\'s prompt for it', async () => {
    send('before-restart');
    deliver('before-restart', 100_000n);

    manager = makeManager();
    wireChain(manager);
    await sellerSends(claim('before-restart', 100_000n, 100_000n));
    expect(signed(), 'a claim for a response the restarted buyer never saw').toBe(0n);
    await sellerSends(prompt(100_000n));
    expect(signed(), 'the honest seller was not paid after the restart').toBe(100_000n);
  });

  it('owes nothing for a response both sides price at zero, and a zero-cost frame does not use up a priced response', async () => {
    const zero = (requestId: string): Partial<NeedAuthPayload> => ({ ...claim(requestId, 0n, 0n), lastRequestCost: '0', inputTokens: '0' });
    send('free-answer');
    deliver('free-answer', 0n);
    await sellerSends(zero('free-answer'));
    await sellerSends(claim('free-answer', 100_000n, 100_000n));
    expect(manager.getVerifiedCost(sellerPeerId), 'verified a cost for a free answer').toBe(0n);
    expect(signed()).toBe(0n);

    // A zero-cost frame for a response the buyer priced above zero (an earlier
    // attempt's frame, after a retry kept the ID) leaves that response chargeable.
    send('priced');
    deliver('priced', 100_000n);
    await sellerSends(zero('priced'));
    await sellerSends(claim('priced', 100_000n, 100_000n));
    expect(signed()).toBe(100_000n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_000n);
  });

  it('a 402 retry that reopens the window takes the responses before it as paid, at close too', async () => {
    send('r1');
    deliver('r1', 10_000n);
    // An over-claim uses up the window: verified 14k, signed 14k + the window.
    await sellerSends(claim('r1', 900_000n, 900_000n));
    expect(signed()).toBe(14_000n + WINDOW);
    send('r2');
    deliver('r2', 50_000n);
    // r2's cost frame is lost. The next request gets a 402 for everything the seller served; the buyer reopens the window.
    await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 14_000n + WINDOW + 50_000n);
    const afterReopen = signed();
    expect(afterReopen).toBe(14_000n + WINDOW + 50_000n);

    await sellerSends(claim('r2', 50_000n, afterReopen + 50_000n));
    expect(signed(), 'r2 charged again after the 402 paid it').toBe(afterReopen);
    await signAtClose('r2', 50_000n);
    expect(signed(), 'r2 paid again at close after the 402 paid it').toBe(afterReopen);
  });

  it('signs at close for every response whose cost frame never arrived, once each', async () => {
    for (const [requestId, cost] of [['r1', 100_000n], ['r2', 200_000n], ['r3', 50_000n]] as const) {
      send(requestId);
      deliver(requestId, cost);
    }
    await signAtClose('r3', 50_000n);
    expect(signed()).toBe(350_000n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(350_000n);
    for (const requestId of ['r1', 'r2', 'r3']) await sellerSends(claim(requestId, 100_000n, 450_000n));
    expect(signed(), 'a response paid at close was charged again').toBe(350_000n);
    await signAtClose('r3', 50_000n);
    expect(signed(), 'close signed twice').toBe(350_000n);
  });

  it('keeps at most 512 uncounted responses per seller, dropping the oldest', async () => {
    for (let i = 0; i < 1_100; i += 1) {
      send(`r${i}`);
      deliver(`r${i}`, 1n);
    }
    await sellerSends(claim('r0', 1n, 1n));
    expect(signed(), 'the oldest response is still held').toBe(0n);
    await sellerSends(claim('r1099', 1n, 1n));
    expect(signed()).toBe(1n);
  });

  it('does not pay a counted response again at close however many requests other sellers are charged for meanwhile', async () => {
    send('r1');
    deliver('r1', 100_000n);
    await sellerSends(claim('r1', 100_000n, 100_000n));
    expect(signed()).toBe(100_000n);

    // Another seller's channel is busy until this seller's channel closes.
    const other = peerId('busy-other-seller');
    const otherChannel = await manager.authorizeSpending(other, mux, 10_000n, RESERVE, PRICING);
    await manager.handleAuthAck(other, { channelId: otherChannel });
    for (let i = 0; i < 600; i += 1) {
      send(`other-${i}`, other);
      deliver(`other-${i}`, 1n, other);
      await manager.handleNeedAuth(other, {
        channelId: otherChannel, requestId: `other-${i}`, lastRequestCost: '1', inputTokens: '1', outputTokens: '0',
        requiredCumulativeAmount: String(i + 1), currentAcceptedCumulative: '0', deposit: RESERVE.toString(),
      }, mux);
    }
    expect(manager.getCumulativeAmount(other)).toBe(600n);

    await signAtClose('r1', 100_000n);
    expect(signed(), 'r1 paid again at close').toBe(100_000n);
  });

  it('counts concurrent claims for two delivered responses once each', async () => {
    send('a');
    deliver('a', 40_000n);
    send('b');
    deliver('b', 60_000n);
    await Promise.all([
      sellerSends(claim('a', 40_000n, 40_000n)),
      sellerSends(claim('b', 60_000n, 100_000n)),
    ]);
    expect(signed()).toBe(100_000n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_000n);
  });

  describe('pre-content failed streams and cross-seller requestId isolation', () => {
    const encoder = new TextEncoder();

    function makeNegotiator(): BuyerPaymentNegotiator {
      return new BuyerPaymentNegotiator(buyerIdentity, manager, null, null, store, {}, { emit: () => true });
    }

    function failedStream(inputTokens: number): void {
      send('failed');
      const body = encoder.encode(`data: {"type":"message_start","message":{"content":[],"usage":{"input_tokens":${inputTokens}}}}\n\n`);
      makeNegotiator().estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        { requestId: 'failed', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body },
        'example', 'failed', encoder.encode('{"stream":true}'), true,
      );
      manager.endPaidRequest(sellerPeerId, 'failed', true, true);
    }

    it.each([0, 50_000])('a waiver with %i input tokens signs earlier spend without attributing a delivery', async (tokens) => {
      const spend = vi.fn();
      manager.setSpendListener(spend);
      send('earlier');
      deliver('earlier', 10_000n);
      failedStream(tokens);
      await sellerSends(claim('failed', 0n, 10_000n));
      expect(signed()).toBe(10_000n);
      expect(store.getChannelMetadata(store.getChannel(channelId)!).cumulativeRequestCount).toBe(0n);
      expect(spend).toHaveBeenCalledWith(expect.objectContaining({ requestId: null, amountUsdc: '10000' }));
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      // A bare prompt never reopens the overdraft window.
      await sellerSends(prompt(WINDOW + 50_000n));
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(signed()).toBe(WINDOW);
      // A 402 catch-up verifies only the earlier ordinary delivery, never the waived cap.
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, WINDOW + 50_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(10_000n);
      expect(signed()).toBe(WINDOW + 10_000n);
    });

    it('does not sign for a pre-content cap at an unprompted close', async () => {
      failedStream(600_000);
      await signAtClose('failed', 600_000n);
      expect(signed()).toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });

    it('counts an ordinary delivery before a legacy cap on 402 catch-up and never again at close', async () => {
      send('ordinary');
      deliver('ordinary', 600_000n);
      failedStream(600_000);

      // Both the ordinary NeedAuth and the failed stream's waiver were lost.
      // A bare prompt fills only the overdraft window; the 402 catch-up reconciles
      // the ordinary delivery first without touching the failed-stream cap.
      await sellerSends(prompt(600_000n));
      expect(signed()).toBe(WINDOW);
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 600_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(600_000n);
      expect(signed()).toBe(600_000n);
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 600_000n);
      expect(signed()).toBe(600_000n);
      await signAtClose('ordinary', 600_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(600_000n);
      expect(signed()).toBe(600_000n);
    });

    it('recovers a lost legacy claim above the window only on explicit 402 catch-up and only once', async () => {
      failedStream(600_000);
      await sellerSends(prompt(600_000n));
      expect(signed()).toBe(WINDOW);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 600_000n);
      expect(signed()).toBe(600_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(600_000n);
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 600_000n);
      await signAtClose('failed', 600_000n);
      expect(signed()).toBe(600_000n);
      await sellerSends(claim('failed', 600_000n, 1_200_000n));
      expect(signed()).toBe(600_000n);
    });

    it('does not recover a legacy pre-content cap on 402 catch-up for a worker seller', async () => {
      manager.markWorkerSeller(sellerPeerId);
      failedStream(600_000);
      await sellerSends(prompt(600_000n));
      expect(signed()).toBe(WINDOW);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 600_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(signed()).toBe(WINDOW);
    });

    it('0-usage early-failed 200 Responses stream (including omitted content-type) records no payable cost, does not bump requestCount, and refuses NeedAuth overdraft', async () => {
      const negotiator = makeNegotiator();
      const spendEvents: unknown[] = [];
      manager.setSpendListener((event) => { spendEvents.push(event); });

      const peer = { peerId: toPeerId(sellerPeerId) };
      const body = encoder.encode(
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress","output":[]}}\n\n' +
        'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_1","status":"failed","output":[],"error":{"code":"server_is_overloaded","message":"overloaded"}}}\n\n',
      );
      const reqBody = encoder.encode(JSON.stringify({ model: 'gpt-5', stream: true, input: 'hello' }));

      send('req-early-fail-zero');
      negotiator.estimateCostFromResponse(
        peer,
        { requestId: 'req-early-fail-zero', statusCode: 200, headers: {}, body },
        'gpt-5',
        'req-early-fail-zero',
        reqBody,
      );
      manager.endPaidRequest(sellerPeerId, 'req-early-fail-zero', true, true);

      expect((negotiator as unknown as { _lastResponseCost: Map<string, unknown> })._lastResponseCost.get(sellerPeerId)).toBeUndefined();
      expect(store.getChannel(channelId)?.requestCount).toBe(0);

      // Even if a misbehaving seller claims a positive cost for that failed request,
      // the zero cap means NeedAuth is refused outright (not signed out of the overdraft window).
      await sellerSends(claim('req-early-fail-zero', 50_000n, 50_000n));
      expect(signed()).toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(spendEvents).toHaveLength(0);
    });

    it('input-usage early-failed 200 streams (Anthropic error, Responses response.failed, and pre-content premature EOF) record a cutOff cap: updated sellers billing 0 charge $0 (and never collect on catch-up), so failover to Seller B pays ONLY Seller B', async () => {
      const negotiator = makeNegotiator();
      const spendEvents: Array<{ sellerPeerId: string; requestId: string | null; amountUsdc: string }> = [];
      manager.setSpendListener((event) => { spendEvents.push(event); });

      const sellerB = peerId('healthy-seller-b');
      const channelB = await manager.authorizeSpending(sellerB, mux, 10_000n, RESERVE, PRICING);
      chain = { available: chain.available - RESERVE, locked: chain.locked + RESERVE };
      await manager.handleAuthAck(sellerB, { channelId: channelB });
      sent.length = 0;

      const cases: Array<{ name: string; requestId: string; headers: Record<string, string>; body: string; reqBody: string }> = [
        {
          name: 'Anthropic message_start with input_tokens -> event: error',
          requestId: 'req-anthropic-early-err',
          headers: { 'content-type': 'text/event-stream' },
          body:
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n' +
            'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
          reqBody: JSON.stringify({ model: 'claude-test', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        },
        {
          name: 'Responses response.failed with input_tokens',
          requestId: 'req-responses-early-err',
          headers: {},
          body:
            'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_2","status":"in_progress","output":[]}}\n\n' +
            'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_2","status":"failed","output":[],"error":{"code":"server_is_overloaded"},"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n',
          reqBody: JSON.stringify({ model: 'gpt-5', stream: true, input: 'hi' }),
        },
        {
          name: 'Anthropic pre-content premature EOF after message_start',
          requestId: 'req-anthropic-early-eof',
          headers: { 'content-type': 'text/event-stream' },
          body:
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2","type":"message","role":"assistant","content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n',
          reqBody: JSON.stringify({ model: 'claude-test', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        },
      ];

      for (const tc of cases) {
        send(tc.requestId, sellerPeerId);
        negotiator.estimateCostFromResponse(
          { peerId: toPeerId(sellerPeerId) },
          { requestId: tc.requestId, statusCode: 200, headers: tc.headers, body: encoder.encode(tc.body) },
          'gpt-5',
          tc.requestId,
          encoder.encode(tc.reqBody),
        );
        manager.endPaidRequest(sellerPeerId, tc.requestId, true, true);
        // Updated Option A seller bills 0 for the pre-content failed stream.
        await sellerSends(claim(tc.requestId, 0n, 0n));
        expect(signed(), `${tc.name}: updated Seller A billing 0 must sign 0n`).toBe(0n);
        expect(manager.getVerifiedCost(sellerPeerId), `${tc.name}: Seller A verifiedCost must remain 0`).toBe(0n);
      }
      expect((negotiator as unknown as { _lastResponseCost: Map<string, unknown> })._lastResponseCost.get(sellerPeerId)).toBeUndefined();
      expect(store.getChannel(channelId)?.requestCount).toBe(0);
      expect(spendEvents).toHaveLength(0);

      // Failover to Seller B succeeds and is paid normally once.
      const healthyBody = encoder.encode(
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_ok","status":"in_progress","output":[]}}\n\n' +
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello"}\n\n' +
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_ok","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"hello"}]}],"usage":{"input_tokens":50000,"output_tokens":100}}}\n\n',
      );
      send('req-seller-b-ok', sellerB);
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerB) },
        { requestId: 'req-seller-b-ok', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: healthyBody },
        'gpt-5',
        'req-seller-b-ok',
        encoder.encode(JSON.stringify({ model: 'gpt-5', stream: true, input: 'hi' })),
      );
      manager.endPaidRequest(sellerB, 'req-seller-b-ok', true, true);
      await manager.handleNeedAuth(sellerB, {
        channelId: channelB,
        requestId: 'req-seller-b-ok',
        lastRequestCost: '50100',
        inputTokens: '50000',
        outputTokens: '100',
        requiredCumulativeAmount: '50100',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
      }, mux);

      expect(manager.getCumulativeAmount(sellerPeerId)).toBe(0n);
      expect(manager.getCumulativeAmount(sellerB)).toBe(50_100n);
      expect(spendEvents).toHaveLength(1);
      expect(spendEvents[0]).toMatchObject({ sellerPeerId: sellerB, requestId: 'req-seller-b-ok', amountUsdc: '50100' });

      // Even if Seller A later sends a catch-up prompt above the overdraft window,
      // none of the three 50,000n cutOff records are verified (capped strictly at WINDOW, not WINDOW + 100,000n).
      await sellerSends({
        channelId,
        requiredCumulativeAmount: (WINDOW + 100_000n).toString(),
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
      });
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(signed()).toBe(WINDOW);
    });

    it('cross-seller requestId isolation: Seller A NeedAuth cannot read or clear Seller B requestBilling', async () => {
      const sellerB = peerId('isolated-seller-b');
      const sharedRequestId = 'shared-reused-request-id';
      const expensivePricing = { inputUsdPerMillion: 100, outputUsdPerMillion: 100 };

      // Seller B is tracked under sharedRequestId with a higher service pricing.
      manager.trackRequestBilling(sharedRequestId, {
        context: {
          sellerPeerId: sellerB,
          provider: 'openai',
          service: 'expensive-model',
          serviceApiProtocol: 'openai-responses',
        },
        tokenPricing: expensivePricing,
      });

      // Seller A has a delivered response under the same requestId on its own channel.
      send(sharedRequestId, sellerPeerId);
      deliver(sharedRequestId, 10_000n, sellerPeerId);

      // Seller A sends NeedAuth claiming 10_000n (which validates under Seller A's $1/M pricing, NOT Seller B's $100/M).
      await sellerSends(claim(sharedRequestId, 10_000n, 10_000n));
      expect(signed()).toBe(10_000n);

      // Seller B's billing context must STILL be intact (Seller A's NeedAuth must NOT have cleared it)
      // and Seller A must not be able to read Seller B's billing entry.
      expect(manager.getRequestBilling(sharedRequestId, sellerPeerId)).toBeUndefined();
      expect(manager.getRequestBilling(sharedRequestId, sellerB)?.context.sellerPeerId).toBe(sellerB);
      expect(manager.getRequestBilling(sharedRequestId, sellerB)?.tokenPricing).toEqual(expensivePricing);

      // Seller A calling recordObservedUnitUsage or clearRequestBilling with Seller B's requestId cannot mutate or clear Seller B's entry.
      manager.recordObservedUnitUsage(sharedRequestId, [{ unit: 'output_images', amount: 1 }], sellerPeerId);
      expect(manager.getRequestBilling(sharedRequestId, sellerB)?.observedUnitUsage).toBeUndefined();
      manager.clearRequestBilling(sharedRequestId, sellerPeerId);
      expect(manager.getRequestBilling(sharedRequestId, sellerB)?.context.sellerPeerId).toBe(sellerB);
    });

    it('concurrent requestId registration across two peers keeps billing, service, and observed-usage notifications completely isolated in reverse order', () => {
      const sellerB = peerId('service-owner-b');
      const sharedId = 'concurrent-shared-id';
      const priceA = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
      const priceB = { inputUsdPerMillion: 10, outputUsdPerMillion: 20 };

      // Register identical requestId for Seller A then Seller B — Seller B must NOT overwrite Seller A.
      manager.trackRequestBilling(sharedId, {
        context: { sellerPeerId, provider: 'openai', service: 'model-a', serviceApiProtocol: 'openai-images' },
        tokenPricing: priceA,
      });
      manager.trackRequestBilling(sharedId, {
        context: { sellerPeerId: sellerB, provider: 'openai', service: 'model-b', serviceApiProtocol: 'openai-images' },
        tokenPricing: priceB,
      });

      expect(manager.getRequestBilling(sharedId, sellerPeerId)?.tokenPricing).toEqual(priceA);
      expect(manager.getRequestBilling(sharedId, sellerB)?.tokenPricing).toEqual(priceB);

      // Reverse-order observed-usage notifications update ONLY their owning peer.
      manager.recordObservedUnitUsage(sharedId, [{ unit: 'output_images', amount: 2 }], sellerB);
      expect(manager.getRequestBilling(sharedId, sellerPeerId)?.observedUnitUsage).toBeUndefined();
      expect(manager.getRequestBilling(sharedId, sellerB)?.observedUnitUsage).toEqual([{ unit: 'output_images', amount: 2 }]);

      manager.recordObservedUnitUsage(sharedId, [{ unit: 'output_images', amount: 1 }], sellerPeerId);
      expect(manager.getRequestBilling(sharedId, sellerPeerId)?.observedUnitUsage).toEqual([{ unit: 'output_images', amount: 1 }]);
      expect(manager.getRequestBilling(sharedId, sellerB)?.observedUnitUsage).toEqual([{ unit: 'output_images', amount: 2 }]);

      // Clearing Seller A leaves Seller B's billing and scoped service intact.
      manager.trackRequestService('svc-shared-id', 'model-a', sellerPeerId);
      manager.trackRequestService('svc-shared-id', 'model-b', sellerB);
      manager.clearRequestBilling(sharedId, sellerPeerId);
      manager.clearRequestBilling('svc-shared-id', sellerPeerId);
      expect(manager.getRequestBilling(sharedId, sellerPeerId)).toBeUndefined();
      expect(manager.getRequestBilling(sharedId, sellerB)?.tokenPricing).toEqual(priceB);
      expect((manager as unknown as { _scopedRequestServices: Map<string, string> })._scopedRequestServices.get(`${sellerB}\0svc-shared-id`)).toBe('model-b');
    });

    it('explicit zero-cost NeedAuth retires a positive cutOff cap and clears billing so a late positive NeedAuth for the same requestId is refused', async () => {
      const negotiator = makeNegotiator();
      const spendEvents: Array<{ sellerPeerId: string; requestId: string | null; amountUsdc: string }> = [];
      manager.setSpendListener((event) => { spendEvents.push(event); });

      manager.trackRequestBilling('req-zero-waive', {
        context: { sellerPeerId, provider: 'anthropic', service: 'claude-test', serviceApiProtocol: 'anthropic-messages' },
        tokenPricing: PRICING,
      });
      const failedBody = encoder.encode(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_z1","content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n' +
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
      );
      send('req-zero-waive', sellerPeerId);
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        { requestId: 'req-zero-waive', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: failedBody },
        'claude-test',
        'req-zero-waive',
        encoder.encode(JSON.stringify({ model: 'claude-test', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
        true,
      );
      manager.endPaidRequest(sellerPeerId, 'req-zero-waive', true, true);

      // 1. Updated seller explicitly waives cost with NeedAuth(lastRequestCost: '0').
      await sellerSends(claim('req-zero-waive', 0n, 0n));
      expect(signed()).toBe(0n);
      expect(manager.getRequestBilling('req-zero-waive', sellerPeerId)).toBeUndefined();

      // 2. Late positive NeedAuth for the same waived requestId MUST be refused outright (0n signed).
      await sellerSends(claim('req-zero-waive', 50_000n, 50_000n));
      expect(signed(), 'late positive claim for an explicitly waived requestId must be refused').toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(spendEvents).toHaveLength(0);

      // 3. Subsequent healthy request settles normally for its own cost.
      send('req-after-waive', sellerPeerId);
      deliver('req-after-waive', 1_250n, sellerPeerId);
      await sellerSends(claim('req-after-waive', 1_250n, 1_250n));
      expect(signed()).toBe(1_250n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1_250n);
      expect(spendEvents).toHaveLength(1);
      expect(spendEvents[0]).toMatchObject({ sellerPeerId, requestId: 'req-after-waive', amountUsdc: '1250' });
    });

    it('empty 2xx streaming response with omitted content-type is treated as early-failed on the buyer (zero cap, positive NeedAuth refused)', async () => {
      const negotiator = makeNegotiator();
      send('req-empty-stream', sellerPeerId);
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        { requestId: 'req-empty-stream', statusCode: 200, headers: {}, body: new Uint8Array() },
        'gpt-5',
        'req-empty-stream',
        encoder.encode(JSON.stringify({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
        true,
      );
      manager.endPaidRequest(sellerPeerId, 'req-empty-stream', true, true);
      expect(store.getChannel(channelId)?.requestCount).toBe(0);
      await sellerSends(claim('req-empty-stream', 10_000n, 10_000n));
      expect(signed()).toBe(0n);
    });

    it('ambiguous unscoped recordObservedUnitUsage does not broadcast across multiple pending waiters sharing a requestId; scoped calls resolve each peer independently', async () => {
      const sellerB = peerId('waiter-seller-b');
      const sharedId = 'shared-waiter-id';
      const wait = (manager as unknown as {
        _waitForObservedUnitUsage: (requestId: string, timeoutMs: number, sellerPeerId: string) => Promise<unknown>;
      })._waitForObservedUnitUsage.bind(manager);

      let resolvedA: unknown = 'pending';
      let resolvedB: unknown = 'pending';
      const pA = wait(sharedId, 5_000, sellerPeerId).then((v) => { resolvedA = v; });
      const pB = wait(sharedId, 5_000, sellerB).then((v) => { resolvedB = v; });

      // Ambiguous unscoped report must leave BOTH waiters untouched.
      manager.recordObservedUnitUsage(sharedId, [{ unit: 'output_images', amount: 99 }]);
      await new Promise((r) => setTimeout(r, 15));
      expect(resolvedA).toBe('pending');
      expect(resolvedB).toBe('pending');

      // Scoped reports resolve each waiter with its own usage in reverse order.
      manager.recordObservedUnitUsage(sharedId, [{ unit: 'output_images', amount: 2 }], sellerB);
      await pB;
      expect(resolvedB).toEqual([{ unit: 'output_images', amount: 2 }]);
      expect(resolvedA).toBe('pending');

      manager.recordObservedUnitUsage(sharedId, [{ unit: 'output_images', amount: 1 }], sellerPeerId);
      await pA;
      expect(resolvedA).toEqual([{ unit: 'output_images', amount: 1 }]);
    });

    it('ambiguous billing entries for two sellers with only one pending waiter still blocks an unscoped recordObservedUnitUsage call', async () => {
      const sellerB = peerId('ambig-billing-seller-b');
      const sharedId = 'ambig-two-entries-one-waiter';
      manager.trackRequestBilling(sharedId, {
        context: { sellerPeerId, provider: 'openai', service: 'img-a', serviceApiProtocol: 'openai-images' },
        tokenPricing: PRICING,
      });
      manager.trackRequestBilling(sharedId, {
        context: { sellerPeerId: sellerB, provider: 'openai', service: 'img-b', serviceApiProtocol: 'openai-images' },
        tokenPricing: PRICING,
      });
      const wait = (manager as unknown as {
        _waitForObservedUnitUsage: (requestId: string, timeoutMs: number, sellerPeerId: string) => Promise<unknown>;
      })._waitForObservedUnitUsage.bind(manager);

      let resolvedA: unknown = 'pending';
      const pA = wait(sharedId, 5_000, sellerPeerId).then((v) => { resolvedA = v; });

      // Two active billing entries exist for sharedId, even though only Seller A has a pending waiter.
      // An unscoped report MUST NOT fall through and resolve Seller A's sole waiter.
      manager.recordObservedUnitUsage(sharedId, [{ unit: 'output_images', amount: 7 }]);
      await new Promise((r) => setTimeout(r, 15));
      expect(resolvedA).toBe('pending');
      expect(manager.getRequestBilling(sharedId, sellerPeerId)?.observedUnitUsage).toBeUndefined();
      expect(manager.getRequestBilling(sharedId, sellerB)?.observedUnitUsage).toBeUndefined();

      // Explicit scoped report for Seller A resolves Seller A cleanly.
      manager.recordObservedUnitUsage(sharedId, [{ unit: 'output_images', amount: 1 }], sellerPeerId);
      await pA;
      expect(resolvedA).toEqual([{ unit: 'output_images', amount: 1 }]);
    });

    it('BuyerRequestHandler.onAbort catches synchronous throws in cancelProxyRequest and cost estimation without escaping the abort listener', async () => {
      const { BuyerRequestHandler } = await import('../src/buyer-request-handler.js');
      const { ProxyMux } = await import('../src/proxy/proxy-mux.js');
      const { VerificationMux } = await import('../src/verification/verification-mux.js');
      const { connectionPair, wireFrames } = await import('./helpers/framed-connection.js');

      for (const mode of ['cancel-throws', 'estimate-throws'] as const) {
        const negotiator = makeNegotiator();
        const estimateSpy = vi.spyOn(negotiator, 'estimateCostFromResponse');
        if (mode === 'estimate-throws') {
          estimateSpy.mockImplementation(() => {
            throw new Error('simulated estimator failure');
          });
        }
        const { buyerSide, sellerSide } = connectionPair();
        const buyerProxy = new ProxyMux(buyerSide);
        const sellerProxy = new ProxyMux(sellerSide);
        const buyerVerif = new VerificationMux(buyerSide);
        wireFrames(buyerSide, { proxy: buyerProxy, verification: buyerVerif });
        wireFrames(sellerSide, { proxy: sellerProxy });
        const cancelSpy = vi.spyOn(buyerProxy, 'cancelProxyRequest');
        if (mode === 'cancel-throws') {
          cancelSpy.mockImplementation(() => {
            throw new Error('simulated cancel failure');
          });
        }

        const peerView = {
          peerId: toPeerId(sellerPeerId),
          lastSeen: Date.now(),
          providers: ['anthropic'],
          providerPricing: { anthropic: { defaults: PRICING, services: { 'claude-test': PRICING } } },
          providerServiceApiProtocols: { anthropic: { services: { 'claude-test': ['anthropic-messages' as const] } } },
        };

        let releaseStall!: () => void;
        const stalled = new Promise<void>((resolve) => { releaseStall = resolve; });
        const abortController = new AbortController();
        // Wrap addEventListener('abort', ...) so any synchronous exception thrown by onAbort
        // is captured directly rather than swallowed/deferred by Node's EventTarget.
        let listenerError: unknown = null;
        let listenerInvocations = 0;
        const origAdd = abortController.signal.addEventListener.bind(abortController.signal);
        const origRemove = abortController.signal.removeEventListener.bind(abortController.signal);
        const wrappedListeners = new Map<EventListenerOrEventListenerObject, EventListener>();
        abortController.signal.addEventListener = ((
          type: string,
          listener: EventListenerOrEventListenerObject | null,
          options?: boolean | AddEventListenerOptions,
        ) => {
          if (type === 'abort' && listener) {
            const wrapped: EventListener = (event) => {
              listenerInvocations += 1;
              try {
                if (typeof listener === 'function') listener(event);
                else listener.handleEvent(event);
              } catch (err) {
                listenerError = err;
              }
            };
            wrappedListeners.set(listener, wrapped);
            origAdd(type, wrapped, options);
            return;
          }
          origAdd(type, listener, options);
        }) as typeof abortController.signal.addEventListener;
        abortController.signal.removeEventListener = ((
          type: string,
          listener: EventListenerOrEventListenerObject | null,
          options?: boolean | EventListenerOptions,
        ) => {
          const wrapped = listener ? wrappedListeners.get(listener) : undefined;
          origRemove(type, wrapped ?? listener, options);
        }) as typeof abortController.signal.removeEventListener;

        sellerProxy.onProxyRequest(async (req) => {
          sellerProxy.sendProxyResponse({
            requestId: req.requestId,
            statusCode: 200,
            headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
            body: encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"content":[],"usage":{"input_tokens":1000,"output_tokens":0}}}\n\n'),
          });
          sellerProxy.sendProxyChunk({
            requestId: req.requestId,
            data: encoder.encode('event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n'),
            done: false,
          });
          await stalled;
        });

        const handler = new BuyerRequestHandler({ requestTimeoutMs: 30_000 }, {
          localPeerId: buyerIdentity.peerId,
          negotiator,
          verificationStorage: null,
          verificationSampler: null,
          getConnection: async () => buyerSide,
          getMux: () => buyerProxy,
          getVerificationMux: () => buyerVerif,
          registerPaymentMux: () => {},
        });

        const req = {
          requestId: `req-abort-throw-${mode}`,
          method: 'POST',
          path: '/v1/messages',
          headers: { 'content-type': 'application/json', 'x-antseed-service': 'claude-test', 'x-antseed-provider': 'anthropic' },
          body: encoder.encode(JSON.stringify({ model: 'claude-test', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
        };

        const p = handler.sendRequest(peerView, req, {
          onResponseStart: () => {},
          onResponseChunk: () => {
            const err = new Error('stream failed before content');
            err.name = 'AntseedPreContentFailedAbortError';
            abortController.abort(err);
          },
        }, { signal: abortController.signal });

        await expect(p).rejects.toThrow(/aborted/);
        expect(listenerInvocations, `${mode}: registered abort listener must run`).toBe(1);
        expect(listenerError, `${mode}: abort listener must never throw synchronously`).toBeNull();
        expect(cancelSpy, `${mode}: cancelProxyRequest must be called`).toHaveBeenCalledTimes(1);
        expect(estimateSpy, `${mode}: estimateCostFromResponse must still run`).toHaveBeenCalledTimes(1);
        releaseStall();
      }
    });

    it('caller-abort cutOff cap (non-preContent) is NOT retired by a stale zero-cost NeedAuth', async () => {
      // Simulate caller-abort cutOff cap (no preContent: true flag).
      send('req-caller-abort', sellerPeerId);
      manager.recordDeliveredResponse(sellerPeerId, 'req-caller-abort', { costUsdc: 25_000n, cutOff: true });
      manager.endPaidRequest(sellerPeerId, 'req-caller-abort', false, true);

      // Stale zero-cost NeedAuth must NOT delete the caller-abort cap.
      await sellerSends(claim('req-caller-abort', 0n, 0n));
      expect(signed()).toBe(0n);

      // Later legitimate positive claim from the seller settles against the intact caller-abort cap.
      await sellerSends(claim('req-caller-abort', 25_000n, 25_000n));
      expect(signed()).toBe(25_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(25_000n);
    });

    it('older unpatched seller claiming above the overdraft window (>maxPerRequestUsdc) settles cleanly under the failed attempt requestId without ghost-retiring the channel or misattributing Request 2', async () => {
      const negotiator = makeNegotiator();
      const spendEvents: Array<{ sellerPeerId: string; requestId: string | null; amountUsdc: string }> = [];
      manager.setSpendListener((event) => { spendEvents.push(event); });

      // 700,000 input_tokens at $1/M = 700,000 uUSDC > WINDOW (500,000 uUSDC).
      const failedBody = encoder.encode(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_u1","content":[],"usage":{"input_tokens":700000,"output_tokens":0}}}\n\n' +
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
      );
      send('req-unpatched-1', sellerPeerId);
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        { requestId: 'req-unpatched-1', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: failedBody },
        'gpt-5',
        'req-unpatched-1',
        encoder.encode(JSON.stringify({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
      );
      manager.endPaidRequest(sellerPeerId, 'req-unpatched-1', true, true);

      // Older unpatched seller bills 700,000n (> WINDOW): settled once under Attempt 1's own requestId.
      await sellerSends({
        channelId,
        requestId: 'req-unpatched-1',
        lastRequestCost: '700000',
        inputTokens: '700000',
        outputTokens: '0',
        requiredCumulativeAmount: '700000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
      });
      expect(signed()).toBe(700_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(700_000n);
      expect(spendEvents).toHaveLength(1);
      expect(spendEvents[0]).toMatchObject({ sellerPeerId, requestId: 'req-unpatched-1', amountUsdc: '700000' });

      // Follow-up healthy Request 2 succeeds on the SAME channel and is billed strictly its own cost under its own requestId.
      send('req-unpatched-2', sellerPeerId);
      deliver('req-unpatched-2', 1_250n, sellerPeerId);
      await sellerSends(claim('req-unpatched-2', 1_250n, 701_250n));
      expect(signed()).toBe(701_250n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(701_250n);
      expect(spendEvents).toHaveLength(2);
      expect(spendEvents[1]).toMatchObject({ sellerPeerId, requestId: 'req-unpatched-2', amountUsdc: '1250' });
    });

    it('older unpatched seller billing estimated prompt cost on chat role-only clean EOF settles once under Attempt 1 requestId without shrinking overdraft window', async () => {
      const negotiator = makeNegotiator();
      const spendEvents: Array<{ sellerPeerId: string; requestId: string | null; amountUsdc: string }> = [];
      manager.setSpendListener((event) => { spendEvents.push(event); });

      // ~4 KB prompt (~1,000+ estimated tokens at $1/M => ~1,000 uUSDC) with role-only clean EOF (no content, no usage, no [DONE], no error).
      const promptBody = encoder.encode(JSON.stringify({
        model: 'gpt-5',
        stream: true,
        messages: [{ role: 'user', content: 'hello world '.repeat(350) }],
      }));
      const roleOnlyEof = encoder.encode('data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n');

      send('req-chat-eof-1', sellerPeerId);
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        { requestId: 'req-chat-eof-1', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: roleOnlyEof },
        'gpt-5',
        'req-chat-eof-1',
        promptBody,
      );
      manager.endPaidRequest(sellerPeerId, 'req-chat-eof-1', true, true);

      // Unpatched seller computes estimated prompt tokens via usageForBilling (1,015 tokens => 1,015 uUSDC) and bills NeedAuth.
      await sellerSends({
        channelId,
        requestId: 'req-chat-eof-1',
        lastRequestCost: '1015',
        inputTokens: '1015',
        outputTokens: '0',
        requiredCumulativeAmount: '1015',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
      });
      expect(signed(), 'unpatched seller chat role-only EOF must settle once under Attempt 1 requestId').toBe(1_015n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1_015n);
      expect(spendEvents).toHaveLength(1);
      expect(spendEvents[0]).toMatchObject({ sellerPeerId, requestId: 'req-chat-eof-1', amountUsdc: '1015' });
    });

    it('verified zero-usage colony-pool worker delivery reconciles a cutOff cap to 0n so NeedAuth(0) retires the worker slot', async () => {
      const negotiator = makeNegotiator();
      const workerAddr = '0x' + 'ab'.repeat(20);
      const failedBody = encoder.encode(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_w1","content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n' +
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
      );

      manager.markWorkerSeller(sellerPeerId);
      manager.recordWorkerAttribution(sellerPeerId, 'req-worker-cutoff', [workerAddr]);
      send('req-worker-cutoff', sellerPeerId);
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        { requestId: 'req-worker-cutoff', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: failedBody },
        'gpt-5',
        'req-worker-cutoff',
        encoder.encode(JSON.stringify({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
      );
      // Worker authenticates zero usage on the completed early-failed stream.
      manager.recordWorkerDelivery(
        sellerPeerId,
        'req-worker-cutoff',
        { inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n },
        workerAddr,
      );
      manager.endPaidRequest(sellerPeerId, 'req-worker-cutoff', true, true);

      // Pool sends NeedAuth(0): must delete the ledger entry and retire the worker slot cleanly.
      await sellerSends(claim('req-worker-cutoff', 0n, 0n));
      expect(signed()).toBe(0n);
      const ledger = (manager as unknown as { _requestLedgers: Map<string, Map<string, unknown>> })._requestLedgers.get(sellerPeerId);
      expect(ledger?.has('req-worker-cutoff')).toBe(false);
    });

    it('2s failure grace abort preserves the capped cutOff record so a stalled legacy seller settles once under Attempt 1 requestId and follow-up Request 2 stays clean', async () => {
      const negotiator = makeNegotiator();
      const spendEvents: Array<{ sellerPeerId: string; requestId: string | null; amountUsdc: string }> = [];
      manager.setSpendListener((event) => { spendEvents.push(event); });

      const { BuyerRequestHandler } = await import('../src/buyer-request-handler.js');
      const { ProxyMux } = await import('../src/proxy/proxy-mux.js');
      const { VerificationMux } = await import('../src/verification/verification-mux.js');
      const { connectionPair, wireFrames } = await import('./helpers/framed-connection.js');

      const { buyerSide, sellerSide } = connectionPair();
      const buyerProxy = new ProxyMux(buyerSide);
      const sellerProxy = new ProxyMux(sellerSide);
      const buyerVerif = new VerificationMux(buyerSide);
      wireFrames(buyerSide, { proxy: buyerProxy, verification: buyerVerif });
      wireFrames(sellerSide, { proxy: sellerProxy });

      const peerView = {
        peerId: toPeerId(sellerPeerId),
        lastSeen: Date.now(),
        providers: ['anthropic'],
        providerPricing: { anthropic: { defaults: PRICING, services: { 'claude-test': PRICING } } },
        providerServiceApiProtocols: { anthropic: { services: { 'claude-test': ['anthropic-messages' as const] } } },
      };

      let releaseStall!: () => void;
      const stalled = new Promise<void>((resolve) => { releaseStall = resolve; });
      const abortController = new AbortController();

      sellerProxy.onProxyRequest(async (req) => {
        const headers = { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' };
        sellerProxy.sendProxyResponse({
          requestId: req.requestId,
          statusCode: 200,
          headers,
          body: encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_stall","type":"message","role":"assistant","content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n'),
        });
        sellerProxy.sendProxyChunk({
          requestId: req.requestId,
          data: encoder.encode('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'),
          done: false,
        });
        // Stall without sending done: true; buyer grace timer aborts with AntseedPreContentFailedAbortError.
        await stalled;
      });

      const handler = new BuyerRequestHandler({ requestTimeoutMs: 30_000 }, {
        localPeerId: buyerIdentity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => buyerSide,
        getMux: () => buyerProxy,
        getVerificationMux: () => buyerVerif,
        registerPaymentMux: () => {},
      });

      const req1 = {
        requestId: 'req-grace-1',
        method: 'POST',
        path: '/v1/messages',
        headers: { 'content-type': 'application/json', 'x-antseed-service': 'claude-test', 'x-antseed-provider': 'anthropic' },
        body: encoder.encode(JSON.stringify({ model: 'claude-test', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
      };

      const sendPromise = handler.sendRequest(peerView, req1, {
        onResponseStart: () => {},
        onResponseChunk: () => {
          const graceErr = new Error('stream failed before content and did not close in time');
          graceErr.name = 'AntseedPreContentFailedAbortError';
          abortController.abort(graceErr);
        },
      }, { signal: abortController.signal });

      await expect(sendPromise).rejects.toThrow(/aborted/);
      releaseStall();

      // Legacy seller subsequently sends NeedAuth for the 50,000 input_tokens (50,000 uUSDC at $1/M).
      await sellerSends({
        channelId,
        requestId: 'req-grace-1',
        lastRequestCost: '50000',
        inputTokens: '50000',
        outputTokens: '0',
        requiredCumulativeAmount: '50000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
      });
      expect(signed(), 'legacy seller must settle once against the capped cutOff record').toBe(50_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(50_000n);
      expect(spendEvents).toHaveLength(1);
      expect(spendEvents[0]).toMatchObject({ sellerPeerId, requestId: 'req-grace-1', amountUsdc: '50000' });

      // Follow-up healthy Request 2 on the same channel settles ONLY its own cost.
      send('req-grace-2', sellerPeerId);
      deliver('req-grace-2', 1_250n, sellerPeerId);
      await sellerSends(claim('req-grace-2', 1_250n, 51_250n));
      expect(signed()).toBe(51_250n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(51_250n);
      expect(spendEvents).toHaveLength(2);
      expect(spendEvents[1]).toMatchObject({ sellerPeerId, requestId: 'req-grace-2', amountUsdc: '1250' });
    });

    for (const abort of [
      { reason: 'AntseedPreContentFailedAbortError', owed: true },
      { reason: 'Error', owed: false },
    ] as const) {
      it(`an error event after content, then a stall cut by ${abort.reason}: ${abort.owed ? 'the delivered content is priced and verified as on a clean close' : 'the delivered content goes unpriced and the claim unverified'}`, async () => {
        const negotiator = makeNegotiator();
        const estimateSpy = vi.spyOn(negotiator, 'estimateCostFromResponse');
        const { BuyerRequestHandler } = await import('../src/buyer-request-handler.js');
        const { ProxyMux } = await import('../src/proxy/proxy-mux.js');
        const { VerificationMux } = await import('../src/verification/verification-mux.js');
        const { connectionPair, wireFrames } = await import('./helpers/framed-connection.js');

        const { buyerSide, sellerSide } = connectionPair();
        const buyerProxy = new ProxyMux(buyerSide);
        const sellerProxy = new ProxyMux(sellerSide);
        const buyerVerif = new VerificationMux(buyerSide);
        wireFrames(buyerSide, { proxy: buyerProxy, verification: buyerVerif });
        wireFrames(sellerSide, { proxy: sellerProxy });

        const peerView = {
          peerId: toPeerId(sellerPeerId),
          lastSeen: Date.now(),
          providers: ['example-provider'],
          providerPricing: { 'example-provider': { defaults: PRICING, services: { 'example-model': PRICING } } },
          providerServiceApiProtocols: { 'example-provider': { services: { 'example-model': ['anthropic-messages' as const] } } },
        };

        let releaseStall!: () => void;
        const stalled = new Promise<void>((resolve) => { releaseStall = resolve; });
        const abortController = new AbortController();
        const errorChunk = 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';

        sellerProxy.onProxyRequest(async (req) => {
          sellerProxy.sendProxyResponse({
            requestId: req.requestId,
            statusCode: 200,
            headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
            body: encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_post","type":"message","role":"assistant","content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n'),
          });
          sellerProxy.sendProxyChunk({
            requestId: req.requestId,
            data: encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial answer"}}\n\n'),
            done: false,
          });
          sellerProxy.sendProxyChunk({ requestId: req.requestId, data: encoder.encode(errorChunk), done: false });
          // Stalls after its terminal error: the buyer proxy's cleanup timer cuts the attempt.
          await stalled;
        });

        const handler = new BuyerRequestHandler({ requestTimeoutMs: 30_000 }, {
          localPeerId: buyerIdentity.peerId,
          negotiator,
          verificationStorage: null,
          verificationSampler: null,
          getConnection: async () => buyerSide,
          getMux: () => buyerProxy,
          getVerificationMux: () => buyerVerif,
          registerPaymentMux: () => {},
        });

        const requestId = `req-post-content-${abort.reason}`;
        let received = '';
        const sendPromise = handler.sendRequest(peerView, {
          requestId,
          method: 'POST',
          path: '/v1/messages',
          headers: { 'content-type': 'application/json', 'x-antseed-service': 'example-model', 'x-antseed-provider': 'example-provider' },
          body: encoder.encode(JSON.stringify({ model: 'example-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
        }, {
          onResponseStart: () => {},
          onResponseChunk: (chunk) => {
            received += new TextDecoder().decode(chunk.data);
            if (!received.includes('event: error')) return;
            const err = new Error('stream ended on an error event and did not close in time');
            err.name = abort.reason;
            abortController.abort(err);
          },
        }, { signal: abortController.signal });

        await expect(sendPromise).rejects.toThrow(/aborted/);
        releaseStall();

        // The seller bills the 50,000 input tokens it reported (50,000 uUSDC at $1/M).
        await sellerSends(claim(requestId, 50_000n, 50_000n));
        if (abort.owed) {
          // Priced from the observed bytes exactly as a clean close prices them: an answer, not a pre-content cutOff.
          expect(estimateSpy).toHaveBeenCalledTimes(1);
          expect(new TextDecoder().decode(estimateSpy.mock.calls[0]![1].body)).toContain('partial answer');
          expect(signed(), 'delivered content stays billable').toBe(50_000n);
          expect(manager.getVerifiedCost(sellerPeerId), 'the claim is checked against the delivered answer').toBe(50_000n);
        } else {
          // Why the proxy never cuts a stall after content with a plain Error: the delivered answer goes
          // unpriced, so the request counts as unanswered and the claim is signed blind, inside the window.
          expect(estimateSpy).not.toHaveBeenCalled();
          expect(manager.getVerifiedCost(sellerPeerId), 'nothing verified').toBe(0n);
        }
      });
    }

    it('Option A end-to-end (real SellerRequestHandler + BuyerRequestHandler): Anthropic message_start(50k input) -> event: error followed by a healthy request to the same seller charges ONLY the healthy request', async () => {
      let callCount = 0;
      const pricing = { inputUsdPerMillion: 5, outputUsdPerMillion: 15 };
      const stack = setupBuyerSellerStack({
        sellerPricing: { defaults: pricing },
        announced: { providerPricing: { venice: { defaults: pricing } } },
        serviceApiProtocols: ['anthropic-messages'],
        usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 },
        maxPerRequestUsdc: 500_000n,
        maxReserveAmountUsdc: 1_000_000n,
        handleRequestStream: async (request, callbacks) => {
          callCount += 1;
          const headers = { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' };
          const bodyText = callCount === 1
            ? 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_fail","type":"message","role":"assistant","content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n'
              + 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'
            : 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ok","type":"message","role":"assistant","content":[],"usage":{"input_tokens":1000,"output_tokens":0}}}\n\n'
              + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}\n\n'
              + 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":100}}\n\n'
              + 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
          const body = encoder.encode(bodyText);
          callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array(0) });
          await callbacks.onResponseChunk({ requestId: request.requestId, data: body, done: false });
          await callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
          return { requestId: request.requestId, statusCode: 200, headers, body };
        },
      });
      try {
        // Request 1: early-failed 200 SSE carrying 50,000 input_tokens ($0.25 = 250,000 uUSDC if wrongly billed).
        const req1 = stack.chat('req-case-b-1');
        req1.path = '/v1/messages';
        req1.body = encoder.encode(JSON.stringify({ model: 'chat-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
        const res1 = await stack.sendStream(req1);
        expect(res1.statusCode).toBe(200);
        await stack.settle();
        expect(stack.totalSigned(), 'early-failed stream must charge 0n').toBe(0n);

        // Request 2: healthy request to the SAME seller (1000 * $5/M + 100 * $15/M = 5000 + 1500 = 6500 uUSDC).
        const req2 = stack.chat('req-case-b-2');
        req2.path = '/v1/messages';
        req2.body = encoder.encode(JSON.stringify({ model: 'chat-model', stream: true, messages: [{ role: 'user', content: 'hello again' }] }));
        const res2 = await stack.sendStream(req2);
        expect(res2.statusCode).toBe(200);
        await stack.settle();

        // Total signed across both requests MUST equal ONLY Request 2 (6,500 uUSDC), NOT 256,500 uUSDC.
        expect(stack.totalSigned(), 'no deferred overcharge from failed Request 1').toBe(6_500n);
      } finally {
        stack.cleanup();
      }
    });

    describe('real buyer and seller accounting follow the shared opening classification (metadata envelopes, compaction shells)', () => {
      const pricing = { inputUsdPerMillion: 5, outputUsdPerMillion: 15 };
      const responsesCreated = 'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_m","status":"in_progress","output":[]}}\n\n';
      const responsesFailed = 'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_m","status":"failed","output":[],"error":{"code":"server_is_overloaded","message":"At capacity"},"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n';
      const messageStart = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_c","type":"message","role":"assistant","content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n';
      const anthropicError = 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
      const cases: Array<{ name: string; protocol: 'openai-responses' | 'anthropic-messages'; body: string } & (
        { earlyFailed: true; expectedCap: bigint } | { earlyFailed: false }
      )> = [
        {
          name: 'error without reported usage',
          protocol: 'anthropic-messages',
          body: anthropicError,
          earlyFailed: true, expectedCap: 0n,
        },
        {
          name: 'verified response.metadata envelope before response.failed',
          protocol: 'openai-responses',
          body: responsesCreated + 'event: response.metadata\ndata: {"type":"response.metadata","sequence_number":1,"metadata":{"type":"example_buffering"}}\n\n' + responsesFailed,
          earlyFailed: true, expectedCap: 250_000n,
        },
        {
          name: 'response.metadata with a bounded scalar headers map before response.failed',
          protocol: 'openai-responses',
          body: responsesCreated + 'event: response.metadata\ndata: {"type":"response.metadata","sequence_number":1,"headers":{"x-request-id":"req_1","x-example-model":"example-model"}}\n\n' + responsesFailed,
          earlyFailed: true, expectedCap: 250_000n,
        },
        {
          name: 'response.metadata carrying an unknown field before response.failed',
          protocol: 'openai-responses',
          body: responsesCreated + 'event: response.metadata\ndata: {"type":"response.metadata","timing_ms":12}\n\n' + responsesFailed,
          earlyFailed: false,
        },
        {
          name: 'response.metadata with nested headers before response.failed',
          protocol: 'openai-responses',
          body: responsesCreated + 'event: response.metadata\ndata: {"type":"response.metadata","headers":{"x-model":{"name":"example-model"}}}\n\n' + responsesFailed,
          earlyFailed: false,
        },
        {
          name: 'response.metadata carrying output before response.failed',
          protocol: 'openai-responses',
          body: responsesCreated + 'event: response.metadata\ndata: {"type":"response.metadata","output":[{"type":"message","content":[{"type":"output_text","text":"already produced"}]}]}\n\n' + responsesFailed,
          earlyFailed: false,
        },
        {
          name: 'response.metadata with empty choices beside output before response.failed',
          protocol: 'openai-responses',
          body: responsesCreated + 'event: response.metadata\ndata: {"type":"response.metadata","choices":[],"output":[{"type":"message","content":[{"type":"output_text","text":"already produced"}]}]}\n\n' + responsesFailed,
          earlyFailed: false,
        },
        {
          name: 'response.metadata event name with no type in its data before response.failed',
          protocol: 'openai-responses',
          body: responsesCreated + 'event: response.metadata\ndata: {"sequence_number":1}\n\n' + responsesFailed,
          earlyFailed: false,
        },
        {
          name: 'private metadata-like event before response.failed',
          protocol: 'openai-responses',
          body: responsesCreated + 'event: vendor.response.metadata\ndata: {"type":"vendor.response.metadata","timing_ms":12}\n\n' + responsesFailed,
          earlyFailed: false,
        },
        {
          name: 'empty compaction shell before event: error',
          protocol: 'anthropic-messages',
          body: messageStart + 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"compaction","content":null}}\n\n'
            + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"compaction_delta","content":""}}\n\n' + anthropicError,
          earlyFailed: true, expectedCap: 250_000n,
        },
        {
          name: 'encrypted compaction content before event: error',
          protocol: 'anthropic-messages',
          body: messageStart + 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"compaction","content":null}}\n\n'
            + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"compaction_delta","encrypted_content":"enc_chunk"}}\n\n' + anthropicError,
          earlyFailed: false,
        },
      ];

      for (const tc of cases) {
        it(`${tc.name}: ${tc.earlyFailed ? 'charges nothing on either side' : 'takes the ordinary delivered-response path on both sides'}`, async () => {
          const delivered = vi.spyOn(BuyerPaymentManager.prototype, 'recordDeliveredResponse');
          const preContent = vi.spyOn(BuyerPaymentManager.prototype, 'recordPreContentFailure');
          const insertReceipt = vi.fn();
          const insertEvent = vi.fn();
          const sessionTracker = new SellerSessionTracker(
            buyerIdentity, { insertEvent, insertReceipt, upsertSession() {} } as unknown as MeteringStorage,
            new ReceiptGenerator({ peerId: 'seller', sign: () => 'f'.repeat(128) }), {},
            { onSessionUpdated() {}, onSessionFinalized() {} },
          );
          const stack = setupBuyerSellerStack({
            sessionTracker,
            sellerPricing: { defaults: pricing },
            providerName: 'example-provider',
            announced: { providerPricing: { 'example-provider': { defaults: pricing } } },
            serviceApiProtocols: [tc.protocol],
            usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 },
            maxPerRequestUsdc: 500_000n,
            maxReserveAmountUsdc: 1_000_000n,
            handleRequestStream: async (request, callbacks) => {
              const headers = { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' };
              const body = encoder.encode(tc.body);
              callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array(0) });
              // Split mid-event so both inspectors classify incrementally across chunk boundaries.
              const cut = Math.floor(body.length / 2);
              await callbacks.onResponseChunk({ requestId: request.requestId, data: body.subarray(0, cut), done: false });
              await callbacks.onResponseChunk({ requestId: request.requestId, data: body.subarray(cut), done: false });
              await callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
              return { requestId: request.requestId, statusCode: 200, headers, body };
            },
          });
          try {
            const req = stack.chat(`req-classify-${tc.protocol}-${tc.earlyFailed}`);
            if (tc.protocol === 'openai-responses') {
              req.path = '/v1/responses';
              req.body = encoder.encode(JSON.stringify({ model: 'chat-model', stream: true, input: 'hi' }));
            } else {
              req.path = '/v1/messages';
              req.body = encoder.encode(JSON.stringify({ model: 'chat-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
            }
            const res = await stack.sendStream(req);
            expect(res.statusCode).toBe(200);
            await stack.settle();
            if (tc.earlyFailed) {
              expect(insertEvent).toHaveBeenCalledWith(expect.objectContaining({
                statusCode: 200, tokens: expect.objectContaining({ totalTokens: 0, inputTokens: 0, outputTokens: 0 }),
              }));
              expect(insertReceipt).toHaveBeenCalledWith(expect.objectContaining({ costCents: 0 }));
              expect(delivered).not.toHaveBeenCalled();
              expect(preContent).toHaveBeenCalledTimes(1);
              expect(preContent).toHaveBeenCalledWith(expect.any(String), req.requestId, expect.objectContaining({ costUsdc: tc.expectedCap }));
              expect(stack.totalSigned(), `${tc.name}: an early-failed stream is charged 0n`).toBe(0n);
            } else {
              expect(preContent).not.toHaveBeenCalled();
              expect(delivered).toHaveBeenCalledWith(expect.any(String), req.requestId, expect.objectContaining({ costUsdc: 250_000n }));
              // Committed on both sides: the 50,000 reported input tokens are billed (50,000 * $5/M).
              expect(stack.totalSigned(), `${tc.name}: a committed stream is billed its reported usage`).toBe(250_000n);
            }
          } finally {
            sessionTracker.clearTimers();
            stack.cleanup();
          }
        });
      }
    });
  });
});
