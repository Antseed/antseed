import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeOneOffChannelPlan, type SpendingAuthPayload } from '@antseed/protocol/messages';
import { AntseedNode } from '../src/node.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import { BuyerPaymentManager, type BuyerPaymentConfig } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import type { ChannelInfo, ChannelsClient } from '../src/payments/evm/channels-client.js';
import type { DepositsClient } from '../src/payments/evm/deposits-client.js';
import { CHANNEL_STATUS, ChannelStore } from '../src/payments/channel-store.js';
import { toPeerId } from '../src/types/peer.js';

/** The buyer's cap on what all its channels may cost in total ($0.50), and its reserve step ($0.30). */
const CAP = 500_000n;
const STEP = 300_000n;
const SELLER_A = toPeerId('aa'.repeat(20));
const SELLER_B = toPeerId('bb'.repeat(20));
const OPEN = 1;
const CLOSED = 2;
const NO_CHANNEL = { buyer: `0x${'00'.repeat(20)}`, seller: `0x${'00'.repeat(20)}`, deposit: 0n, settled: 0n, status: 0 };

describe('total budget of a buyer (maxTotalBudgetUsdc)', () => {
  let dir: string;
  let store: ChannelStore;
  let manager: BuyerPaymentManager;
  let sent: SpendingAuthPayload[];
  /** What the chain says of each channel; one not listed cannot be read. */
  let chain: Map<string, Partial<ChannelInfo>>;
  let deposits: () => Promise<{ available: bigint; reserved: bigint }>;
  const wallet = Wallet.createRandom();
  const identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), wallet };
  const mux = { sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); } } as unknown as PaymentMux;

  /** A buyer process on the same store: calling it again is a restart. */
  function startBuyer(overrides: Partial<BuyerPaymentConfig> = {}): void {
    manager = new BuyerPaymentManager(identity as never, {
      rpcUrl: 'http://127.0.0.1:1',
      depositsContractAddress: `0x${'dd'.repeat(20)}`,
      channelsContractAddress: `0x${'cc'.repeat(20)}`,
      usdcAddress: `0x${'ee'.repeat(20)}`,
      identityRegistryAddress: `0x${'ff'.repeat(20)}`,
      chainId: 31337,
      defaultAuthDurationSecs: 900,
      maxPerRequestUsdc: 1_000_000n,
      maxReserveAmountUsdc: STEP,
      maxTotalBudgetUsdc: CAP,
      dataDir: dir,
      ...overrides,
    }, store);
    vi.spyOn(manager, 'getBalance').mockImplementation(() => deposits());
    // Optional, so that these tests run (and fail) on a buyer without the setting.
    manager.setChannelReader?.(async (channelId) => {
      const channel = chain.get(channelId);
      if (!channel) throw new Error('RPC unavailable');
      return { buyer: wallet.address, seller: `0x${'22'.repeat(20)}`, deposit: STEP, settled: 0n, ...channel } as ChannelInfo;
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'buyer-total-budget-'));
    store = new ChannelStore(dir);
    sent = [];
    chain = new Map();
    deposits = async () => ({ available: 100_000_000n, reserved: 0n });
    startBuyer();
  });

  afterEach(() => {
    vi.useRealTimers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function open(seller: string, reserve = STEP): Promise<string> {
    const channelId = await manager.authorizeSpending(seller, mux, 10_000n, reserve);
    await manager.handleAuthAck(seller, { channelId });
    return channelId;
  }

  /** The seller's catch-up prompt: the buyer signs up to `amount`, within its limits. */
  const prompt = (seller: string, channelId: string, amount: bigint): Promise<void> => manager.handleNeedAuth(seller, {
    channelId, requiredCumulativeAmount: amount.toString(), currentAcceptedCumulative: '0', deposit: STEP.toString(),
  }, mux);

  /** Runs `attempt`, which must be refused for the budget with nothing sent. */
  async function expectRefused(attempt: () => Promise<unknown>, code = 'buyer-budget-too-low'): Promise<void> {
    const before = sent.length;
    await expect(attempt()).rejects.toMatchObject({ code });
    expect(sent).toHaveLength(before);
  }

  it('opens reserves up to the cap and refuses the one that would pass it', async () => {
    await open(SELLER_A);
    await expectRefused(() => open(SELLER_B, 200_001n));
    await open(SELLER_B, 200_000n);
    expect(sent.map((auth) => auth.reserveMaxAmount)).toEqual(['300000', '200000']);
  });

  it('refuses a top-up that would pass the cap and signs one that fits', async () => {
    const channelId = await open(SELLER_A);
    await expectRefused(() => manager.topUpReserve(SELLER_A, mux));
    expect(manager.getReserveCeiling(SELLER_A)).toBe(STEP);

    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    await manager.topUpReserve(SELLER_A, mux);
    expect(sent.at(-1)).toMatchObject({ channelId, reserveMaxAmount: '600000' });
  });

  it('shrinks a load-sized top-up to what the cap leaves', async () => {
    startBuyer({ maxTotalBudgetUsdc: 1_000_000n });
    const channelId = await open(SELLER_A);
    manager.beginPaidRequest(SELLER_A);
    manager.recordDeliveredResponse(SELLER_A, 'served', { costUsdc: 250_000n });
    await manager.signPerRequestAuth(SELLER_A, { inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), requestId: 'served' });
    await manager.topUpReserve(SELLER_A, mux);
    // Load asks for 500,000 more, which fits.
    expect(sent.at(-1)).toMatchObject({ channelId, reserveMaxAmount: '800000' });

    startBuyer({ maxTotalBudgetUsdc: 1_200_000n });
    manager.beginPaidRequest(SELLER_A);
    vi.spyOn(manager as unknown as { _inFlightHeadroom: () => bigint }, '_inFlightHeadroom').mockReturnValue(900_000n);
    chain.set(channelId, { status: OPEN, deposit: 800_000n });
    await manager.reconcileReserveAmount(SELLER_A, 800_000n);
    await manager.topUpReserve(SELLER_A, mux);
    expect(sent.at(-1)).toMatchObject({ channelId, reserveMaxAmount: '1200000' });
  });

  it('signs no SpendingAuth past the cap on reserves opened before it was set', async () => {
    startBuyer({ maxTotalBudgetUsdc: undefined, maxReserveAmountUsdc: 400_000n });
    const [a, b] = [await open(SELLER_A, 400_000n), await open(SELLER_B, 400_000n)];
    startBuyer();

    await prompt(SELLER_A, a, 350_000n);
    await prompt(SELLER_B, b, 350_000n);
    expect(manager.getCumulativeAmount(SELLER_A)).toBe(350_000n);
    expect(manager.getCumulativeAmount(SELLER_B)).toBe(150_000n);

    const before = sent.length;
    await prompt(SELLER_B, b, 400_000n);
    manager.recordDeliveredResponse(SELLER_A, 'served', { costUsdc: 20_000n });
    const { payload } = await manager.signPerRequestAuth(SELLER_A, { inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), requestId: 'served' });
    expect(sent).toHaveLength(before);
    expect(payload.cumulativeAmount).toBe('350000');
    // Closing re-signs what is signed already.
    expect((await manager.buildCloseChannelRequest(SELLER_B)).cumulativeAmount).toBe('150000');
  });

  it('counts sellers negotiated in parallel against each other', async () => {
    const outcomes = await Promise.allSettled([open(SELLER_A), open(SELLER_B)]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(sent).toHaveLength(1);
  });

  describe('when a channel is replaced', () => {
    let first: string;
    beforeEach(async () => {
      first = await open(SELLER_A);
      await prompt(SELLER_A, first, 100_000n);
    });

    it('keeps counting its reserve while the chain shows it open or cannot be read', async () => {
      manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
      await expectRefused(() => open(SELLER_A));
      chain.set(first, { status: OPEN });
      await expectRefused(() => open(SELLER_A));
    });

    it('does not take a seller\'s word that it closed the channel, or for how much', async () => {
      chain.set(first, { status: OPEN });
      manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 0n);
      await expectRefused(() => open(SELLER_A));
    });

    it('counts what it settled once the chain shows it closed, also after a restart', async () => {
      manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 0n);
      chain.set(first, { status: CLOSED, settled: 100_000n });
      startBuyer({ maxReserveAmountUsdc: CAP });
      await expectRefused(() => open(SELLER_A, 400_001n));
      await open(SELLER_A, 400_000n);
      expect(sent.at(-1)?.reserveMaxAmount).toBe('400000');
    });
  });

  it('frees a reserve that never opened once its signature can no longer be used', async () => {
    const never = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(never, NO_CHANNEL);
    await expectRefused(() => open(SELLER_B));

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 60 * 60_000 });
    await open(SELLER_B);
    expect(sent.at(-1)?.reserveMaxAmount).toBe('300000');
  });

  it('counts a channel again when a new reserve is signed for it', async () => {
    const never = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(never, NO_CHANNEL);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 60 * 60_000 });
    expect(await manager.reserveBudgetLeft?.()).toBe(CAP);
    await manager.claimReserveBudget(never, STEP);
    store.upsertChannel({ ...store.getChannel(never)!, status: CHANNEL_STATUS.ACTIVE, deadline: Math.floor(Date.now() / 1000) + 900 });
    await expectRefused(() => open(SELLER_B));
  });

  it('does not replay a pending top-up that landed while the budget was checked', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    await open(SELLER_A);
    await manager.topUpReserve(SELLER_A, mux);
    let landed = false;
    deposits = async () => {
      if (!landed) {
        landed = true;
        await manager.reconcileReserveAmount(SELLER_A, 2n * STEP);
      }
      return { available: 100_000_000n, reserved: 0n };
    };
    const before = sent.length;
    await expect(manager.resendPendingReserveAuth(SELLER_A, mux)).rejects.toThrow();
    expect(sent).toHaveLength(before);
    expect(manager.hasPendingReserveAuth(SELLER_A)).toBe(false);
  });

  it('refuses to replay a pending top-up that passes a cap set later', async () => {
    startBuyer({ maxTotalBudgetUsdc: undefined });
    await open(SELLER_A);
    await manager.topUpReserve(SELLER_A, mux);
    startBuyer();
    await expectRefused(() => manager.resendPendingReserveAuth(SELLER_A, mux));
  });

  it('counts a one-off video channel with its whole price', async () => {
    const video = {
      context: { sellerPeerId: SELLER_B, service: 'video-model', provider: 'venice', serviceApiProtocol: 'venice-video', unitLimits: { video_generations: 1 } },
      requestFacts: { kind: 'video', video: { protocol: 'venice-video', action: 'create' } },
      unitModel: { version: 1, components: [{ unit: 'video_generations', priceUsd: 0.25 }] },
      estimatedCostUsdc: 250_000n,
    } as never;
    const create = (requestId: string): Promise<string> => {
      manager.trackRequestBilling(requestId, video);
      return manager.openOneOffChannel(SELLER_B, requestId, computeOneOffChannelPlan(250_000n, 1_000_000n, 6_500n), mux);
    };
    // A read that fails after the price was counted leaves nothing counted.
    let reads = 0;
    deposits = async () => {
      if (++reads === 2) throw new Error('RPC unavailable');
      return { available: 100_000_000n, reserved: 0n };
    };
    await expectRefused(() => create('video-0'), 'chain-rpc-unavailable');
    await create('video-1');
    await create('video-2');
    await expectRefused(() => create('video-3'));
  });

  it('refuses every reserve while the deposits cannot be read', async () => {
    startBuyer({ maxTotalBudgetUsdc: 10_000_000n });
    await open(SELLER_A);
    deposits = async () => { throw new Error('RPC unavailable'); };
    await expectRefused(() => manager.topUpReserve(SELLER_A, mux), 'chain-rpc-unavailable');
    await expectRefused(() => open(SELLER_B), 'chain-rpc-unavailable');
  });

  it('changes nothing when it is not set', async () => {
    startBuyer({ maxTotalBudgetUsdc: undefined });
    deposits = async () => { throw new Error('RPC unavailable'); };
    await open(SELLER_A);
    await manager.topUpReserve(SELLER_A, mux);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    await open(SELLER_A);
    await open(SELLER_B);
    expect(sent.map((auth) => auth.reserveMaxAmount)).toEqual(['300000', '600000', '300000', '300000']);
  });

  function startNegotiator(): BuyerPaymentNegotiator {
    const channels = { getSession: async (channelId: string) => ({ ...NO_CHANNEL, ...chain.get(channelId) }) } as unknown as ChannelsClient;
    const depositsClient = { getBuyerBalance: async () => ({ available: 100_000_000n, reserved: 0n }) } as unknown as DepositsClient;
    vi.spyOn(manager, 'isLockConfirmed').mockReturnValue(true);
    return new BuyerPaymentNegotiator(identity as never, manager, depositsClient, channels, store, {}, { emit: () => true });
  }
  const peer = { peerId: SELLER_B, lastSeen: 0, providers: ['openai'] } as never;
  const conn = { send: vi.fn(), sendControlFrame: vi.fn() } as never;

  it('refuses to send a reserve signed elsewhere that would pass the cap', async () => {
    await open(SELLER_A);
    const negotiator = startNegotiator();
    const channelId = `0x${'11'.repeat(32)}`;
    const header = btoa(JSON.stringify({
      channelId, cumulativeAmount: '0', metadataHash: `0x${'00'.repeat(32)}`, metadata: '0x', spendingAuthSig: `0x${'33'.repeat(65)}`,
      reserveSalt: `0x${'44'.repeat(32)}`, reserveMaxAmount: '200001', reserveDeadline: 1,
    }));
    await expect(negotiator.applyExternalSpendingAuth(peer, conn, header)).rejects.toMatchObject({ code: 'buyer-budget-too-low' });
    expect(store.getChannel(channelId)).toBeNull();
  });

  it('opens a new channel with what the cap has left', async () => {
    await open(SELLER_A);
    const negotiator = startNegotiator();

    const body = new TextEncoder().encode(JSON.stringify({ error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000' }));
    const result = await negotiator.handle402(
      { requestId: 'r', statusCode: 402, headers: {}, body } as never,
      peer,
      conn,
      { requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: {}, body: new Uint8Array() },
    );

    expect(result.action).toBe('retry');
    expect(manager.getActiveSession(SELLER_B)?.reserveMaxAmount).toBe('200000');
  });

  it('is passed from the node\'s payment settings to the buyer', () => {
    const payments = {
      enabled: true, rpcUrl: 'http://127.0.0.1:1',
      depositsAddress: `0x${'dd'.repeat(20)}`, channelsAddress: `0x${'cc'.repeat(20)}`, usdcAddress: `0x${'ee'.repeat(20)}`,
    };
    const configOf = (settings: object): BuyerPaymentConfig => (
      new AntseedNode({ role: 'buyer', dataDir: dir, payments: { ...payments, ...settings } }) as unknown as { _buyerPaymentConfig(dir: string): BuyerPaymentConfig }
    )._buyerPaymentConfig(dir);
    expect(configOf({ maxTotalBudgetUsdc: '500000' }).maxTotalBudgetUsdc).toBe(500_000n);
    expect(configOf({})).not.toHaveProperty('maxTotalBudgetUsdc');
  });
});
